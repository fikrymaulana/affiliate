import { QueueEvents, UnrecoverableError, type Job } from 'bullmq';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase, type TestDatabase } from '@autopilot/database/testing';
import { getJob, startRun, SYSTEM_ACTOR, type DomainContext } from '@autopilot/domain';
import { createLogger } from '@autopilot/observability';
import {
  ManualCatalogProvider,
  MockAffiliateProvider,
  type CircuitBreaker,
  type FaultPlan,
  type ProviderRegistry,
} from '@autopilot/providers';
import { createRedis, QUEUES } from '@autopilot/queue';
import { createGuardedWorker } from '../src/guarded-worker.js';
import { startOutboxRelay } from '../src/outbox-relay.js';
import { createRunProcessor, type RunJobData } from '../src/runs/processor.js';
import { tmpdir } from 'node:os';
import { LocalFsBlobStore } from '@autopilot/storage';
import type { RunDeps } from '../src/runs/registry.js';

const logger = createLogger({ service: 'test', level: 'silent' });
const t0 = new Date();

function registry(db: TestDatabase, faults?: FaultPlan): ProviderRegistry {
  return {
    affiliate: [
      new ManualCatalogProvider(db.pool),
      new MockAffiliateProvider({
        seed: 'phase4',
        now: () => t0,
        catalogSize: 12,
        ...(faults ? { faults } : {}),
      }),
    ],
    publishing: [],
    analytics: [],
    media: [],
    content: [],
    creative: [],
  };
}

function deps(db: TestDatabase, providers = registry(db)): RunDeps {
  return {
    pool: db.pool,
    providers,
    logger,
    discoveryLimit: 100,
    breakers: new Map<string, CircuitBreaker>(),
    aiMonthlyBudgetUsd: 10,
    blobs: new LocalFsBlobStore(tmpdir()),
    media: { ffmpegPath: 'ffmpeg', ffprobePath: 'ffprobe' },
    publishing: {
      production: false,
      environmentMode: 'disabled',
      dailyCap: 3,
      resolveProvider: () => null,
    },
  };
}

/** A BullMQ job stand-in for calling the processor directly. */
function fakeJob(data: RunJobData, attemptsMade = 0, attempts = 5): Job<RunJobData> {
  return { data, attemptsMade, opts: { attempts } } as unknown as Job<RunJobData>;
}

async function start(
  ctx: DomainContext,
  workflow: 'product-discovery' | 'product-scoring' = 'product-discovery',
) {
  const run = await startRun(ctx, { workflow, market: 'US', input: {} });
  return { run, data: { runId: run.id, workflow, traceId: run.traceId } satisfies RunJobData };
}

