import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PgDashboardUserStore } from '@autopilot/database';
import {
  createContent,
  recordObservation,
  SYSTEM_ACTOR,
  type DomainContext,
} from '@autopilot/domain';
import { LocalFsBlobStore } from '@autopilot/storage';
import type { RateLimitStore } from '../src/plugins/rate-limit.js';
import { LOGIN_FAILURES_PER_USERNAME } from '../src/routes/sessions.js';
import { createHarness, type Harness } from './harness.js';
import { validateResponse } from './spec.js';

class MemoryStore implements RateLimitStore {
  readonly data = new Map<string, number>();
  get(key: string) {
    return Promise.resolve(this.data.has(key) ? String(this.data.get(key)) : null);
  }
  incrby(key: string, by: number) {
    const next = (this.data.get(key) ?? 0) + by;
    this.data.set(key, next);
    return Promise.resolve(next);
  }
  pexpire() {
    return Promise.resolve(1);
  }
}

const PASSWORD = 'correct horse battery staple';

describe('dashboard sessions and video files (PostgreSQL)', () => {
  let h: Harness;
  let users: PgDashboardUserStore;
  const redis = new MemoryStore();

  /** A raw request, validated against openapi.yaml like the harness's `call`. */
  async function send(
    method: 'GET' | 'POST' | 'DELETE',
    url: string,
    options: { token?: string; body?: unknown; headers?: Record<string, string> } = {},
  ) {
    const headers: Record<string, string> = { ...options.headers };
    if (options.token) headers.authorization = `Bearer ${options.token}`;
    if (method === 'DELETE') headers['idempotency-key'] = `test-${randomUUID()}`;
    const res = await h.app.inject({
      method,
      url,
      headers,
      ...(options.body !== undefined ? { payload: options.body as Record<string, unknown> } : {}),
    });
    const type = String(res.headers['content-type'] ?? 'application/json');
    const body: unknown = type.startsWith('application/json') && res.body ? res.json() : res.body;
    const problems = type.startsWith('video/')
      ? []
      : validateResponse(method, url, res.statusCode, body, type);
    expect(problems, `${method} ${url} → ${res.statusCode}: ${res.body}`).toEqual([]);
    return { status: res.statusCode, body: body as Record<string, unknown>, res };
  }

  const login = (username: string, password: string) =>
    send('POST', '/v1/sessions', { body: { username, password } });

  beforeAll(async () => {
    h = await createHarness({
      rateLimit: {
        redis,
        limits: {
          readsPerMinute: 1000,
          writesPerMinute: 1000,
          publicPerMinute: 1000,
          authFailuresPerMinute: 1000,
        },
      },
    });
    users = new PgDashboardUserStore(h.db.pool);
    await users.create('Owner.One', PASSWORD, 'owner');
    await users.create('reviewer', PASSWORD, 'reviewer');
  });

  afterAll(async () => {
    await h.close();
  });

  it('logs in case-insensitively and the session key works like an API key', async () => {
    const res = await login('OWNER.one', PASSWORD);
    expect(res.status).toBe(201);
    expect(res.res.headers['cache-control']).toBe('no-store');
    expect(res.body.user).toEqual({ username: 'owner.one', role: 'owner' });
    const expiresIn = Date.parse(String(res.body.expiresAt)) - Date.now();
    expect(expiresIn).toBeGreaterThan(11.9 * 3600_000);
    expect(expiresIn).toBeLessThanOrEqual(12 * 3600_000);

    const products = await send('GET', '/v1/products', { token: String(res.body.token) });
    expect(products.status).toBe(200);
  });

  it('records the user as the actor in the audit log', async () => {
    const token = String((await login('owner.one', PASSWORD)).body.token);
    const res = await h.app.inject({
      method: 'PATCH',
      url: '/v1/markets/US',
      headers: { authorization: `Bearer ${token}`, 'idempotency-key': `t-${randomUUID()}` },
      payload: { freshnessHours: 48 },
    });
    expect(res.statusCode).toBe(200);
    const { rows } = await h.db.pool.query<{ actor_type: string; details: { actorName: string } }>(
      `SELECT actor_type, details FROM audit_logs ORDER BY created_at DESC LIMIT 1`,
    );
    expect(rows[0]?.actor_type).toBe('owner');
    expect(rows[0]?.details.actorName).toMatch(/^session:owner\.one:[a-f0-9]{12}$/);
  });

  it('gives a wrong password, an unknown user and a disabled user the same 401', async () => {
    await users.create('leaver', PASSWORD, 'reviewer');
    await users.disable('leaver');
    for (const [username, password] of [
      ['owner.one', 'wrong password!!'],
      ['nobody', PASSWORD],
      ['leaver', PASSWORD],
    ] as const) {
      const res = await login(username, password);
      expect(res.status).toBe(401);
      expect(res.body.code).toBe('INVALID_CREDENTIALS');
    }
    expect(h.logs.join('\n')).not.toContain(PASSWORD);
  });

  it('refuses a username after repeated failures, even with the right password', async () => {
    await users.create('target', PASSWORD, 'reviewer');
    for (let i = 0; i < LOGIN_FAILURES_PER_USERNAME; i++) {
      expect((await login('target', `guess number ${i}`)).status).toBe(401);
    }
    const locked = await login('TARGET', PASSWORD);
    expect(locked.status).toBe(429);
    expect(locked.res.headers['retry-after']).toBe('900');
    // Other users are unaffected.
    expect((await login('reviewer', PASSWORD)).status).toBe(201);
  });

  it('rejects malformed login bodies with 400', async () => {
    expect((await send('POST', '/v1/sessions', { body: { username: 'x' } })).status).toBe(400);
  });

  it('logout revokes the session; long-lived keys cannot be logged out', async () => {
    const token = String((await login('reviewer', PASSWORD)).body.token);
    expect((await send('DELETE', '/v1/sessions/current', { token })).status).toBe(204);
    expect((await send('GET', '/v1/products', { token })).status).toBe(401);

    const owner = await h.call('owner', 'DELETE', '/v1/sessions/current');
    expect(owner.status).toBe(409);
    const automation = await h.call('automation', 'DELETE', '/v1/sessions/current');
    expect(automation.status).toBe(403);
  });

  it('expired sessions stop working', async () => {
    const session = await users.login('reviewer', PASSWORD, 1);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect((await send('GET', '/v1/products', { token: session?.token ?? '' })).status).toBe(401);
  });

  it('changing the password or disabling the user ends every session', async () => {
    await users.create('rotator', PASSWORD, 'owner');
    const a = String((await login('rotator', PASSWORD)).body.token);
    const b = String((await login('rotator', PASSWORD)).body.token);
    await users.setPassword('rotator', 'a brand new password');
    expect((await send('GET', '/v1/products', { token: a })).status).toBe(401);
    expect((await send('GET', '/v1/products', { token: b })).status).toBe(401);
    expect((await login('rotator', PASSWORD)).status).toBe(401);
    expect((await login('rotator', 'a brand new password')).status).toBe(201);
  });

  it('long-lived key listings leave sessions out', async () => {
    const { rows } = await h.db.pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM api_clients WHERE user_id IS NOT NULL`,
    );
    expect(rows[0]?.n).toBeGreaterThan(0);
    const { PgApiClientStore } = await import('@autopilot/database');
    const listed = await new PgApiClientStore(h.db.pool).list();
    expect(listed.every((c) => !c.name.startsWith('session:'))).toBe(true);
  });

  describe('GET /videos/{id}/file', () => {
    let videoId: string;
    let pendingId: string;
    const bytes = Buffer.from(Array.from({ length: 1000 }, (_, i) => i % 256));

    beforeAll(async () => {
      const ctx: DomainContext = { pool: h.db.pool, actor: SYSTEM_ACTOR };
      const sku = randomUUID().slice(0, 8);
      const product = await recordObservation(ctx, {
        market: 'US',
        provider: 'manual',
        externalProductId: sku,
        title: 'Lamp',
        currency: 'USD',
        price: '19.99',
        sourceUrl: `https://seller.example.test/${sku}`,
        evidenceType: 'owner_export',
      });
      const content = await createContent(ctx, {
        productId: product.id,
        market: 'US',
        angle: 'review',
        language: 'en-US',
        hook: 'The lamp',
        script: 'Listed price: $19.99.',
        caption: 'Lamp. This post contains affiliate links.',
        disclosureText: 'This post contains affiliate links.',
        claimEvidence: [],
      });
      const blob = await new LocalFsBlobStore(h.blobDir).put('videos/us', bytes, 'mp4');
      const insert = (status: string, key: string | null) =>
        h.db.pool.query<{ id: string }>(
          `INSERT INTO videos (content_idea_id, market_id, render_status, storage_key, sha256, size_bytes, mime_type)
           SELECT id, market_id, $2, $3, $4, $5, 'video/mp4' FROM content_ideas WHERE id = $1 RETURNING id`,
          [content.id, status, key, 'a'.repeat(64), bytes.length],
        );
      videoId = (await insert('rendered', blob.key)).rows[0]?.id ?? '';
      pendingId = (await insert('pending', null)).rows[0]?.id ?? '';
    });

    it('streams the whole file and byte ranges', async () => {
      const token = String((await login('reviewer', PASSWORD)).body.token);
      const whole = await send('GET', `/v1/videos/${videoId}/file`, { token });
      expect(whole.status).toBe(200);
      expect(whole.res.headers['content-type']).toBe('video/mp4');
      expect(whole.res.headers['accept-ranges']).toBe('bytes');
      expect(whole.res.rawPayload.equals(bytes)).toBe(true);

      const part = await send('GET', `/v1/videos/${videoId}/file`, {
        token,
        headers: { range: 'bytes=10-19' },
      });
      expect(part.status).toBe(206);
      expect(part.res.headers['content-range']).toBe('bytes 10-19/1000');
      expect(part.res.rawPayload.equals(bytes.subarray(10, 20))).toBe(true);

      const tail = await send('GET', `/v1/videos/${videoId}/file`, {
        token,
        headers: { range: 'bytes=-5' },
      });
      expect(tail.res.rawPayload.equals(bytes.subarray(995))).toBe(true);

      const bad = await send('GET', `/v1/videos/${videoId}/file`, {
        token,
        headers: { range: 'bytes=2000-' },
      });
      expect(bad.status).toBe(416);
      expect(bad.res.headers['content-range']).toBe('bytes */1000');
    });

    it('404s for a video that is not rendered, and needs a key', async () => {
      const token = String((await login('reviewer', PASSWORD)).body.token);
      expect((await send('GET', `/v1/videos/${pendingId}/file`, { token })).status).toBe(404);
      expect((await send('GET', `/v1/videos/${randomUUID()}/file`, { token })).status).toBe(404);
      expect((await send('GET', `/v1/videos/${videoId}/file`)).status).toBe(401);
    });
  });
});
