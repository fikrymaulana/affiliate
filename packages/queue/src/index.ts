import { DelayedError, Queue, type Job, type Processor } from 'bullmq';
import { Redis } from 'ioredis';
import type { RedisConfig } from '@autopilot/config';
import type { Logger } from '@autopilot/observability';

/** BullMQ queue names. Processors are registered for them from Phase 3 onwards. */
export const QUEUES = {
  agentRuns: 'agent-runs',
} as const;

/** Job counts of a queue by state, for metrics. The returned function reuses one Queue handle. */
export function queueJobCounts(connection: Redis, name: string = QUEUES.agentRuns) {
  const queue = new Queue(name, { connection });
  const counts = () => queue.getJobCounts('waiting', 'active', 'delayed', 'failed', 'prioritized');
  return Object.assign(counts, { close: () => queue.close() });
}

export interface RedisConnectionOptions {
  /** BullMQ workers need blocking commands to retry indefinitely. */
  forWorker?: boolean;
  db?: number;
}

export function createRedis(config: RedisConfig, options: RedisConnectionOptions = {}): Redis {
  // Passed as a literal: ioredis's exported RedisOptions type conflicts with its own constructor
  // under exactOptionalPropertyTypes.
  return new Redis({
    host: config.host,
    port: config.port,
    password: config.password,
    db: options.db ?? 0,
    connectTimeout: 5_000,
    maxRetriesPerRequest: options.forWorker ? null : 1,
  });
}

export async function pingRedis(redis: Redis): Promise<void> {
  const reply: string = await redis.ping();
  if (reply !== 'PONG') throw new Error(`unexpected PING reply: ${reply}`);
}

export interface GuardOptions<T> {
  /** Returns true when the job's scope (global/market/account) has jobs disabled. */
  isPaused: (job: Job<T>) => Promise<boolean>;
  /** How long a paused job waits before it is re-checked. */
  pauseDelayMs?: number;
  logger?: Logger;
}

/**
 * Wraps a BullMQ processor with the kill switch. When jobs are paused for the job's scope the
 * job is moved back to the delayed set (not failed, not retried, attempts unchanged) and is
 * re-checked after `pauseDelayMs`.
 */
export function guardProcessor<T, R>(
  options: GuardOptions<T>,
  processor: Processor<T, R>,
): Processor<T, R> {
  const delay = options.pauseDelayMs ?? 60_000;
  return async (job, token) => {
    if (await options.isPaused(job)) {
      options.logger?.warn(
        { jobId: job.id, queue: job.queueName, delayMs: delay },
        'jobs paused by control switch; deferring job',
      );
      await job.moveToDelayed(Date.now() + delay, token);
      throw new DelayedError();
    }
    return processor(job, token);
  };
}