describe('agent run processing (PostgreSQL)', () => {
  let db: TestDatabase;
  let ctx: DomainContext;

  beforeAll(async () => {
    db = await createTestDatabase({ migrate: true });
    ctx = { pool: db.pool, actor: SYSTEM_ACTOR };
  });
  afterAll(async () => {
    await db.drop();
  });

  it('discovers from pull providers, skips push providers, scores, and completes the run', async () => {
    const { run, data } = await start(ctx);
    const output = await createRunProcessor(deps(db))(fakeJob(data));
    expect(output).toMatchObject({
      market: 'US',
      providers: [{ provider: 'mock', status: 'completed', fetched: 12 }],
      productsRecorded: 12,
      scored: 12,
    });
    const job = await getJob(db.pool, run.jobId ?? '');
    expect(job).toMatchObject({
      status: 'completed',
      attempts: 1,
      runId: run.id,
      result: { productsRecorded: 12 },
    });

    const { rows: actions } = await db.pool.query<{ action_name: string; status: string }>(
      'SELECT action_name, status FROM agent_actions WHERE agent_run_id = $1 ORDER BY started_at',
      [run.id],
    );
    expect(actions).toEqual([
      { action_name: 'provider.discover', status: 'succeeded' },
      { action_name: 'products.score', status: 'succeeded' },
    ]);
    const { rows: niches } = await db.pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM products WHERE provider = 'mock' AND niche_id IS NOT NULL`,
    );
    expect(niches[0]?.n).toBe(12);
  });

  it('does not re-run a finished run when its job is redelivered', async () => {
    const { data } = await start(ctx);
    await createRunProcessor(deps(db))(fakeJob(data));
    expect(await createRunProcessor(deps(db))(fakeJob(data))).toBeNull();
  });

  it('re-ingesting the same evidence does not duplicate history', async () => {
    const count = async () =>
      (await db.pool.query<{ n: number }>('SELECT count(*)::int AS n FROM product_observations'))
        .rows[0]?.n;
    const before = await count();
    const { data } = await start(ctx);
    await createRunProcessor(deps(db))(fakeJob(data));
    expect(await count()).toBe(before);
  });

  it('fails a run on a non-retryable provider error and raises an exception', async () => {
    const { run, data } = await start(ctx);
    const processor = createRunProcessor(
      deps(db, registry(db, { searchProducts: { kind: 'unauthorized' } })),
    );
    await expect(processor(fakeJob(data))).rejects.toBeInstanceOf(UnrecoverableError);
    const job = await getJob(db.pool, run.jobId ?? '');
    expect(job).toMatchObject({
      status: 'failed',
      error: { code: 'UNAUTHORIZED', provider: 'mock', retryable: false },
    });
    const { rows } = await db.pool.query<{ severity: string; category: string }>(
      'SELECT severity, category FROM exceptions WHERE resource_id = $1',
      [run.id],
    );
    expect(rows).toEqual([{ severity: 'critical', category: 'workflow_failed' }]);
  });

  it('requeues a run on a retryable error while attempts remain, then dead-letters it', async () => {
    const { run, data } = await start(ctx);
    // A rate limit asking for an hour is not waited out in-process; the job is retried later.
    const faults: FaultPlan = { searchProducts: { kind: 'rate_limited', retryAfterMs: 3_600_000 } };
    const processor = createRunProcessor(deps(db, registry(db, faults)));
    await expect(processor(fakeJob(data, 0))).rejects.toMatchObject({ kind: 'rate_limited' });
    expect(await getJob(db.pool, run.jobId ?? '')).toMatchObject({
      status: 'queued',
      error: { code: 'RATE_LIMITED' },
    });

    for (let attempt = 1; attempt < 5; attempt += 1) {
      await processor(fakeJob(data, attempt)).catch(() => undefined);
    }
    expect(await getJob(db.pool, run.jobId ?? '')).toMatchObject({
      status: 'dead_lettered',
      attempts: 5,
    });
  });

  it('stops discovery when the market is paused mid-run', async () => {
    const { data } = await start(ctx);
    await db.pool.query(
      `UPDATE control_switches SET jobs_enabled = false
        WHERE scope = 'market' AND market_id = (SELECT id FROM markets WHERE code = 'US')`,
    );
    try {
      const output = await createRunProcessor(deps(db))(fakeJob(data));
      expect(output).toMatchObject({
        providers: [{ provider: 'mock', status: 'stopped: jobs paused', fetched: 0 }],
      });
    } finally {
      await db.pool.query(`UPDATE control_switches SET jobs_enabled = true WHERE scope = 'market'`);
    }
  });
});

describe('deterministic scores from seeded mock data', () => {
  it('produces identical scores in two independent databases', async () => {
    const results: string[][] = [];
    for (let i = 0; i < 2; i += 1) {
      const db = await createTestDatabase({ migrate: true });
      try {
        const { data } = await start({ pool: db.pool, actor: SYSTEM_ACTOR });
        await createRunProcessor(deps(db))(fakeJob(data));
        const { rows } = await db.pool.query<{
          external_product_id: string;
          total_score: string;
          confidence: string;
        }>(
          `SELECT p.external_product_id, s.total_score, s.confidence
             FROM product_scores s JOIN products p ON p.id = s.product_id ORDER BY p.external_product_id`,
        );
        results.push(rows.map((r) => `${r.external_product_id}:${r.total_score}:${r.confidence}`));
      } finally {
        await db.drop();
      }
    }
    expect(results[0]?.length).toBe(12);
    expect(results[1]).toEqual(results[0]);
  });
});

describe('end to end through the outbox and BullMQ', () => {
  /** Runs one discovery through the relay and a real worker; resolves with the final job event. */
  async function throughQueue(faults: FaultPlan) {
    const db = await createTestDatabase({ migrate: true });
    const connection = createRedis(db.config.redis, { forWorker: true, db: 13 });
    await connection.flushdb();
    const relay = startOutboxRelay({
      pool: db.pool,
      connection,
      logger,
      autoStart: false,
      retryBackoffMs: 50,
    });
    const worker = createGuardedWorker(
      QUEUES.agentRuns,
      createRunProcessor(deps(db, registry(db, faults))),
      {
        pool: db.pool,
        connection,
        logger,
      },
    );
    const events = new QueueEvents(QUEUES.agentRuns, {
      connection: createRedis(db.config.redis, { forWorker: true, db: 13 }),
    });
    try {
      await events.waitUntilReady();
      const { run } = await start({ pool: db.pool, actor: SYSTEM_ACTOR });
      await relay.tick();
      const outcome = await new Promise<'completed' | 'failed'>((resolve) => {
        events.on('completed', ({ jobId }) => jobId === run.jobId && resolve('completed'));
        // 'failed' fires per attempt; only the last attempt is final.
        events.on('failed', ({ jobId }) => {
          if (jobId !== run.jobId) return;
          void getJob(db.pool, run.jobId).then(
            (job) => job.status === 'dead_lettered' && resolve('failed'),
          );
        });
      });
      const { rows: exceptions } = await db.pool.query<{ category: string }>(
        `SELECT category FROM exceptions WHERE resource_id = $1`,
        [run.id],
      );
      return {
        outcome,
        job: await getJob(db.pool, run.jobId ?? ''),
        exceptions: exceptions.map((e) => e.category),
      };
    } finally {
      await worker.close();
      await events.close();
      await relay.stop();
      await connection.flushdb();
      connection.disconnect();
      await db.drop();
    }
  }

  it('retries a run through BullMQ after a rate limit and completes it', async () => {
    const result = await throughQueue({
      searchProducts: { kind: 'rate_limited', retryAfterMs: 3_600_000, times: 2 },
    });
    expect(result).toMatchObject({
      outcome: 'completed',
      job: { status: 'completed', attempts: 3 },
      exceptions: [],
    });
  });

  it('dead-letters a run once every BullMQ attempt has failed, and raises an exception', async () => {
    const result = await throughQueue({
      searchProducts: { kind: 'rate_limited', retryAfterMs: 3_600_000 },
    });
    expect(result).toMatchObject({
      outcome: 'failed',
      job: { status: 'dead_lettered', attempts: 5, error: { code: 'RATE_LIMITED' } },
      exceptions: ['workflow_failed'],
    });
  });

  it('a started run is relayed, executed by the guarded worker, and completed', async () => {
    const db = await createTestDatabase({ migrate: true });
    const connection = createRedis(db.config.redis, { forWorker: true, db: 13 });
    await connection.flushdb();
    const relay = startOutboxRelay({ pool: db.pool, connection, logger, autoStart: false });
    const worker = createGuardedWorker(QUEUES.agentRuns, createRunProcessor(deps(db)), {
      pool: db.pool,
      connection,
      logger,
    });
    const events = new QueueEvents(QUEUES.agentRuns, {
      connection: createRedis(db.config.redis, { forWorker: true, db: 13 }),
    });
    try {
      await events.waitUntilReady();
      const { run } = await start({ pool: db.pool, actor: SYSTEM_ACTOR });
      expect(await relay.tick()).toEqual({ delivered: 1, failed: 0 });
      const finished = new Promise<void>((resolve, reject) => {
        events.on('completed', ({ jobId }) => jobId === run.jobId && resolve());
        events.on(
          'failed',
          ({ jobId, failedReason }) => jobId === run.jobId && reject(new Error(failedReason)),
        );
      });
      await finished;
      expect(await getJob(db.pool, run.jobId ?? '')).toMatchObject({
        status: 'completed',
        result: { scored: 12 },
      });
    } finally {
      await worker.close();
      await events.close();
      await relay.stop();
      await connection.flushdb();
      connection.disconnect();
      await db.drop();
    }
  });
});
