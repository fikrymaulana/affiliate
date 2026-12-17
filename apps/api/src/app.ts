import { randomUUID } from 'node:crypto';
import Fastify, { LogController, type FastifyBaseLogger, type FastifyInstance } from 'fastify';
import { PgDashboardUserStore, type ApiClientStore, type Pool } from '@autopilot/database';
import type { Logger } from '@autopilot/observability';
import './types.js';
import { auth } from './plugins/auth.js';
import { errorHandler } from './plugins/error-handler.js';
import { httpMetrics } from './metrics.js';
import { idempotency } from './plugins/idempotency.js';
import { rateLimit, type RateLimitStore, type RateLimits } from './plugins/rate-limit.js';
import type { RegisteredRoute } from './route.js';
import { catalogRoutes } from './routes/catalog.js';
import { configRoutes } from './routes/config.js';
import { contentRoutes } from './routes/content.js';
import { healthRoutes, type HealthChecks } from './routes/health.js';
import { IMPORT_BODY_LIMIT, importRoutes } from './routes/imports.js';
import { routeKit, type DomainSettings } from './routes/kit.js';
import { operationsRoutes } from './routes/operations.js';
import { publishingRoutes } from './routes/publishing.js';
import { reportViewRoutes } from './routes/report-views.js';
import { CREATIVE_UPLOAD_LIMIT } from '@autopilot/domain';
import { creativeFileRoutes, creativeRoutes } from './routes/creative.js';
import { aiRoutes } from './routes/ai.js';
import { sessionRoutes } from './routes/sessions.js';
import { videoFileRoutes } from './routes/video-files.js';

declare module 'fastify' {
  interface FastifyInstance {
    /** Domain routes with their roles, for contract tests against openapi.yaml. */
    registeredRoutes: RegisteredRoute[];
  }
}

export interface AppDependencies {
  logger: Logger;
  apiClients: ApiClientStore;
  health: HealthChecks;
  /** Database access for the domain API. Without it only /v1/health (and `routes`) exist. */
  domain?: { pool: Pool; settings: DomainSettings };
  /** Redis-backed rate limits; omitted in tests that don't exercise them. */
  rateLimit?: { redis: RateLimitStore; limits: RateLimits; now?: () => number };
  /** Reverse-proxy hops to trust for the client IP (Fastify `trustProxy`); 0 trusts none. */
  trustProxyHops?: number;
  /** Dashboard session lifetime; defaults to 12 hours (tests shorten it). */
  sessionTtlMs?: number;
  /** Extra routes registered under /v1 (used by tests). */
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
    // Trust only the configured number of proxy hops when resolving the client IP.
    trustProxy: (_address: string, hop: number) => hop < (deps.trustProxyHops ?? 0),
  });

  const registry: RegisteredRoute[] = [];
  app.decorate('registeredRoutes', registry);

  app.addHook('onSend', async (request, reply) => {
    reply.header('x-request-id', request.id);
  });

  // Owner imports may be uploaded as raw CSV.
  app.addContentTypeParser(
    'text/csv',
    { parseAs: 'string', bodyLimit: IMPORT_BODY_LIMIT },
    (_request, body, done) => {
      done(null, body);
    },
  );

  // Creative Studio uploads arrive as raw bytes; the domain checks the file type itself.
  app.addContentTypeParser(
    'application/octet-stream',
    { parseAs: 'buffer', bodyLimit: CREATIVE_UPLOAD_LIMIT },
    (_request, body, done) => {
      done(null, body);
    },
  );

  await app.register(errorHandler);
  if (deps.rateLimit) await app.register(rateLimit, deps.rateLimit);
  await app.register(auth, { store: deps.apiClients });
  if (deps.domain?.settings.metrics)
    await app.register(httpMetrics, { metrics: deps.domain.settings.metrics.http });
  if (deps.domain) await app.register(idempotency, { pool: deps.domain.pool });
  await app.register(
    async (v1) => {
      healthRoutes(v1, deps.health);
      if (deps.domain) {
        const kit = routeKit(v1, deps.domain.pool, registry, deps.domain.settings);
        configRoutes(kit);
        catalogRoutes(kit);
        contentRoutes(kit);
        publishingRoutes(kit);
        operationsRoutes(kit);
        importRoutes(kit);
        creativeRoutes(kit);
        aiRoutes(kit);
        creativeFileRoutes(v1, deps.domain.pool, deps.domain.settings.blobs);
        reportViewRoutes(v1, deps.domain.pool, deps.domain.settings.reportLinks);
        videoFileRoutes(v1, deps.domain.pool, deps.domain.settings.blobs);
        sessionRoutes(v1, {
          users: new PgDashboardUserStore(deps.domain.pool),
          ...(deps.rateLimit ? { redis: deps.rateLimit.redis } : {}),
          ...(deps.sessionTtlMs ? { sessionTtlMs: deps.sessionTtlMs } : {}),
        });
      }
      await deps.routes?.(v1);
    },
    { prefix: '/v1' },
  );
  return app;
}
