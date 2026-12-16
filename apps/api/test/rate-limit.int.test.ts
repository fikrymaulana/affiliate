import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { loadConfig, loadDotEnv } from '@autopilot/config';
import { createRedis } from '@autopilot/queue';
import { OWNER_KEY, testApp } from './helpers.js';

describe('rate limiting against Redis', () => {
  loadDotEnv();
  // A separate logical database so test keys never touch the development data.
  const redis = createRedis(loadConfig().redis, { db: 12 });
  const apps: FastifyInstance[] = [];
  const start = Date.now();
  const clock = () => start;

  beforeAll(async () => {
    await redis.flushdb();
    // Two API instances sharing one Redis, as in a multi-instance deployment.
    for (let i = 0; i < 2; i++) {
      const { app } = await testApp({
        rateLimit: {
          redis,
          limits: {
            readsPerMinute: 4,
            writesPerMinute: 2,
            publicPerMinute: 2,
            authFailuresPerMinute: 5,
          },
          now: clock,
        },
        routes: (v1) => {
          v1.get('/thing', { config: { roles: ['owner'] } }, () => ({ ok: true }));
        },
      });
      apps.push(app);
    }
  });
  afterAll(async () => {
    await Promise.all(apps.map((a) => a.close()));
    await redis.flushdb();
    await redis.quit();
  });

  it('shares one budget across instances and expires its windows', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) {
      const app = apps[i % 2] as FastifyInstance;
      statuses.push(
        (
          await app.inject({
            method: 'GET',
            url: '/v1/thing',
            headers: { authorization: `Bearer ${OWNER_KEY}`, 'x-request-id': randomUUID() },
          })
        ).statusCode,
      );
    }
    expect(statuses).toEqual([200, 200, 200, 200, 429, 429]);
    const keys = await redis.keys('rl:read:*');
    expect(keys).toHaveLength(1);
    const ttl = await redis.pttl(keys[0] as string);
    expect(ttl).toBeGreaterThan(60_000);
    expect(ttl).toBeLessThanOrEqual(120_000);
  });
});
