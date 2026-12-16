import { randomUUID } from 'node:crypto';
import Fastify, { LogController, type FastifyBaseLogger, type FastifyInstance } from 'fastify';
import type { ApiClientStore } from '@autopilot/database';
import type { Logger } from '@autopilot/observability';
import './types.js';
import { auth } from './plugins/auth.js';
import { errorHandler } from './plugins/error-handler.js';
import { healthRoutes, type HealthChecks } from './routes/health.js';

export interface AppDependencies {
  logger: Logger;
  apiClients: ApiClientStore;
  health: HealthChecks;
  /** Extra routes registered under /v1 (used by tests and later phases). */
  routes?: (app: FastifyInstance) => void | Promise<void>;
}

// Accept a caller-supplied correlation ID only if it is short and log-safe.
const SAFE_REQUEST_ID = /^[A-Za-z0-9._:-]{8,128}$/;

export async function buildApp(deps: AppDependencies): Promise<FastifyInstance> {
  // Widened so the instance keeps Fastify's default logger type parameter.
  const loggerInstance: FastifyBaseLogger = deps.logger;
  const app = Fastify({
    loggerInstance,
    logController: new LogController({ requestIdLogLabel: 'correlationId' }),
    requestIdHeader: false,
    genReqId: (req) => {
      const header = req.headers['x-request-id'];
      return typeof header === 'string' && SAFE_REQUEST_ID.test(header) ? header : randomUUID();
    },
    bodyLimit: 1_048_576,
  });

  app.addHook('onSend', async (request, reply) => {
    reply.header('x-request-id', request.id);
  });

  await app.register(errorHandler);
  await app.register(auth, { store: deps.apiClients });
  await app.register(
    async (v1) => {
      healthRoutes(v1, deps.health);
      await deps.routes?.(v1);
    },
    { prefix: '/v1' },
  );
  return app;
}
