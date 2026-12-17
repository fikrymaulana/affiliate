import { createHash, randomBytes, randomUUID } from 'node:crypto';
import multipart from '@fastify/multipart';
import Fastify, {
  type FastifyBaseLogger,
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
} from 'fastify';
import type { Logger } from '@autopilot/observability';
import { Api, ApiError, type Fetch } from './api.js';
import { CSS, JS } from './assets.js';
import { html } from './html.js';
import type { Session as ApiSession } from './types.js';
import {
  loginPage,
  page,
  type Flash,
  type NavKey,
  type PageContext,
  type Theme,
} from './layout.js';
import { contentRoutes } from './pages/content.js';
import { creativeRoutes, UPLOAD_LIMIT } from './pages/creative.js';
import { aiRoutes } from './pages/ai.js';
import { campaignRoutes } from './pages/campaigns.js';
import { exceptionRoutes } from './pages/exceptions.js';
import { overviewRoutes } from './pages/overview.js';
import { productRoutes } from './pages/products.js';
import { publicationRoutes } from './pages/publications.js';
import { reportRoutes } from './pages/reports.js';
import {
  csrfMatches,
  newCsrfToken,
  parseCookies,
  serializeCookie,
  SessionCodec,
  type Role,
  type Session,
} from './session.js';

declare module 'fastify' {
  interface FastifyContextConfig {
    /** Reachable without a session (login, assets, health). */
    public?: boolean;
    /** Only this role may use the route; the API enforces the same rule again. */
    role?: Role;
  }
  interface FastifyRequest {
    session: Session | null;
    cookies: Record<string, string>;
    /** The file of a multipart form, if one was sent. */
    upload: Upload | null;
  }
}

export interface WebDependencies {
  logger: Logger;
  /** API origin as this server reaches it (e.g. http://api:3000). */
  apiUrl: string;
  /** Without one, a per-process key is used and sessions end when the server restarts. */
  sessionSecret?: string;
  secureCookie: boolean;
  trustProxyHops?: number;
  /** Replaces global fetch (tests route it to an in-process API). */
  fetch?: Fetch;
}

/** Form bodies: one value per field (the dashboard never repeats a field name). */
export type Form = Record<string, string>;

export interface Upload {
  filename: string;
  data: Buffer;
}

/** Everything a page handler needs, bound to the current request. */
export interface Ctx extends PageContext {
  api: Api;
  /** Route parameters, e.g. `id` in `/products/:id`. */
  params: Record<string, string>;
  headers: FastifyRequest['headers'];
  query: Record<string, string | undefined>;
  form: Form;
  /** The file sent with a multipart form. */
  upload: Upload | null;
  /** Sends an HTML page. */
  render(
    options: { title: string; nav: NavKey | null; refreshSeconds?: number },
    body: Parameters<typeof page>[2],
  ): FastifyReply;
  /** Redirects after a POST, with an optional message for the next page. */
  back(to: string, flash?: Flash): FastifyReply;
  /** Sets a cookie on the response (call before `back` or `render`). */
  setCookie(name: string, value: string, maxAgeSeconds: number): void;
  /** The `back` field of the submitted form: where the form was shown. */
  origin(fallback: string): string;
  /** Relays an API response as-is (status, media headers and body), e.g. a video file. */
  relay(res: Response): Promise<FastifyReply>;
}

export type Handler = (ctx: Ctx) => Promise<FastifyReply> | FastifyReply;

const FORM_LIMIT = 6 * 1024 * 1024;
const FLASH_COOKIE = 'aa_flash';
const THEME_COOKIE = 'aa_theme';
const ONE_YEAR = 365 * 24 * 3600;

const hash8 = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 8);

const SECURITY_HEADERS: Record<string, string> = {
  'content-security-policy':
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; media-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'cross-origin-opener-policy': 'same-origin',
  'permissions-policy': 'camera=(), microphone=(), geolocation=()',
};

/** Only same-site relative paths may be redirect targets. */
export function safePath(value: string | undefined, fallback = '/'): string {
  return value && value.startsWith('/') && !value.startsWith('//') && !value.includes('\\')
    ? value
    : fallback;
}

