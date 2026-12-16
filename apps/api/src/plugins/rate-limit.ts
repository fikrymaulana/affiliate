import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import fp from 'fastify-plugin';
import { AppError } from '@autopilot/observability';

export interface RateLimits {
  /** Per API client per minute, GET requests. */
  readsPerMinute: number;
  /** Per API client per minute, other methods. */
  writesPerMinute: number;
  /** Per IP per minute on public routes (report pages). /health is exempt. */
  publicPerMinute: number;
  /** Failed authentications per IP per minute before that IP is refused outright. */
  authFailuresPerMinute: number;
}

export const DEFAULT_RATE_LIMITS: RateLimits = {
  readsPerMinute: 600,
  writesPerMinute: 120,
  publicPerMinute: 60,
  authFailuresPerMinute: 20,
};

/** The Redis commands the limiter uses (an ioredis client satisfies it). */
export interface RateLimitStore {
  get(key: string): Promise<string | null>;
  incrby(key: string, by: number): Promise<number>;
  pexpire(key: string, ms: number): Promise<number>;
}

const WINDOW_MS = 60_000;

/**
 * Fixed one-minute windows in Redis (`INCR` + `PEXPIRE`), shared by every API instance.
 *
 * - Before authentication: an IP with too many failed authentications in the window is refused,
 *   and public routes are limited per IP.
 * - After authentication, before the body is parsed: reads and writes are limited per client.
 *
 * If Redis is unavailable the limiter fails open and logs a warning; /health reports Redis down.
 */
export const rateLimit = fp(
  (
    app: FastifyInstance,
    options: { redis: RateLimitStore; limits: RateLimits; now?: () => number },
  ) => {
    const { redis, limits } = options;
    const now = options.now ?? Date.now;

    /** Increments a bucket; returns the count, or null if Redis failed (fail open). */
    async function hit(
      request: FastifyRequest,
      bucket: string,
      by = 1,
    ): Promise<{ count: number; resetMs: number } | null> {
      const window = Math.floor(now() / WINDOW_MS);
      const key = `rl:${bucket}:${window}`;
      try {
        const count = by === 0 ? Number((await redis.get(key)) ?? 0) : await redis.incrby(key, by);
        if (by > 0 && count === by) await redis.pexpire(key, WINDOW_MS * 2);
        return { count, resetMs: (window + 1) * WINDOW_MS - now() };
      } catch (error) {
        request.log.warn(
          { err: error, bucket: bucket.split(':')[0] },
          'rate limiter unavailable; allowing request',
        );
        return null;
      }
    }

    function enforce(
      reply: FastifyReply,
      limit: number,
      state: { count: number; resetMs: number } | null,
      what: string,
    ) {
      if (!state) return;
      const retryAfter = Math.max(1, Math.ceil(state.resetMs / 1000));
      void reply.header('x-ratelimit-limit', limit);
      void reply.header('x-ratelimit-remaining', Math.max(0, limit - state.count));
      if (state.count > limit) {
        void reply.header('retry-after', retryAfter);
        throw new AppError('RATE_LIMITED', `Too many ${what}; retry after ${retryAfter} s.`, {
          statusCode: 429,
          retryable: true,
          details: { limit, windowSeconds: WINDOW_MS / 1000, retryAfterSeconds: retryAfter },
        });
      }
    }

    app.addHook('onRequest', async (request, reply) => {
      const config = request.routeOptions.config;
      if (request.url.startsWith('/v1/health')) return;
      const failures = await hit(request, `authfail:${request.ip}`, 0);
      if (failures && failures.count >= limits.authFailuresPerMinute) {
        enforce(
          reply,
          limits.authFailuresPerMinute,
          { ...failures, count: failures.count + 1 },
          'failed authentications from this address',
        );
      }
      if (config.public) {
        enforce(
          reply,
          limits.publicPerMinute,
          await hit(request, `public:${request.ip}`),
          'requests from this address',
        );
      }
    });

    app.addHook('preParsing', async (request, reply) => {
      const principal = request.principal;
      if (!principal) return;
      const write = request.method !== 'GET' && request.method !== 'HEAD';
      const limit = write ? limits.writesPerMinute : limits.readsPerMinute;
      enforce(
        reply,
        limit,
        await hit(request, `${write ? 'write' : 'read'}:${principal.id}`),
        write ? 'writes' : 'reads',
      );
    });

    app.addHook('onResponse', async (request, reply) => {
      if (reply.statusCode === 401) await hit(request, `authfail:${request.ip}`);
    });
  },
  { name: 'rate-limit' },
);
