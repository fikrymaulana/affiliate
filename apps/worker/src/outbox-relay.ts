import { Queue } from 'bullmq';
import type { Redis } from 'ioredis';
import type { Pool } from '@autopilot/database';
import {
  AGENT_RUN_REQUESTED,
  relayOutbox,
  RUN_JOB_ATTEMPTS,
  type PendingEvent,
} from '@autopilot/domain';
import type { Logger } from '@autopilot/observability';
import { QUEUES } from '@autopilot/queue';

/** Which queue receives each outbox event type. */
export const EVENT_QUEUES: Record<string, string> = {
  [AGENT_RUN_REQUESTED]: QUEUES.agentRuns,
};

export interface OutboxRelayOptions {
  pool: Pool;
  connection: Redis;
  logger: Logger;
  intervalMs?: number;
  /** First retry delay for run jobs; doubles per attempt. Default 5 s (tests shorten it). */
  retryBackoffMs?: number;
}

export interface OutboxRelay {
  /** Runs one relay pass; returns counts. Exposed for tests. */
  tick(): Promise<{ delivered: number; failed: number }>;
  stop(): Promise<void>;
}

/**
 * Moves committed outbox events into BullMQ. The event id is the job id, so a redelivered event
 * (e.g. after a crash between enqueue and commit) never creates a second job.
 */
export function startOutboxRelay(
  options: OutboxRelayOptions & { autoStart?: boolean },
): OutboxRelay {
  const queues = new Map<string, Queue>();
  const queueFor = (name: string) => {
    let queue = queues.get(name);
    if (!queue) {
      queue = new Queue(name, { connection: options.connection });
      queues.set(name, queue);
    }
    return queue;
  };

  const deliver = async (event: PendingEvent) => {
    const queueName = EVENT_QUEUES[event.eventType];
    if (!queueName) throw new Error(`no queue is mapped for event type ${event.eventType}`);
    await queueFor(queueName).add(event.eventType, event.payload, {
      jobId: event.id,
      attempts: RUN_JOB_ATTEMPTS,
      backoff: { type: 'exponential', delay: options.retryBackoffMs ?? 5_000 },
      removeOnComplete: { age: 7 * 24 * 3600 },
      removeOnFail: false,
    });
  };

  const tick = async () => {
    const result = await relayOutbox(options.pool, deliver);
    if (result.delivered || result.failed) options.logger.info(result, 'outbox relay pass');
    return result;
  };

  let timer: NodeJS.Timeout | undefined;
  let running: Promise<unknown> = Promise.resolve();
  let stopped = false;
  const schedule = () => {
    if (stopped) return;
    timer = setTimeout(() => {
      running = tick()
        .catch((error: unknown) => options.logger.error({ err: error }, 'outbox relay pass failed'))
        .finally(schedule);
    }, options.intervalMs ?? 1_000);
  };
  if (options.autoStart !== false) schedule();

  return {
    tick,
    async stop() {
      stopped = true;
      clearTimeout(timer);
      await running;
      await Promise.all([...queues.values()].map((queue) => queue.close()));
    },
  };
}
