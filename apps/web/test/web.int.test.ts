import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { PgDashboardUserStore } from '@autopilot/database';
import {
  createContent,
  recordObservation,
  SYSTEM_ACTOR,
  type DomainContext,
} from '@autopilot/domain';
import { createLogger } from '@autopilot/observability';
import { LocalFsBlobStore } from '@autopilot/storage';
import { createHarness, type Harness } from '../../api/test/harness.js';
import type { Fetch } from '../src/api.js';
import { buildWebApp } from '../src/app.js';

const PASSWORD = 'correct horse battery staple';
const COOKIE = '__Host-aa_session';

/** Routes the dashboard's API calls into the in-process API, like a network hop would. */
function viaInject(api: FastifyInstance): Fetch {
  return async (url, init) => {
    const u = new URL(url);
    const res = await api.inject({
      method: (init.method ?? 'GET') as 'GET',
      url: u.pathname + u.search,
      headers: init.headers as Record<string, string>,
      ...(init.body !== undefined ? { payload: init.body as string } : {}),
    });
    const headers = new Headers();
    for (const [k, v] of Object.entries(res.headers)) {
      if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(', ') : String(v));
    }
    const empty = res.statusCode === 204 || res.statusCode === 304;
    return new Response(empty ? null : res.rawPayload, { status: res.statusCode, headers });
  };
}

/** A browser stand-in: keeps cookies, sends same-origin form posts. */
class Browser {
  readonly cookies = new Map<string, string>();
  private readonly web: FastifyInstance;
  constructor(web: FastifyInstance) {
    this.web = web;
  }

