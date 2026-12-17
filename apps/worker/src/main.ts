import type { Worker } from 'bullmq';
import { describeConfig, loadConfig, loadDotEnv } from '@autopilot/config';
import { createPool, getEffectiveSwitches } from '@autopilot/database';
import { createLogger } from '@autopilot/observability';
import {
  createProviderRegistry,
  EncryptedFileSecretStore,
  parseSecretKey,
  publishingResolver,
  syncCapabilities,
  type CircuitBreaker,
} from '@autopilot/providers';
import { createRedis, QUEUES } from '@autopilot/queue';
import { LocalFsBlobStore } from '@autopilot/storage';
import { join } from 'node:path';
import { createGuardedWorker } from './guarded-worker.js';
import { createRunProcessor } from './runs/processor.js';
import { startOutboxRelay } from './outbox-relay.js';
import { startScheduler } from './scheduler.js';

// Frequent enough that a new account's capabilities appear within minutes.
const CAPABILITY_SYNC_INTERVAL_MS = 15 * 60 * 1000;

loadDotEnv();
const config = loadConfig();
const logger = createLogger({ service: 'worker', level: config.logLevel });
const pool = createPool(config.postgres, { applicationName: 'worker' });
const connection = createRedis(config.redis, { forWorker: true });
const providers = createProviderRegistry({
  pool,
  nodeEnv: config.nodeEnv,
  mockProviders: config.mockProviders,
  ...(config.creative.anthropicApiKey
    ? {
        anthropic: {
          apiKey: config.creative.anthropicApiKey,
          model: config.creative.model,
          effort: config.creative.effort,
        },
      }
    : {}),
});
const publishing = {
  production: config.nodeEnv === 'production',
  environmentMode: config.publishMode,
  dailyCap: config.publishDailyCap,
  resolveProvider: publishingResolver(providers, config.nodeEnv === 'production'),
};

const workers: Worker[] = [
  createGuardedWorker(
    QUEUES.agentRuns,
    createRunProcessor({
      pool,
      providers,
      logger,
      discoveryLimit: config.discoveryMaxProducts,
      breakers: new Map<string, CircuitBreaker>(),
      publishing,
      aiMonthlyBudgetUsd: config.creative.monthlyBudgetUsd,
      aiEffort: config.creative.effort,
      ...(config.secretsEncryptionKey
        ? {
            secrets: new EncryptedFileSecretStore({
              dir: join(config.dataDir, 'secrets'),
              key: parseSecretKey(config.secretsEncryptionKey),
            }),
          }
        : {}),
      blobs: new LocalFsBlobStore(join(config.dataDir, 'blobs')),
      media: {
        ffmpegPath: config.media.ffmpegPath,
        ffprobePath: config.media.ffprobePath,
        ...(config.media.fontFiles ? { fontFiles: config.media.fontFiles } : {}),
      },
    }),
    { pool, connection, logger, concurrency: config.workerConcurrency },
  ),
];
const relay = startOutboxRelay({ pool, connection, logger });
const syncProviderCapabilities = async () => {
  try {
    logger.info(await syncCapabilities(pool, providers, logger), 'provider capabilities synced');
  } catch (error) {
    logger.error({ err: error }, 'provider capability sync failed');
  }
};
const scheduler = await startScheduler({
  pool,
  connection,
  logger,
  publishing,
  syncCapabilities: syncProviderCapabilities,
});

logger.info({ config: describeConfig(config) }, 'starting worker');
await syncProviderCapabilities();
const capabilityTimer = setInterval(
  () => void syncProviderCapabilities(),
  CAPABILITY_SYNC_INTERVAL_MS,
);
const switches = await getEffectiveSwitches(pool);
logger.info(
  { switches, queues: workers.map((w) => w.name), mockProviders: config.mockProviders },
  'worker ready',
);
if (!switches.jobsEnabled) logger.warn('global jobs switch is off; jobs will be deferred');

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, 'shutting down');
  clearInterval(capabilityTimer);
  await relay.stop();
  await scheduler.stop();
  await Promise.allSettled(workers.map((worker) => worker.close()));
  await Promise.allSettled([pool.end(), connection.quit()]);
}
process.once('SIGINT', (signal) => void shutdown(signal));
process.once('SIGTERM', (signal) => void shutdown(signal));
