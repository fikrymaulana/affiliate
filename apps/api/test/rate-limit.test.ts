import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { RateLimitStore } from '../src/plugins/rate-limit.js';
import { OWNER_KEY, REVIEWER_KEY, testApp } from './helpers.js';

/** An in-memory stand-in for Redis with the commands the limiter uses. */
class MemoryStore implements RateLimitStore {
  readonly data = new Map<string, number>();
  failing = false;
  get(key: string) {
    if (this.failing) return Promise.reject(new Error('redis down'));
    return Promise.resolve(this.data.has(key) ? String(this.data.get(key)) : null);
  }
  incrby(key: string, by: number) {
    if (this.failing) return Promise.reject(new Error('redis down'));
    const next = (this.data.get(key) ?? 0) + by;
    this.data.set(key, next);
    return Promise.resolve(next);
  }
  pexpire() {
    return Promise.resolve(1);
  }
}

const limits = {
  readsPerMinute: 3,
  writesPerMinute: 2,
  publicPerMinute: 2,
  authFailuresPerMinute: 2,
};
const bearer = (key: string) => ({ authorization: `Bearer ${key}` });

describe('rate limiting', () => {
  let app: FastifyInstance;
  let clock = Date.parse('2026-12-16T00:00:10Z');
  const store = new MemoryStore();

  async function setup() {
    store.data.clear();
    store.failing = false;
    clock = Date.parse('2026-12-16T00:00:10Z');
    ({ app } = await testApp({
      rateLimit: { redis: store, limits, now: () => clock },
      routes: (v1) => {
        v1.get('/thing', { config: { roles: ['owner', 'reviewer'] } }, () => ({ ok: true }));
        v1.post('/thing', { config: { roles: ['owner'] } }, () => ({ ok: true }));
        v1.get('/page', { config: { public: true } }, () => 'page');
      },
    }));
  }
  afterEach(async () => {
    await app.close();
  });

  it('limits reads per client, with headers and Retry-After, and resets in the next window', async () => {
    await setup();
    const statuses = [];
    for (let i = 0; i < 4; i++) {
      statuses.push(
        (await app.inject({ method: 'GET', url: '/v1/thing', headers: bearer(OWNER_KEY) }))
          .statusCode,
      );
    }
    expect(statuses).toEqual([200, 200, 200, 429]);
    const limited = await app.inject({
      method: 'GET',
      url: '/v1/thing',
      headers: bearer(OWNER_KEY),
    });
    expect(limited.headers['retry-after']).toBe('50');
    expect(limited.headers['x-ratelimit-remaining']).toBe('0');
    expect(limited.json()).toMatchObject({ code: 'RATE_LIMITED', retryable: true });
    // Another client has its own budget.
    expect(
      (await app.inject({ method: 'GET', url: '/v1/thing', headers: bearer(REVIEWER_KEY) }))
        .statusCode,
    ).toBe(200);
    clock += 60_000;
    expect(
      (await app.inject({ method: 'GET', url: '/v1/thing', headers: bearer(OWNER_KEY) }))
        .statusCode,
    ).toBe(200);
  });

  it('keeps a separate, smaller budget for writes', async () => {
    await setup();
    const post = () =>
      app.inject({ method: 'POST', url: '/v1/thing', headers: bearer(OWNER_KEY), payload: {} });
    expect([
      (await post()).statusCode,
      (await post()).statusCode,
      (await post()).statusCode,
    ]).toEqual([200, 200, 429]);
    expect(
      (await app.inject({ method: 'GET', url: '/v1/thing', headers: bearer(OWNER_KEY) }))
        .statusCode,
    ).toBe(200);
  });

  it('limits public pages per IP and leaves /health alone', async () => {
    await setup();
    const page = () => app.inject({ method: 'GET', url: '/v1/page' });
    expect([
      (await page()).statusCode,
      (await page()).statusCode,
      (await page()).statusCode,
    ]).toEqual([200, 200, 429]);
    for (let i = 0; i < 5; i++)
      expect((await app.inject({ method: 'GET', url: '/v1/health' })).statusCode).toBe(200);
  });

  it('refuses an address after repeated failed authentications, even with a valid key', async () => {
    await setup();
    const bad = () => app.inject({ method: 'GET', url: '/v1/thing', headers: bearer('aak_wrong') });
    expect([(await bad()).statusCode, (await bad()).statusCode]).toEqual([401, 401]);
    const blocked = await app.inject({
      method: 'GET',
      url: '/v1/thing',
      headers: bearer(OWNER_KEY),
    });
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json()).toMatchObject({
      message: expect.stringContaining('failed authentications') as unknown,
    });
  });

  it('fails open when the store is unavailable', async () => {
    await setup();
    store.failing = true;
    for (let i = 0; i < 5; i++) {
      expect(
        (await app.inject({ method: 'GET', url: '/v1/thing', headers: bearer(OWNER_KEY) }))
          .statusCode,
      ).toBe(200);
    }
  });
});
