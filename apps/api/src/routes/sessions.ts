import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { PgDashboardUserStore } from '@autopilot/database';
import { AppError } from '@autopilot/observability';
import type { RateLimitStore } from '../plugins/rate-limit.js';

/** Failed logins per username before the username is refused for the rest of the window. */
export const LOGIN_FAILURES_PER_USERNAME = 10;
const LOGIN_WINDOW_MS = 15 * 60_000;

const LoginBody = z.object({
  username: z.string().trim().min(1).max(64),
  password: z.string().min(1).max(1024),
});

const invalidCredentials = () =>
  new AppError('INVALID_CREDENTIALS', 'Username or password is incorrect.', { statusCode: 401 });

export interface SessionDependencies {
  users: PgDashboardUserStore;
  /** Per-username failure counter; without it only the per-IP auth-failure limit applies. */
  redis?: RateLimitStore;
  sessionTtlMs?: number;
}

/**
 * Dashboard login and logout.
 *
 * - POST /v1/sessions (public): a username and password become a session key that expires after
 *   12 hours. A failure is a plain 401, which also counts toward the per-IP auth-failure limit;
 *   ten failures for one username refuse that username for 15 minutes.
 * - DELETE /v1/sessions/current: revokes the session key that made the request.
 */
export function sessionRoutes(app: FastifyInstance, deps: SessionDependencies): void {
  app.post('/sessions', { config: { public: true } }, async (request, reply) => {
    const parsed = LoginBody.safeParse(request.body);
    if (!parsed.success)
      throw new AppError('VALIDATION_FAILED', 'Send a username and a password.', {
        statusCode: 400,
      });
    const { username, password } = parsed.data;
    const bucket = `rl:loginfail:${username.toLowerCase()}`;

    const failures = deps.redis ? await countFailures(deps.redis, bucket, request.log) : 0;
    if (failures >= LOGIN_FAILURES_PER_USERNAME) {
      void reply.header('retry-after', LOGIN_WINDOW_MS / 1000);
      throw new AppError('RATE_LIMITED', 'Too many failed logins for this user; try again later.', {
        statusCode: 429,
        retryable: true,
      });
    }

    const session = await deps.users.login(username, password, deps.sessionTtlMs);
    if (!session) {
      if (deps.redis) await recordFailure(deps.redis, bucket, request.log);
      throw invalidCredentials();
    }
    request.log.info(
      { username: session.user.username, sessionClient: session.client.name },
      'dashboard login',
    );
    return reply
      .status(201)
      .header('cache-control', 'no-store')
      .send({
        token: session.token,
        expiresAt: session.expiresAt.toISOString(),
        user: { username: session.user.username, role: session.user.role },
      });
  });

  app.delete(
    '/sessions/current',
    { config: { roles: ['owner', 'reviewer'] } },
    async (request, reply) => {
      const principal = request.principal;
      if (!principal || !(await deps.users.revokeSession(principal.id)))
        throw new AppError('NOT_A_SESSION', 'Only a dashboard session can be ended here.', {
          statusCode: 409,
        });
      request.log.info({ sessionClient: principal.name }, 'dashboard logout');
      return reply.status(204).send();
    },
  );
}

type Log = { warn: (obj: object, msg: string) => void };

async function countFailures(redis: RateLimitStore, key: string, log: Log): Promise<number> {
  try {
    return Number((await redis.get(key)) ?? 0);
  } catch (error) {
    log.warn({ err: error }, 'login limiter unavailable; allowing attempt');
    return 0;
  }
}

async function recordFailure(redis: RateLimitStore, key: string, log: Log): Promise<void> {
  try {
    if ((await redis.incrby(key, 1)) === 1) await redis.pexpire(key, LOGIN_WINDOW_MS);
  } catch (error) {
    log.warn({ err: error }, 'login limiter unavailable; failure not counted');
  }
}
