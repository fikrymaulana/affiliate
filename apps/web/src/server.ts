import { describeWebConfig, loadDotEnv, loadWebConfig } from '@autopilot/config';
import { createLogger } from '@autopilot/observability';
import { buildWebApp } from './app.js';

loadDotEnv();
const config = loadWebConfig();
const logger = createLogger({ service: 'web', level: config.logLevel });

const app = await buildWebApp({
  logger,
  apiUrl: config.apiUrl,
  secureCookie: config.secureCookie,
  trustProxyHops: config.trustProxyHops,
  ...(config.sessionSecret ? { sessionSecret: config.sessionSecret } : {}),
});

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, 'shutting down');
  await app.close();
}
process.once('SIGINT', (signal) => void shutdown(signal));
process.once('SIGTERM', (signal) => void shutdown(signal));

logger.info({ config: describeWebConfig(config) }, 'starting web');
await app.listen({ host: config.host, port: config.port });
