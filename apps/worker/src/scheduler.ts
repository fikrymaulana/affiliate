import { Queue, Worker } from 'bullmq';
import type { Redis } from 'ioredis';
import { getEffectiveSwitches, type Pool } from '@autopilot/database';
import {
  duePublications,
  publicationsToReconcile,
  requestExecution,
  startRun,
  type DomainContext,
  type PublishingSettings,
} from '@autopilot/domain';
import type { Logger } from '@autopilot/observability';
import { isBlocked } from './runs/publishing-workflows.js';

export const SCHEDULER_QUEUE = 'scheduler';
const SCHEDULER_ID = 'publication-scheduler';

export interface SchedulerDeps {
  pool: Pool;
  connection: Redis;
  logger: Logger;
  publishing: PublishingSettings;
  /** Full capability sync; run early when an account has never been synced. */
  syncCapabilities?: () => Promise<unknown>;
}

const SCHEDULER_CTX = (pool: Pool): DomainContext => ({
  pool,
  actor: { type: 'system', id: 'scheduler', name: 'publication-scheduler' },
});

/**
 * One scheduler pass: due publications go through the publishing gate (blocked ones are recorded,
 * allowed ones get an execution run), and in-flight publications without a pending check get a
 * reconciliation run. Accounts created since the last capability sync are synced first, so a new
 * account is not denied as `unknown` until the periodic sync. Skipped while jobs are paused globally.
 */
export async function schedulerTick(
  deps: Omit<SchedulerDeps, 'connection'> & { reconcileAfterSeconds?: number },
): Promise<{ requested: number; blocked: number; reconciling: number }> {
  if (!(await getEffectiveSwitches(deps.pool)).jobsEnabled)
    return { requested: 0, blocked: 0, reconciling: 0 };
  const ctx = SCHEDULER_CTX(deps.pool);
  if (deps.syncCapabilities) {
    const { rows } = await deps.pool.query(
      `SELECT 1 FROM accounts a
        WHERE NOT EXISTS (SELECT 1 FROM provider_capabilities c WHERE c.account_id = a.id) LIMIT 1`,
    );
    if (rows.length) await deps.syncCapabilities();
  }
  let requested = 0;
  let blocked = 0;
  for (const id of await duePublications(deps.pool)) {
    try {
      await requestExecution(ctx, id, deps.publishing);
      requested += 1;
    } catch (error) {
      if (!isBlocked(error)) throw error;
      blocked += 1;
    }
  }
  const toReconcile = await publicationsToReconcile(deps.pool, deps.reconcileAfterSeconds ?? 60);
  for (const { id, market } of toReconcile) {
    await startRun(ctx, {
      workflow: 'publication-reconcile',
      market,
      input: { publicationId: id },
    });
  }
  return { requested, blocked, reconciling: toReconcile.length };
}

/** Runs `schedulerTick` every `everyMs` as a BullMQ job scheduler (one tick at a time cluster-wide). */
export async function startScheduler(deps: SchedulerDeps, everyMs = 60_000) {
  const queue = new Queue(SCHEDULER_QUEUE, { connection: deps.connection });
  await queue.upsertJobScheduler(
    SCHEDULER_ID,
    { every: everyMs },
    { name: 'tick', opts: { removeOnComplete: 100, removeOnFail: 100 } },
  );
  const worker = new Worker(
    SCHEDULER_QUEUE,
    async () => {
      const result = await schedulerTick(deps);
      if (result.requested || result.blocked || result.reconciling)
        deps.logger.info(result, 'scheduler pass');
      return result;
    },
    { connection: deps.connection, concurrency: 1 },
  );
  worker.on('failed', (_job, error) => deps.logger.error({ err: error }, 'scheduler pass failed'));
  return {
    async stop() {
      await worker.close();
      await queue.close();
    },
  };
}
