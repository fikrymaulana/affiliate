import { randomBytes } from 'node:crypto';
import { Queue, QueueEvents, Worker } from 'bullmq';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig, loadDotEnv } from '@autopilot/config';
import { createRedis, guardProcessor, pingRedis } from '../src/index.js';

loadDotEnv();
const config = loadConfig();
// Dedicated logical DB and a random queue name keep this test away from real data.
const TEST_DB = 15;

describe('guardProcessor with real BullMQ', () => {
  const name = `guard-test-${randomBytes(4).toString('hex')}`;
  const connection = createRedis(config.redis, { forWorker: true, db: TEST_DB });
  const queue = new Queue(name, { connection });
  const events = new QueueEvents(name, {
    connection: createRedis(config.redis, { forWorker: true, db: TEST_DB }),
  });
  let paused = true;
  let processed = 0;
  const worker = new Worker(
    name,
    guardProcessor({ isPaused: () => Promise.resolve(paused), pauseDelayMs: 300 }, () => {
      processed += 1;
      return Promise.resolve('ok');
    }),
    { connection: createRedis(config.redis, { forWorker: true, db: TEST_DB }) },
  );

  beforeAll(async () => {
    await events.waitUntilReady();
    await worker.waitUntilReady();
  });

  afterAll(async () => {
    await worker.close();
    await events.close();
    await queue.obliterate({ force: true });
    await queue.close();
    connection.disconnect();
  });

  it('connects to Redis', async () => {
    await expect(pingRedis(connection)).resolves.toBeUndefined();
  });

  it('holds a job while paused and completes it once resumed', async () => {
    const job = await queue.add('work', { marketId: 'm' }, { attempts: 1 });
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(processed).toBe(0);
    expect(await job.getState()).toMatch(/delayed|waiting|active/);

    paused = false;
    await expect(job.waitUntilFinished(events, 5_000)).resolves.toBe('ok');
    expect(processed).toBe(1);
    expect((await queue.getJob(job.id ?? ''))?.attemptsMade ?? 0).toBeLessThanOrEqual(1);
  });
});
