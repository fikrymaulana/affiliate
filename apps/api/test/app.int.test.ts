import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { PgApiClientStore, pingDatabase } from '@autopilot/database';
import { createTestDatabase, type TestDatabase } from '@autopilot/database/testing';
import { createRedis, pingRedis } from '@autopilot/queue';
import { buildApp } from '../src/app.js';
import { captureLogger } from './helpers.js';

describe('API against real PostgreSQL and Redis', () => {
  let db: TestDatabase;
  let app: FastifyInstance;
  let lines: string[];
  let redis: ReturnType<typeof createRedis>;

  beforeAll(async () => {
    db = await createTestDatabase({ migrate: true });
    redis = createRedis(db.config.redis);
    const captured = captureLogger();
    lines = captured.lines;
    app = await buildApp({
      logger: captured.logger,
      apiClients: new PgApiClientStore(db.pool),
      health: { database: () => pingDatabase(db.pool), redis: () => pingRedis(redis) },
      routes: (v1) => {
        v1.get('/whoami', { config: { roles: ['owner', 'automation'] } }, (request) => ({
          name: request.principal?.name,
          role: request.principal?.role,
        }));
      },
    });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
    redis.disconnect();
    await db.drop();
  });

  it('/v1/health checks both dependencies', async () => {
    const res = await app.inject({ method: 'GET', url: '/v1/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: 'ok', checks: { database: 'ok', redis: 'ok' } });
  });

  it('authenticates a key created through the store and logs no secret', async () => {
    const { key } = await new PgApiClientStore(db.pool).create('n8n', 'automation');
    const res = await app.inject({
      method: 'GET',
      url: '/v1/whoami',
      headers: { authorization: `Bearer ${key}` },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ name: 'n8n', role: 'automation' });
    expect(lines.join('')).not.toContain(key);
  });

  it('rejects a revoked key', async () => {
    const store = new PgApiClientStore(db.pool);
    const { key } = await store.create('temp', 'owner');
    await store.revoke('temp');
    const res = await app.inject({
      method: 'GET',
      url: '/v1/whoami',
      headers: { authorization: `Bearer ${key}` },
    });
    expect(res.statusCode).toBe(401);
  });
});
