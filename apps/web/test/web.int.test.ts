import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { PgDashboardUserStore } from '@autopilot/database';
import {
  createContent,
  recordObservation,
  runCreativeGeneration,
  SYSTEM_ACTOR,
  type DomainContext,
} from '@autopilot/domain';
import { createLogger } from '@autopilot/observability';
import { MockCreativeWriter } from '@autopilot/providers';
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
      ...(init.body !== undefined
        ? {
            payload:
              init.body instanceof Uint8Array ? Buffer.from(init.body) : (init.body as string),
          }
        : {}),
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

  /** Sends a multipart form with one file, as a browser does for an upload form. */
  async upload(
    pageUrl: string,
    action: string,
    fields: Record<string, string>,
    file: { name: string; data: Buffer },
  ) {
    const page = await this.get(pageUrl);
    const form = new RegExp(`<form[^>]*action="${action}"[^>]*>([\\s\\S]*?)</form>`).exec(
      page.body,
    );
    const hidden: Record<string, string> = {};
    for (const m of (form?.[1] ?? '').matchAll(
      /<input\s+type="hidden"\s+name="([^"]+)"\s+value="([^"]*)"\s*\/?>/g,
    ))
      hidden[m[1] ?? ''] = decode(m[2] ?? '');
    const boundary = `----test${randomUUID()}`;
    const parts = Object.entries({ ...hidden, ...fields }).map(
      ([k, v]) => `--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`,
    );
    const body = Buffer.concat([
      Buffer.from(parts.join('')),
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${file.name}"\r\nContent-Type: application/octet-stream\r\n\r\n`,
      ),
      file.data,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    const res = await this.web.inject({
      method: 'POST',
      url: action,
      headers: {
        cookie: this.cookieHeader(),
        'content-type': `multipart/form-data; boundary=${boundary}`,
        'sec-fetch-site': 'same-origin',
      },
      payload: body,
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
  it('Creative Studio: project, concepts, storyboard, prompts with copy buttons, upload and hand-off', async () => {
    const product = await recordObservation(ctx, {
      market: 'ID',
      provider: 'manual',
      externalProductId: `cs-${randomUUID()}`,
      title: 'Earbuds <b>TWS</b>',
      currency: 'IDR',
      price: '189000',
      sourceUrl: 'https://seller.example.test/tws',
      evidenceType: 'owner_export',
    });
    const b = new Browser(web);
    await b.login('rita');
    const list = await b.get(`/creative?market=ID&product=${product.id}`);
    expect(list.statusCode).toBe(200);
    expect(list.body).toContain('aria-current="page"');
    expect(list.body).toContain('Earbuds &#60;b&#62;TWS&#60;/b&#62;');
    const started = await b.submit(`/creative?market=ID&product=${product.id}`, '/creative', {
      productId: product.id,
    });
    expect(started.statusCode).toBe(303);
    const url = String(started.headers.location);
    const id = url.split('/')[2] ?? '';

    // Direction: settings round-trip, including owner-typed facts kept apart from evidence.
    await b.submit(url, `/creative/${id}/settings`, {
      language: 'id-ID',
      durationSeconds: '15',
      style: 'faceless_showcase',
      tone: 'casual',
      targetAudience: 'Commuters',
      objective: '',
      ctaPreference: '',
      instructions: '',
      userFacts: 'Bluetooth 5.3\n\nCase included',
    });
    let page = await b.get(url);
    expect(page.body).toContain('your input');
    expect(page.body).toContain('Faceless product showcase');

    // The writer runs in the worker; the page refreshes itself while it works.
    await b.submit(url, `/creative/${id}/generate`, { step: 'concepts' });
    page = await b.get(url);
    expect(page.body).toContain('<meta http-equiv="refresh" content="5">');
    const { rows } = await h.db.pool.query<{ pending_run_id: string }>(
      'SELECT pending_run_id FROM creative_projects WHERE id = $1',
      [id],
    );
    const writer = new MockCreativeWriter();
    const run = (runId: string, step: 'concepts' | 'storyboard') =>
      runCreativeGeneration(ctx, writer, {
        projectId: id,
        runId,
        monthlyBudgetUsd: 10,
        request: { step },
      });
    await run(rows[0]?.pending_run_id ?? '', 'concepts');
    page = await b.get(url);
    expect(page.body).not.toContain('http-equiv="refresh"');
    expect(page.body).toContain('Use this concept');

    await b.submit(url, `/creative/${id}/concept`, { conceptId: 'c1' });
    await b.submit(url, `/creative/${id}/generate`, { step: 'storyboard' });
    const pending = await h.db.pool.query<{ pending_run_id: string }>(
      'SELECT pending_run_id FROM creative_projects WHERE id = $1',
      [id],
    );
    await run(pending.rows[0]?.pending_run_id ?? '', 'storyboard');

    // Edit one scene; the new version shows and the timeline is recomputed.
    page = await b.get(url);
    const base =
      /action="\/creative\/[^"]+\/scenes\/s1"[\s\S]*?name="base" value="(\d+)"/.exec(
        page.body,
      )?.[1] ?? '';
    const edited = await b.submit(url, `/creative/${id}/scenes/s1`, {
      base,
      durationSeconds: '6',
      visual: 'Hands open the case on a train seat',
    });
    expect(edited.statusCode).toBe(303);
    page = await b.get(url);
    expect(page.body).toContain('Hands open the case on a train seat');
    expect(page.body).toContain('Version 2');

    // Prompts: build for Flow, copy buttons present, edit saved as a new version.
    await b.submit(`${url}?tool=google_flow`, `/creative/${id}/prompts`, { target: 'google_flow' });
    page = await b.get(`${url}?tool=google_flow`);
    expect(page.body).toContain('data-copy="#pm-master"');
    expect(page.body).toContain('data-copy="#all-prompts"');
    expect(page.body).toContain('Scenebuilder');
    const pbase =
      /name="target" value="google_flow" \/><input type="hidden" name="base" value="(\d+)"/.exec(
        page.body,
      )?.[1] ?? '';
    await b.submit(`${url}?tool=google_flow`, `/creative/${id}/prompts/edit`, {
      target: 'google_flow',
      base: pbase,
      master: 'My own master prompt',
    });
    expect((await b.get(`${url}?tool=google_flow`)).body).toContain('My own master prompt');

    // Upload: a real PNG is accepted; a disguised file is refused with a readable message.
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
      'base64',
    );
    const up = await b.upload(
      url,
      `/creative/${id}/assets`,
      { kind: 'product_image', sceneKey: 's1', notes: '' },
      { name: 'front.png', data: png },
    );
    expect(up.statusCode).toBe(303);
    page = await b.get(url);
    expect(page.body).toContain('File uploaded.');
    const assetId = /src="\/media\/creative\/([0-9a-f-]{36})"/.exec(page.body)?.[1] ?? '';
    const img = await b.get(`/media/creative/${assetId}`);
    expect(img.statusCode).toBe(200);
    expect(img.headers['content-type']).toBe('image/png');
    await b.upload(
      url,
      `/creative/${id}/assets`,
      { kind: 'product_image', sceneKey: '', notes: '' },
      { name: 'evil.png', data: Buffer.from('<svg onload=alert(1)>') },
    );
    expect((await b.get(url)).body).toContain('Upload a JPEG, PNG, WebP');

    // Hand-off goes to the normal review page.
    const handed = await b.submit(url, `/creative/${id}/handoff`);
    expect(String(handed.headers.location)).toMatch(/^\/content\/[0-9a-f-]{36}$/);
    const content = await b.get(String(handed.headers.location));
    expect(content.body).toContain('Approve script');

    // History shows every version and can restore an older one.
    page = await b.get(url);
    const revLink =
      /href="(\/creative\/[^"]+\/revisions\/[0-9a-f-]{36})">storyboard version 1/.exec(
        page.body,
      )?.[1] ?? '';
    const restored = await b.submit(revLink, `${revLink}/restore`);
    expect(restored.statusCode).toBe(303);
    expect((await b.get(url)).body).toContain('Version 1 restored as a new version.');
  });
  it('AI keys: owner-only page, keys never shown, add another model with the same key, switch by selecting', async () => {
    const rita = new Browser(web);
    await rita.login('rita');
    expect((await rita.get('/')).body).not.toContain('href="/settings/ai"');
    expect((await rita.get('/settings/ai')).statusCode).toBe(403);

    const b = new Browser(web);
    await b.login('owner');
    let page = await b.get('/settings/ai');
    expect(page.statusCode).toBe(200);
    expect(page.body).toContain('href="/settings/ai"');
    expect(page.body).toContain('<datalist id="models-google">');

    const key = 'sk-ant-web-test-key-LAST';
    const added = await b.submit('/settings/ai', '/settings/ai', {
      provider: 'anthropic',
      label: 'Claude',
      model: 'claude-opus-5-5',
      apiKey: key,
    });
    expect(added.statusCode).toBe(303);
    page = await b.get('/settings/ai');
    expect(page.body).toContain('Key added.');
    expect(page.body).not.toContain(key);
    expect(page.body).toContain('…LAST');

    // A second model on the same key, then switch to it by picking it.
    const id = /name="copyKeyFrom" value="([0-9a-f-]{36})"/.exec(page.body)?.[1] ?? '';
    const form =
      new RegExp(
        `<form[^>]*action="/settings/ai"[^>]*>(?:(?!</form>)[\\s\\S])*value="${id}"(?:(?!</form>)[\\s\\S])*</form>`,
      ).exec(page.body)?.[0] ?? '';
    const hidden: Record<string, string> = {};
    for (const m of form.matchAll(
      /<input\s+type="hidden"\s+name="([^"]+)"\s+value="([^"]*)"\s*\/?>/g,
    ))
      hidden[m[1] ?? ''] = decode(m[2] ?? '');
    await b.post('/settings/ai', { ...hidden, model: 'claude-haiku-5-5', label: 'Claude Haiku' });
    page = await b.get('/settings/ai');
    const haikuId =
      /value="([0-9a-f-]{36})"\s*\/>\s*<span class="grow"><strong>Claude Haiku/.exec(
        page.body,
      )?.[1] ?? '';
    expect(haikuId).not.toBe('');
    expect(page.body).toContain('data-autosubmit');
    const switched = await b.submit('/settings/ai', '/settings/ai/active', {
      credentialId: haikuId,
    });
    expect(switched.statusCode).toBe(303);
    expect((await b.get('/settings/ai')).body).toContain(
      'Now writing with Claude Haiku (claude-haiku-5-5).',
    );

    // Prices are required for a model without a known list price; the message comes back readable.
    await b.submit('/settings/ai', '/settings/ai', {
      provider: 'openai',
      label: 'OpenAI',
      model: 'gpt-6.3-astra',
      apiKey: 'sk-proj-abcdefgh1234',
    });
    expect((await b.get('/settings/ai')).body).toContain(
      'Enter its input and output price per million tokens',
    );

    // An OpenAI-compatible endpoint: base URL and output mode, shown by host in the chooser.
    page = await b.get('/settings/ai');
    expect(page.body).toContain('data-for-provider="openai_compatible"');
    // Post the "Add a key" form directly: other forms on the page share its action.
    const addKey = (fields: Record<string, string>) =>
      b.post('/settings/ai', {
        _csrf: decode(/name="_csrf" value="([^"]+)"/.exec(page.body)?.[1] ?? ''),
        _idem: `web:${randomUUID()}`,
        back: '/settings/ai',
        ...fields,
      });
    await addKey({
      provider: 'openai_compatible',
      label: 'Groq',
      model: 'llama-4-70b',
      apiKey: 'gsk-test-ZZZZ',
      baseUrl: 'https://api.groq.com/openai/v1',
      structuredOutput: 'json_object',
      inputPrice: '0.1',
      outputPrice: '0.3',
    });
    page = await b.get('/settings/ai');
    expect(page.body).toContain('Key added.');
    expect(page.body).toContain('OpenAI-compatible endpoint (api.groq.com)');
    await addKey({
      provider: 'openai_compatible',
      label: 'Local',
      model: 'm',
      apiKey: 'none',
      baseUrl: 'http://localhost:11434/v1',
      structuredOutput: 'json_schema',
      inputPrice: '0',
      outputPrice: '0',
    });
    expect((await b.get('/settings/ai')).body).toContain('points at this server itself');
  });

  it('Creative Studio growth video: start from a niche, write ideas, no hand-off, facts to check', async () => {
    const b = new Browser(web);
    await b.login('owner');
    const list = await b.get('/creative?market=ID');
    expect(list.body).toContain('New growth video');
    const started = await b.submit('/creative?market=ID', '/creative/growth', {
      market: 'ID',
      nicheId: '',
      topic: 'Mitos baterai HP',
    });
    expect(started.statusCode).toBe(303);
    const url = String(started.headers.location);
    const id = url.split('/')[2] ?? '';
    let page = await b.get(url);
    expect(page.body).toContain('Growth project started.');
    expect(page.body).toContain('These videos sell nothing');
    expect(page.body).toContain('Write ideas');
    expect(page.body).not.toContain('id="handoff"');

    await b.submit(url, `/creative/${id}/generate`, { step: 'concepts' });
    const writer = new MockCreativeWriter();
    const pending = async () =>
      (
        await h.db.pool.query<{ pending_run_id: string }>(
          'SELECT pending_run_id FROM creative_projects WHERE id = $1',
          [id],
        )
      ).rows[0]?.pending_run_id ?? '';
    await runCreativeGeneration(ctx, writer, {
      projectId: id,
      runId: await pending(),
      monthlyBudgetUsd: 10,
      request: { step: 'concepts' },
    });
    await b.submit(url, `/creative/${id}/concept`, { conceptId: 'c1' });
    await b.submit(url, `/creative/${id}/generate`, { step: 'storyboard' });
    await runCreativeGeneration(ctx, writer, {
      projectId: id,
      runId: await pending(),
      monthlyBudgetUsd: 10,
      request: { step: 'storyboard' },
    });
    page = await b.get(url);
    expect(page.body).toContain('Check before you film');
    expect(page.body).not.toContain('Create content package');

    await b.submit(url, `/creative/${id}/topic`, { topic: 'Cara cek watt charger' });
    expect((await b.get(url)).body).toContain('Cara cek watt charger');
    expect((await b.get('/creative?market=ID')).body).toContain(
      'Growth video: Cara cek watt charger',
    );
  });
});