export async function buildWebApp(deps: WebDependencies): Promise<FastifyInstance> {
  const loggerInstance: FastifyBaseLogger = deps.logger;
  const app = Fastify({
    loggerInstance,
    bodyLimit: FORM_LIMIT,
    genReqId: () => randomUUID(),
    trustProxy: (_address: string, hop: number) => hop < (deps.trustProxyHops ?? 0),
  });

  if (!deps.sessionSecret) {
    deps.logger.warn('WEB_SESSION_SECRET is not set; sessions end when the dashboard restarts');
  }
  const codec = new SessionCodec(deps.sessionSecret ?? randomBytes(32).toString('hex'));
  const sessionCookie = deps.secureCookie ? '__Host-aa_session' : 'aa_session';
  const assets = { css: `/assets/app.${hash8(CSS)}.css`, js: `/assets/app.${hash8(JS)}.js` };

  const apiFor = (request: FastifyRequest, token?: string) =>
    new Api(
      {
        baseUrl: deps.apiUrl,
        ...(deps.fetch ? { fetch: deps.fetch } : {}),
        clientIp: request.ip,
        requestId: request.id,
      },
      token,
    );

  const cookie = (name: string, value: string, maxAgeSeconds: number) =>
    serializeCookie(name, value, { secure: deps.secureCookie, maxAgeSeconds });

  const themeOf = (request: FastifyRequest): Theme => {
    const t = request.cookies[THEME_COOKIE];
    return t === 'light' || t === 'dark' ? t : 'system';
  };

  app.decorateRequest('session', null);
  app.decorateRequest('upload', null);
  app.decorateRequest('cookies', null as unknown as Record<string, string>);

  app.addContentTypeParser(
    'application/x-www-form-urlencoded',
    { parseAs: 'string', bodyLimit: FORM_LIMIT },
    (_request, body, done) => {
      const form: Form = {};
      for (const [key, value] of new URLSearchParams(body as string)) form[key] = value;
      done(null, form);
    },
  );

  // File uploads (Creative Studio). Parsed in memory, then flattened into a normal Form plus one
  // file, so the CSRF check below sees the same shape as any other form.
  await app.register(multipart, {
    attachFieldsToBody: true,
    limits: { fileSize: UPLOAD_LIMIT, files: 1, fields: 20, fieldSize: 4096 },
  });
  app.addHook('preValidation', async (request) => {
    if (!request.isMultipart()) return;
    const form: Form = {};
    for (const [key, part] of Object.entries((request.body ?? {}) as Record<string, unknown>)) {
      const p = part as {
        type?: string;
        value?: unknown;
        filename?: string;
        toBuffer?: () => Promise<Buffer>;
      };
      if (p.type === 'field' && typeof p.value === 'string') form[key] = p.value;
      else if (p.type === 'file' && p.toBuffer) {
        const data = await p.toBuffer();
        if (data.length) request.upload = { filename: p.filename ?? 'file', data };
      }
    }
    request.body = form;
  });

  app.addHook('onSend', async (request, reply) => {
    void reply.headers(SECURITY_HEADERS);
    if (!request.url.startsWith('/assets/')) void reply.header('cache-control', 'no-store');
  });

  app.addHook('onRequest', async (request, reply) => {
    request.cookies = parseCookies(request.headers.cookie);
    request.session = codec.open(request.cookies[sessionCookie]);
    const config = request.routeOptions.config;
    if (config.public) return;
    if (!request.session) {
      const next = request.method === 'GET' ? safePath(request.url) : '/';
      return reply.redirect(`/login?next=${encodeURIComponent(next)}`, 303);
    }
    if (config.role && request.session.role !== config.role) {
      return reply
        .status(403)
        .type('text/html; charset=utf-8')
        .send(
          page(
            contextFor(request, null),
            { title: 'Not allowed', nav: null },
            html`<h1>Not allowed</h1>
              <p>
                This needs the ${config.role} role. You are signed in as ${request.session.role}.
              </p>`,
          ),
        );
    }
  });

  // Forms: refuse cross-site posts (browsers send Sec-Fetch-Site), then check the session's
  // CSRF token. SameSite=Strict cookies already keep other sites' requests unauthenticated.
  app.addHook('preHandler', async (request, reply) => {
    if (request.method !== 'POST') return;
    const site = request.headers['sec-fetch-site'];
    if (site && site !== 'same-origin' && site !== 'none') {
      return reply.status(403).type('text/plain').send('Cross-site form posts are refused.');
    }
    if (request.routeOptions.config.public) return;
    const form = (request.body ?? {}) as Form;
    if (!request.session || !csrfMatches(request.session.csrf, form._csrf)) {
      return reply
        .status(403)
        .type('text/plain')
        .send('This form has expired. Go back, reload the page and try again.');
    }
  });

  function contextFor(request: FastifyRequest, flash: Flash | null): PageContext {
    return {
      session: request.session as Session,
      path: safePath(request.url),
      theme: themeOf(request),
      flash,
      assets,
    };
  }

  function readFlash(request: FastifyRequest, reply: FastifyReply): Flash | null {
    const raw = request.cookies[FLASH_COOKIE];
    if (!raw) return null;
    void reply.header('set-cookie', cookie(FLASH_COOKIE, '', 0));
    try {
      const value = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as Flash;
      return (value.kind === 'ok' || value.kind === 'error') && typeof value.text === 'string'
        ? { kind: value.kind, text: value.text.slice(0, 500) }
        : null;
    } catch {
      return null;
    }
  }

  function ctxFor(request: FastifyRequest, reply: FastifyReply): Ctx {
    const flash = request.method === 'GET' ? readFlash(request, reply) : null;
    const base = contextFor(request, flash);
    const query: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries((request.query ?? {}) as Record<string, unknown>)) {
      if (typeof v === 'string' && v.length <= 512) query[k] = v;
    }
    return {
      ...base,
      api: apiFor(request, request.session?.token),
      params: Object.fromEntries(
        Object.entries((request.params ?? {}) as Record<string, unknown>).map(([k, v]) => [
          k,
          String(v),
        ]),
      ),
      query,
      headers: request.headers,
      form: (request.body ?? {}) as Form,
      upload: request.upload,
      render: (options, body) =>
        reply
          .status(200)
          .type('text/html; charset=utf-8')
          .send(page(base, options, body)),
      back: (to, message) => {
        if (message) {
          void reply.header(
            'set-cookie',
            cookie(FLASH_COOKIE, Buffer.from(JSON.stringify(message)).toString('base64url'), 60),
          );
        }
        return reply.redirect(safePath(to), 303);
      },
      setCookie: (name, value, maxAgeSeconds) => {
        void reply.header('set-cookie', cookie(name, value, maxAgeSeconds));
      },
      origin: (fallback) => safePath(((request.body ?? {}) as Form).back, fallback),
      relay: async (res) => {
        if (!res.ok && res.status !== 416) {
          const body = (await res.json().catch(() => ({}))) as Record<string, never>;
          throw new ApiError(res.status, body);
        }
        for (const name of [
          'content-type',
          'content-range',
          'accept-ranges',
          'content-disposition',
        ]) {
          const value = res.headers.get(name);
          if (value) void reply.header(name, value);
        }
        return reply.status(res.status).send(Buffer.from(await res.arrayBuffer()));
      },
    };
  }

  /** Registers a page route; handlers receive a bound `Ctx`. */
  const routes: RouteKit = {
    get(path: string, handler: Handler, options: { role?: Role } = {}) {
      app.get(path, { config: options }, (request, reply) => handler(ctxFor(request, reply)));
    },
    post(path: string, handler: Handler, options: { role?: Role; bodyLimit?: number } = {}) {
      const { bodyLimit, ...config } = options;
      app.post(path, { config, ...(bodyLimit ? { bodyLimit } : {}) }, (request, reply) =>
        handler(ctxFor(request, reply)),
      );
    },
  };

  // ---- errors: API failures become a redirect or a readable page ----------------------------
  app.setErrorHandler((error, request, reply) => {
    if (error instanceof ApiError) {
      if (error.status === 401) {
        void reply.header('set-cookie', cookie(sessionCookie, '', 0));
        return reply.redirect('/login?expired=1', 303);
      }
      const message =
        error.status === 403
          ? 'Your role cannot do that.'
          : error.status === 409
            ? `${error.message} The page has been reloaded with the latest data.`
            : error.status === 429
              ? 'Too many requests. Wait a minute and try again.'
              : error.status >= 500
                ? `The API failed (reference ${error.correlationId ?? request.id}).`
                : error.message;
      if (request.method === 'POST' && request.session) {
        const ctx = ctxFor(request, reply);
        return ctx.back(ctx.origin('/'), { kind: 'error', text: message });
      }
      if (request.session) {
        const status = error.status === 404 ? 404 : error.status >= 500 ? 502 : error.status;
        return reply
          .status(status)
          .type('text/html; charset=utf-8')
          .send(
            page(
              contextFor(request, null),
              { title: error.status === 404 ? 'Not found' : 'Error', nav: null },
              html`<h1>${error.status === 404 ? 'Not found' : 'Something went wrong'}</h1>
                <p>
                  ${error.status === 404 ? 'That item does not exist, or it was removed.' : message}
                </p>
                <p><a href="/">Back to the overview</a></p>`,
            ),
          );
      }
    }
    request.log.error({ err: error }, 'unhandled error');
    return reply
      .status(500)
      .type('text/plain')
      .send(`Something went wrong (reference ${request.id}).`);
  });

  // ---- public: assets, health, login --------------------------------------------------------
  app.get(assets.css, { config: { public: true } }, (_request, reply) =>
    reply
      .type('text/css; charset=utf-8')
      .header('cache-control', 'public, max-age=31536000, immutable')
      .send(CSS),
  );
  app.get(assets.js, { config: { public: true } }, (_request, reply) =>
    reply
      .type('text/javascript; charset=utf-8')
      .header('cache-control', 'public, max-age=31536000, immutable')
      .send(JS),
  );
  app.get('/healthz', { config: { public: true } }, (_request, reply) =>
    reply.send({ status: 'ok' }),
  );

  app.get<{ Querystring: { next?: string; expired?: string; out?: string } }>(
    '/login',
    { config: { public: true } },
    (request, reply) => {
      if (request.session) return reply.redirect(safePath(request.query.next), 303);
      return reply.type('text/html; charset=utf-8').send(
        loginPage({
          theme: themeOf(request),
          assets,
          next: safePath(request.query.next),
          ...(request.query.expired ? { notice: 'Your session ended. Log in again.' } : {}),
          ...(request.query.out ? { notice: 'You are logged out.' } : {}),
        }),
      );
    },
  );

  app.post('/login', { config: { public: true } }, async (request, reply) => {
    const form = (request.body ?? {}) as Form;
    const next = safePath(form.next);
    const username = (form.username ?? '').trim();
    const fail = (status: number, error: string) =>
      reply
        .status(status)
        .type('text/html; charset=utf-8')
        .send(loginPage({ theme: themeOf(request), assets, next, username, error }));
    if (!username || !form.password) return fail(400, 'Enter your username and password.');
    try {
      const result = await apiFor(request).send<ApiSession>('POST', '/sessions', {
        username,
        password: form.password,
      });
      const session: Session = {
        token: result.token,
        username: result.user.username,
        role: result.user.role,
        expiresAt: Date.parse(result.expiresAt),
        csrf: newCsrfToken(),
      };
      void reply.header(
        'set-cookie',
        cookie(sessionCookie, codec.seal(session), (session.expiresAt - Date.now()) / 1000),
      );
      return reply.redirect(next, 303);
    } catch (error) {
      if (error instanceof ApiError && error.status === 401)
        return fail(401, 'That username and password do not match.');
      if (error instanceof ApiError && error.status === 429)
        return fail(
          429,
          'Too many failed attempts. Wait 15 minutes, or ask the owner to check the account.',
        );
      throw error;
    }
  });

  routes.post('/logout', async (ctx) => {
    try {
      await ctx.api.send('DELETE', '/sessions/current', undefined, {
        idempotencyKey: ctx.form._idem,
      });
    } catch (error) {
      // Already expired or revoked: logging out still clears the cookie.
      if (!(error instanceof ApiError) || error.status !== 401) throw error;
    }
    return ctx.back('/login?out=1');
  });

  // Logout must clear the cookie even though `back` sets only the flash.
  app.addHook('onSend', async (request, reply) => {
    if (request.url === '/logout' && request.method === 'POST' && reply.statusCode === 303) {
      void reply.header('set-cookie', cookie(sessionCookie, '', 0));
    }
  });

  routes.post('/theme', (ctx) => {
    const theme =
      ctx.form.theme === 'light' || ctx.form.theme === 'dark' ? ctx.form.theme : 'system';
    ctx.setCookie(THEME_COOKIE, theme, ONE_YEAR);
    return ctx.back(ctx.origin('/'));
  });

  // ---- pages -----------------------------------------------------------------------------------
  overviewRoutes(routes);
  productRoutes(routes);
  contentRoutes(routes);
  creativeRoutes(routes);
  aiRoutes(routes);
  publicationRoutes(routes);
  campaignRoutes(routes);
  exceptionRoutes(routes);
  reportRoutes(routes);

  return app;
}

export interface RouteKit {
  get(path: string, handler: Handler, options?: { role?: Role }): void;
  post(path: string, handler: Handler, options?: { role?: Role; bodyLimit?: number }): void;
}