  private cookieHeader(): string {
    return [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
  }

  private keep(setCookie: string | string[] | undefined): void {
    for (const line of [setCookie ?? []].flat()) {
      const [pair, ...attrs] = line.split(';');
      const eq = (pair ?? '').indexOf('=');
      const name = (pair ?? '').slice(0, eq);
      const value = (pair ?? '').slice(eq + 1);
      if (attrs.some((a) => a.trim() === 'Max-Age=0') || value === '') this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
  }

  async get(url: string, headers: Record<string, string> = {}) {
    const res = await this.web.inject({
      method: 'GET',
      url,
      headers: { cookie: this.cookieHeader(), ...headers },
    });
    this.keep(res.headers['set-cookie']);
    return res;
  }

  async post(url: string, form: Record<string, string>, headers: Record<string, string> = {}) {
    const res = await this.web.inject({
      method: 'POST',
      url,
      headers: {
        cookie: this.cookieHeader(),
        'content-type': 'application/x-www-form-urlencoded',
        'sec-fetch-site': 'same-origin',
        ...headers,
      },
      payload: new URLSearchParams(form).toString(),
    });
    this.keep(res.headers['set-cookie']);
    return res;
  }

  /** Posts a form found on a page, with its hidden fields (CSRF token, action key, return path). */
  async submit(pageUrl: string, action: string, fields: Record<string, string> = {}) {
    const page = await this.get(pageUrl);
    const form = new RegExp(
      `<form[^>]*action="${action.replace(/[/]/g, '\\/')}"[^>]*>([\\s\\S]*?)</form>`,
    ).exec(page.body);
    expect(form, `form ${action} on ${pageUrl}`).not.toBeNull();
    const hidden: Record<string, string> = {};
    const inputs = /<input\s+type="hidden"\s+name="([^"]+)"\s+value="([^"]*)"\s*\/?>/g;
    for (const m of (form?.[1] ?? '').matchAll(inputs)) {
      hidden[m[1] ?? ''] = decode(m[2] ?? '');
    }
    return this.post(action, { ...hidden, ...fields });
  }

  async login(username: string, password = PASSWORD) {
    return this.post('/login', { username, password, next: '/' });
  }
}

const decode = (s: string) =>
  s.replace(/&#(\d+);/g, (_, n: string) => String.fromCharCode(Number(n)));

describe('dashboard against the real API (PostgreSQL)', () => {
  let h: Harness;
  let web: FastifyInstance;
  let ctx: DomainContext;

  beforeAll(async () => {
    h = await createHarness();
    ctx = { pool: h.db.pool, actor: SYSTEM_ACTOR };
    const users = new PgDashboardUserStore(h.db.pool);
    await users.create('owner', PASSWORD, 'owner');
    await users.create('rita', PASSWORD, 'reviewer');
    web = await buildWebApp({
      logger: createLogger({ service: 'web-test', level: 'silent' }),
      apiUrl: 'http://api.test',
      sessionSecret: 'test-session-secret-0123456789abcdef0123',
      secureCookie: true,
      fetch: viaInject(h.app),
    });
    await web.ready();
  });

  afterAll(async () => {
    await web.close();
    await h.close();
  });

  it('sends visitors without a session to the login page, keeping where they were going', async () => {
    const res = await new Browser(web).get('/products?market=ID');
    expect(res.statusCode).toBe(303);
    expect(res.headers.location).toBe('/login?next=%2Fproducts%3Fmarket%3DID');
  });

  it('serves the login page with a strict CSP and no caching', async () => {
    const res = await new Browser(web).get('/login');
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-security-policy']).toContain("default-src 'none'");
    expect(res.headers['content-security-policy']).toContain("frame-ancestors 'none'");
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toContain('<html lang="en">');
    expect(res.body).toContain('autocomplete="current-password"');
  });

  it('refuses a wrong password without setting a cookie', async () => {
    const b = new Browser(web);
    const res = await b.login('owner', 'not the password at all');
    expect(res.statusCode).toBe(401);
    expect(res.body).toContain('That username and password do not match.');
    expect(b.cookies.has(COOKIE)).toBe(false);
  });

  it('logs in with an encrypted, HttpOnly, SameSite=Strict, Secure cookie', async () => {
    const b = new Browser(web);
    const res = await b.login('Owner');
    expect(res.statusCode).toBe(303);
    expect(res.headers.location).toBe('/');
    const line = String(res.headers['set-cookie']);
    expect(line).toMatch(/^__Host-aa_session=/);
    expect(line).toContain('HttpOnly');
    expect(line).toContain('SameSite=Strict');
    expect(line).toContain('Secure');
    // The API key is not readable from the cookie.
    expect(Buffer.from(b.cookies.get(COOKIE) ?? '', 'base64url').toString('latin1')).not.toContain(
      'aak_',
    );

    const overview = await b.get('/');
    expect(overview.statusCode).toBe(200);
    expect(overview.body).toContain('Needs you');
    expect(overview.body).toContain('owner (owner)');
  });

  it('rejects a tampered session cookie', async () => {
    const b = new Browser(web);
    await b.login('owner');
    const value = b.cookies.get(COOKIE) ?? '';
    b.cookies.set(COOKIE, `${value.slice(0, -2)}${value.endsWith('A') ? 'B' : 'A'}A`);
    expect((await b.get('/')).statusCode).toBe(303);
  });

  it('refuses form posts without the CSRF token, and cross-site posts', async () => {
    const b = new Browser(web);
    await b.login('owner');
    const noToken = await b.post('/theme', { theme: 'dark' });
    expect(noToken.statusCode).toBe(403);
    const sameOrigin = await b.submit('/', '/theme', { theme: 'dark' });
    expect(sameOrigin.statusCode).toBe(303);
    const page = await b.get('/');
    const token = /name="_csrf" value="([^"]+)"/.exec(page.body)?.[1] ?? '';
    const forged = await b.post(
      '/theme',
      { _csrf: decode(token), theme: 'light' },
      { 'sec-fetch-site': 'cross-site' },
    );
    expect(forged.statusCode).toBe(403);
  });

  it('remembers the theme on the server, so the first paint is right', async () => {
    const b = new Browser(web);
    await b.login('owner');
    await b.submit('/', '/theme', { theme: 'dark' });
    expect((await b.get('/')).body).toContain('<html lang="en" data-theme="dark">');
  });

  it('imports a CSV, escapes hostile seller text and never links a javascript: URL', async () => {
    const b = new Browser(web);
    await b.login('owner');
    const sku = randomUUID().slice(0, 8);
    const csv = [
      'external_product_id,title,product_url,currency,price,commission_rate,source_url,evidence_type,observed_at',
      `${sku},"<script>alert(1)</script> Power bank",javascript:alert(1),IDR,249000,0.12,https://example.test/${sku},third_party_estimate,2026-12-16T16:45:00Z`,
      `${sku}-bad,No source,,IDR,1000,,,,2026-12-16T16:45:00Z`,
    ].join('\n');
    const res = await b.submit('/products/import', '/products/import', {
      market: 'ID',
      sourceName: 'test.csv',
      csv,
    });
    expect(res.statusCode).toBe(303);
    const result = await b.get(String(res.headers.location));
    expect(result.body).toContain('1 of 2 rows imported; 1 rejected');
    expect(result.body).toContain('Rejected rows');

    const list = await b.get('/products?market=ID');
    expect(list.body).not.toContain('<script>alert(1)</script>');
    expect(list.body).toContain('&#60;script&#62;');
    expect(list.body).toContain('class="prov prov-est"');
    const id = /href="\/products\/([0-9a-f-]{36})"/.exec(list.body)?.[1] ?? '';
    const detail = await b.get(`/products/${id}`);
    expect(detail.statusCode).toBe(200);
    expect(detail.body).not.toContain('href="javascript:');
    expect(detail.body).toContain('Rp');
  });

  it('keeps owner-only pages and actions from reviewers', async () => {
    const b = new Browser(web);
    await b.login('rita');
    expect((await b.get('/products/import')).statusCode).toBe(403);
    const overview = await b.get('/');
    expect(overview.body).not.toContain('Emergency stop');
    const token = decode(/name="_csrf" value="([^"]+)"/.exec(overview.body)?.[1] ?? '');
    const stop = await b.post('/controls', {
      _csrf: token,
      scope: 'global',
      jobsEnabled: 'false',
      version: '1',
    });
    expect(stop.statusCode).toBe(403);
  });

  it('lets a reviewer approve a script, then shows it as approved', async () => {
    const sku = randomUUID().slice(0, 8);
    const product = await recordObservation(ctx, {
      market: 'US',
      provider: 'manual',
      externalProductId: sku,
      title: 'Desk lamp',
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
      hook: 'This lamp folds flat',
      script: 'Listed price: $19.99.',
      caption: 'Lamp. This post contains affiliate links.',
      disclosureText: 'This post contains affiliate links.',
      claimEvidence: [
        { claim: 'Listed price: $19.99.', evidenceRefs: [product.latestObservation?.id ?? ''] },
      ],
    });
    const b = new Browser(web);
    await b.login('rita');
    expect((await b.get('/')).body).toContain('This lamp folds flat');
    const res = await b.submit(`/content/${content.id}`, `/content/${content.id}/decision`);
    // The page has two decision forms; the first is "Approve script".
    expect(res.statusCode).toBe(303);
    const after = await b.get(`/content/${content.id}`);
    expect(after.body).toContain('Script approved.');
    const { rows } = await h.db.pool.query<{ status: string }>(
      'SELECT status FROM content_ideas WHERE id = $1',
      [content.id],
    );
    expect(rows[0]?.status).toBe('approved');
  });

  it('relays rendered videos with byte ranges', async () => {
    const sku = randomUUID().slice(0, 8);
    const product = await recordObservation(ctx, {
      market: 'US',
      provider: 'manual',
      externalProductId: sku,
      title: 'Fan',
      currency: 'USD',
      price: '9.99',
      sourceUrl: `https://seller.example.test/${sku}`,
      evidenceType: 'owner_export',
    });
    const content = await createContent(ctx, {
      productId: product.id,
      market: 'US',
      angle: 'review',
      language: 'en-US',
      hook: 'Fan',
      script: 'A fan.',
      claimEvidence: [],
    });
    const bytes = Buffer.from(Array.from({ length: 300 }, (_, i) => i % 256));
    const blob = await new LocalFsBlobStore(h.blobDir).put('videos/us', bytes, 'mp4');
    const { rows } = await h.db.pool.query<{ id: string }>(
      `INSERT INTO videos (content_idea_id, market_id, render_status, storage_key, sha256, size_bytes, mime_type, width, height)
       SELECT id, market_id, 'rendered', $2, $3, $4, 'video/mp4', 1080, 1920 FROM content_ideas WHERE id = $1 RETURNING id`,
      [content.id, blob.key, 'c'.repeat(64), bytes.length],
    );
    const b = new Browser(web);
    await b.login('owner');
    const page = await b.get(`/content/${content.id}`);
    expect(page.body).toContain(`src="/media/videos/${rows[0]?.id}"`);
    expect(page.body).toMatch(/width="1080"\s+height="1920"/);
    const part = await b.get(`/media/videos/${rows[0]?.id}`, { range: 'bytes=0-9' });
    expect(part.statusCode).toBe(206);
    expect(part.headers['content-range']).toBe('bytes 0-9/300');
    expect(part.rawPayload.equals(bytes.subarray(0, 10))).toBe(true);
    expect((await b.get(`/media/videos/${randomUUID()}`)).statusCode).toBe(404);
  });

  it('runs the emergency stop and resumes, with an audit trail naming the user', async () => {
    const b = new Browser(web);
    await b.login('owner');
    const stopped = await b.submit('/', '/controls', {});
    expect(stopped.statusCode).toBe(303);
    const { rows } = await h.db.pool.query<{
      jobs_enabled: boolean;
      publishing_enabled: boolean;
      reason: string;
      updated_by: string;
    }>(
      `SELECT jobs_enabled, publishing_enabled, reason, updated_by FROM control_switches WHERE scope = 'global'`,
    );
    // Who did it is recorded by the API from the session, not written into the reason.
    expect(rows[0]?.updated_by).toMatch(/^session:owner:/);
    expect(rows[0]?.jobs_enabled).toBe(false);
    expect(rows[0]?.publishing_enabled).toBe(false);
    expect(rows[0]?.reason).toBe('Emergency stop from the dashboard');
    expect((await b.get('/')).body).toContain('Resume all jobs');
    await b.submit('/', '/controls', {});
    const after = await h.db.pool.query<{ jobs_enabled: boolean; publishing_enabled: boolean }>(
      `SELECT jobs_enabled, publishing_enabled FROM control_switches WHERE scope = 'global'`,
    );
    expect(after.rows[0]?.jobs_enabled).toBe(true);
    expect(after.rows[0]?.publishing_enabled).toBe(false);
  });

  it('acknowledges and resolves exceptions', async () => {
    const { rows } = await h.db.pool.query<{ id: string }>(
      `INSERT INTO exceptions (severity, category, title) VALUES ('warning', 'test', 'Disk almost full') RETURNING id`,
    );
    const id = rows[0]?.id ?? '';
    const b = new Browser(web);
    await b.login('rita');
    expect((await b.get('/exceptions')).body).toContain('Disk almost full');
    await b.submit('/exceptions', `/exceptions/${id}`);
    const { rows: after } = await h.db.pool.query<{ status: string }>(
      'SELECT status FROM exceptions WHERE id = $1',
      [id],
    );
    expect(after[0]?.status).toBe('acknowledged');
  });

  it('renders every list page and its empty state', async () => {
    const b = new Browser(web);
    await b.login('owner');
    for (const url of [
      '/publications',
      '/campaigns',
      '/reports',
      '/content?status=rejected',
      '/exceptions?status=resolved',
    ]) {
      const res = await b.get(url);
      expect(res.statusCode, url).toBe(200);
      expect(res.body, url).toContain('<main id="main">');
    }
  });

  it('creates a campaign and adds a product', async () => {
    const b = new Browser(web);
    await b.login('owner');
    const created = await b.submit('/campaigns', '/campaigns', {
      market: 'ID',
      name: 'Gadgets, January',
      targetVideosPerDay: '2',
    });
    expect(created.statusCode).toBe(303);
    const url = String(created.headers.location);
    const page = await b.get(url);
    expect(page.body).toContain('Gadgets, January');
    const id = url.split('/')[2] ?? '';
    const productId =
      /id="add-product"[\s\S]*?<option value="([0-9a-f-]{36})"/.exec(page.body)?.[1] ?? '';
    expect(productId).not.toBe('');
    const added = await b.submit(url, `/campaigns/${id}/products`, {
      productId,
      rationale: 'Good commission',
    });
    expect(added.statusCode).toBe(303);
    expect((await b.get(url)).body).toContain('Product selected.');
  });

  it('logs out: the cookie is cleared and the API session is revoked', async () => {
    const b = new Browser(web);
    await b.login('owner');
    const stolen = b.cookies.get(COOKIE) ?? '';
    const res = await b.submit('/', '/logout');
    expect(res.statusCode).toBe(303);
    expect(res.headers.location).toBe('/login?out=1');
    expect(b.cookies.has(COOKIE)).toBe(false);
    // A copy of the old cookie no longer works: the session key behind it was revoked.
    const replay = new Browser(web);
    replay.cookies.set(COOKIE, stolen);
    const again = await replay.get('/');
    expect(again.statusCode).toBe(303);
    expect(again.headers.location).toBe('/login?expired=1');
  });
});
