import type { FastifyInstance } from 'fastify';
import { Health } from '@autopilot/contracts';

export type HealthCheck = () => Promise<void>;

export interface HealthChecks {
  database: HealthCheck;
  redis: HealthCheck;
}

const CHECK_TIMEOUT_MS = 2_000;

async function probe(check: HealthCheck): Promise<'ok' | 'down'> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('health check timed out')), CHECK_TIMEOUT_MS);
  });
  try {
    await Promise.race([check(), timeout]);
    return 'ok';
  } catch {
    return 'down';
  } finally {
    clearTimeout(timer);
  }
}

export function healthRoutes(app: FastifyInstance, checks: HealthChecks): void {
  app.get('/health', { config: { public: true } }, async (request, reply) => {
    const [database, redis] = await Promise.all([probe(checks.database), probe(checks.redis)]);
    const healthy = database === 'ok' && redis === 'ok';
    if (!healthy) request.log.warn({ database, redis }, 'health check degraded');
    const body = Health.parse({
      status: healthy ? 'ok' : 'degraded',
      timestamp: new Date().toISOString(),
      checks: { database, redis },
    });
    return reply.status(healthy ? 200 : 503).send(body);
  });
}
