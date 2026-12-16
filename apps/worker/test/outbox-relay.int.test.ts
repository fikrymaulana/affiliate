import { Queue } from 'bullmq';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase, type TestDatabase } from '@autopilot/database/testing';
import { enqueueEvent, startRun, SYSTEM_ACTOR } from '@autopilot/domain';
import { createLogger } from '@autopilot/observability';
import { createRedis, QUEUES } from '@autopilot/queue';
import { startOutboxRelay, type OutboxRelay } from '../src/outbox-relay.js';

// A dedicated logical Redis DB keeps these queues away from real data.
const TEST_DB = 14;

describe('outbox relay (PostgreSQL + BullMQ)', () => {
  let db: TestDatabase;
  let relay: OutboxRelay;
  let queue: Queue;
  let connection: ReturnType<typeof createRedis>;

  beforeAll(async () => {
    db = await createTestDatabase({ migrate: true });
    connection = createRedis(db.config.redis, { forWorker: true, db: TEST_DB });
    await connection.flushdb();
    relay = startOutboxRelay({
      pool: db.pool,
      connection,
      logger: createLogger({ service: 'test', level: 'silent' }),
      autoStart: false,
    });
    queue = new Queue(QUEUES.agentRuns, { connection });
  });

  afterAll(async () => {
    await relay.stop();
    await queue.obliterate({ force: true });
    await queue.close();
    connection.disconnect();
    await db.drop();
  });

  it('delivers a started run to the agent-runs queue exactly once', async () => {
    const run = await startRun(
      { pool: db.pool, actor: SYSTEM_ACTOR },
      { workflow: 'product-discovery', market: 'ID', input: {} },
    );
    expect(await relay.tick()).toEqual({ delivered: 1, failed: 0 });

    const job = await queue.getJob(run.jobId ?? '');
    expect(job?.name).toBe('agent_run.requested');
    expect(job?.data).toMatchObject({ runId: run.id, workflow: 'product-discovery' });

    // Simulate a crash after enqueue but before the outbox row was marked: redelivery is a no-op.
    await db.pool.query('UPDATE outbox_events SET published_at = NULL');
    expect(await relay.tick()).toEqual({ delivered: 1, failed: 0 });
    expect(await queue.getJobCountByTypes('waiting', 'delayed', 'active')).toBe(1);
  });

  it('keeps an unroutable event pending with its error instead of dropping it', async () => {
    const id = await enqueueEvent(db.pool, {
      aggregateType: 'test',
      aggregateId: '00000000-0000-4000-8000-000000000001',
      eventType: 'unknown.event',
      payload: {},
    });
    expect(await relay.tick()).toEqual({ delivered: 0, failed: 1 });
    const { rows } = await db.pool.query<{ published_at: Date | null; last_error: string }>(
      'SELECT published_at, last_error FROM outbox_events WHERE id = $1',
      [id],
    );
    expect(rows[0]).toMatchObject({
      published_at: null,
      last_error: 'no queue is mapped for event type unknown.event',
    });
  });
});
