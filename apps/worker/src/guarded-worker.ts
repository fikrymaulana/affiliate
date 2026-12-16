import { Worker, type Job, type Processor } from 'bullmq';
import type { Redis } from 'ioredis';
import { getEffectiveSwitches, type Pool, type SwitchScope } from '@autopilot/database';
import type { Logger } from '@autopilot/observability';
import { guardProcessor } from '@autopilot/queue';

/** Reads the switch scope from a job payload. Jobs carry `marketId`/`accountId` when scoped. */
export function jobScope(data: unknown): SwitchScope {
  if (typeof data !== 'object' || data === null) return {};
  const { marketId, accountId } = data as Record<string, unknown>;
  return {
    ...(typeof marketId === 'string' ? { marketId } : {}),
    ...(typeof accountId === 'string' ? { accountId } : {}),
  };
}

export interface WorkerDependencies {
  pool: Pool;
  connection: Redis;
  logger: Logger;
  /** Jobs processed at once by this worker (default 1). Renders run FFmpeg: see docs/LOAD-TESTS.md. */
  concurrency?: number;
}

/**
 * Every queue worker is created through this factory so the kill switch (control_switches) is
 * checked before each job is processed.
 */
export function createGuardedWorker<T, R>(
  queueName: string,
  processor: Processor<T, R>,
  deps: WorkerDependencies,
): Worker<T, R> {
  const isPaused = async (job: Job<T>) =>
    !(await getEffectiveSwitches(deps.pool, jobScope(job.data))).jobsEnabled;
  return new Worker<T, R>(queueName, guardProcessor({ isPaused, logger: deps.logger }, processor), {
    connection: deps.connection,
    concurrency: deps.concurrency ?? 1,
  });
}
