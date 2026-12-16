import { describeConfig, loadConfig, loadDotEnv } from '@autopilot/config';
import { createPool, PgApiClientStore, pingDatabase } from '@autopilot/database';
import { createLogger } from '@autopilot/observability';
import { createRedis, pingRedis } from '@autopilot/queue';
import { LocalFsBlobStore } from '@autopilot/storage';
import { createProviderRegistry, publishingResolver } from '@autopilot/providers';
import { join } from 'node:path';
import { buildApp } from './app.js';

loadDotEnv();
const config = loadConfig();
const logger = createLogger({ service: 'api', level: config.logLevel });
const pool = createPool(config.postgres, { applicationName: 'api' });
const redis = createRedis(config.redis);

const app = await buildApp({
  logger,
  apiClients: new PgApiClientStore(pool),
  health: { database: () => pingDatabase(pool), redis: () => pingRedis(redis) },
  domain: {
    pool,
    settings: {
      blobs: new LocalFsBlobStore(join(config.dataDir, 'blobs')),
      publishing: {
        production: config.nodeEnv === 'production',
        environmentMode: config.publishMode,
        dailyCap: config.publishDailyCap,
        resolveProvider: publishingResolver(
          createProviderRegistry({
            pool,
            nodeEnv: config.nodeEnv,
            mockProviders: config.mockProviders,
          }),
          config.nodeEnv === 'production',
        ),
      },
    },
  },
});

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, 'shutting down');
  await app.close();
  await Promise.allSettled([pool.end(), redis.quit()]);
}
process.once('SIGINT', (signal) => void shutdown(signal));
process.once('SIGTERM', (signal) => void shutdown(signal));

logger.info({ config: describeConfig(config) }, 'starting api');
await app.listen({ host: config.api.host, port: config.api.port });
