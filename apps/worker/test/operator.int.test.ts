import { tmpdir } from 'node:os';
import { UnrecoverableError, type Job } from 'bullmq';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase, type TestDatabase } from '@autopilot/database/testing';
import {
  getReport,
  getRun,
  requestReport,
  startRun,
  SYSTEM_ACTOR,
  type DomainContext,
} from '@autopilot/domain';
import { createLogger } from '@autopilot/observability';
import type { CircuitBreaker } from '@autopilot/providers';
import { LocalFsBlobStore } from '@autopilot/storage';
import { createRunProcessor, type RunJobData } from '../src/runs/processor.js';
import type { RunDeps } from '../src/runs/registry.js';

const logger = createLogger({ service: 'test', level: process.env.TEST_LOG_LEVEL ?? 'silent' });

describe('operator workflows through the worker (PostgreSQL)', () => {
  let db: TestDatabase;
  let ctx: DomainContext;
  let deps: RunDeps;

  /** Executes one queued run as the worker would; `attempts: 1` so a failure is final. */
  async function execute(runId: string) {
    const run = await getRun(db.pool, runId);
    const job = {
      data: { runId, workflow: run.workflow, traceId: run.traceId },
      attemptsMade: 0,
      opts: { attempts: 1 },
    };
    return createRunProcessor(deps)(job as unknown as Job<RunJobData>);
  }

  beforeAll(async () => {
    db = await createTestDatabase({ migrate: true });
    ctx = { pool: db.pool, actor: SYSTEM_ACTOR };
    deps = {
      pool: db.pool,
      providers: {
        affiliate: [],
        publishing: [],
        analytics: [],
        media: [],
        content: [],
        creative: [],
      },
      logger,
      discoveryLimit: 10,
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
  });
  afterAll(async () => {
    await db.drop();
  });

  it('generates a requested report in its run', async () => {
    const accepted = await requestReport(ctx, { type: 'daily_operations' });
    expect(await execute(accepted.runId)).toMatchObject({ reportId: accepted.reportId });
    expect(await getRun(db.pool, accepted.runId)).toMatchObject({ status: 'succeeded' });
    const report = await getReport(db.pool, accepted.reportId);
    expect(report).toMatchObject({ status: 'ready' });
    expect(report.summary).toMatch(/open exception/);
  });

  it('runs the publication monitor per market', async () => {
    const run = await startRun(ctx, { workflow: 'publication-monitor', market: 'ID', input: {} });
    expect(await execute(run.id)).toEqual({
      market: 'ID',
      raised: { publication_overdue: 0, publication_stuck: 0, creator_action_pending: 0 },
    });
  });

  it('turns a forced failure into a failed run with its error, a failed report and an exception', async () => {
    // A report row the generator refuses: the run must fail visibly, never report success.
    const { rows } = await db.pool.query<{ id: string }>(
      `INSERT INTO reports (report_type, period_start, period_end) VALUES ('custom', current_date, current_date) RETURNING id`,
    );
    const reportId = rows[0]?.id ?? '';
    const run = await startRun(ctx, {
      workflow: 'report-generation',
      market: 'US',
      input: { reportId },
    });

    await expect(execute(run.id)).rejects.toBeInstanceOf(UnrecoverableError);
    expect(await getRun(db.pool, run.id)).toMatchObject({
      status: 'failed',
      error: { code: 'REPORT_NOT_GENERATED', message: 'A custom report cannot be generated.' },
    });
    expect(await getReport(db.pool, reportId)).toMatchObject({
      status: 'failed',
      summary: 'Generation failed: A custom report cannot be generated.',
    });
    const { rows: exceptions } = await db.pool.query<{
      category: string;
      title: string;
      trace_id: string;
    }>(
      `SELECT category, title, trace_id FROM exceptions WHERE resource_type = 'agent_run' AND resource_id = $1`,
      [run.id],
    );
    expect(exceptions).toEqual([
      {
        category: 'workflow_failed',
        title: 'report-generation failed: A custom report cannot be generated.',
        trace_id: run.traceId,
      },
    ]);
  });
});
