import type { Worker } from 'bullmq';
import { describeConfig, loadConfig, loadDotEnv } from '@autopilot/config';
import { createPool, getEffectiveSwitches } from '@autopilot/database';
import { createLogger } from '@autopilot/observability';
import { createRedis } from '@autopilot/queue';
import { startOutboxRelay } from './outbox-relay.js';

loadDotEnv();
const config = loadConfig();
const logger = createLogger({ service: 'worker', level: config.logLevel });
const pool = createPool(config.postgres, { applicationName: 'worker' });
const connection = createRedis(config.redis, { forWorker: true });

// Queue workers are registered here from Phase 3 onwards via createGuardedWorker().
const workers: Worker[] = [];
const relay = startOutboxRelay({ pool, connection, logger });

logger.info({ config: describeConfig(config) }, 'starting worker');
const switches = await getEffectiveSwitches(pool);
logger.info({ switches, queues: workers.map((w) => w.name) }, 'worker ready');
if (!switches.jobsEnabled) logger.warn('global jobs switch is off; jobs will be deferred');

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, 'shutting down');
  await relay.stop();
  await Promise.allSettled(workers.map((worker) => worker.close()));
  await Promise.allSettled([pool.end(), connection.quit()]);
}
process.once('SIGINT', (signal) => void shutdown(signal));
process.once('SIGTERM', (signal) => void shutdown(signal));
