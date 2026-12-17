import { describeConfig, loadConfig, loadDotEnv } from '@autopilot/config';
import { createPool, PgApiClientStore, pingDatabase } from '@autopilot/database';
import { createLogger } from '@autopilot/observability';
import { createRedis, pingRedis, queueJobCounts } from '@autopilot/queue';
import { HttpMetrics } from './metrics.js';
import { LocalFsBlobStore } from '@autopilot/storage';
import {
  createProviderRegistry,
  EncryptedFileSecretStore,
  parseSecretKey,
  publishingResolver,
} from '@autopilot/providers';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { buildApp } from './app.js';

loadDotEnv();
const config = loadConfig();
const logger = createLogger({ service: 'api', level: config.logLevel });
const pool = createPool(config.postgres, { applicationName: 'api' });
const redis = createRedis(config.redis);
const jobCounts = queueJobCounts(redis);

// Production refuses to start without REPORT_LINK_SECRET (see config). Elsewhere a missing secret
// gets a per-process key: links work until the API restarts.
const reportLinkSecret = config.reportLinks.secret ?? randomBytes(32).toString('base64url');
if (!config.reportLinks.secret) {
  logger.warn('REPORT_LINK_SECRET is not set; report links stop working when the API restarts');
}

const app = await buildApp({
  logger,
  apiClients: new PgApiClientStore(pool),
  health: { database: () => pingDatabase(pool), redis: () => pingRedis(redis) },
  rateLimit: { redis, limits: config.rateLimits },
  trustProxyHops: config.trustProxyHops,
  domain: {
    pool,
    settings: {
      blobs: new LocalFsBlobStore(join(config.dataDir, 'blobs')),
      reportLinks: { secret: reportLinkSecret, baseUrl: config.reportLinks.baseUrl },
      metrics: { http: new HttpMetrics(), queueCounts: jobCounts },
      // AI keys entered in the dashboard; the worker reads the same directory.
      ...(config.secretsEncryptionKey
        ? {
            secrets: new EncryptedFileSecretStore({
              dir: join(config.dataDir, 'secrets'),
              key: parseSecretKey(config.secretsEncryptionKey),
            }),
          }
        : {}),
      aiFallback: config.creative.anthropicApiKey
        ? { provider: 'anthropic', model: config.creative.model }
        : null,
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
  await jobCounts.close();
  await Promise.allSettled([pool.end(), redis.quit()]);
}
process.once('SIGINT', (signal) => void shutdown(signal));
process.once('SIGTERM', (signal) => void shutdown(signal));

logger.info({ config: describeConfig(config) }, 'starting api');
await app.listen({ host: config.api.host, port: config.api.port });
