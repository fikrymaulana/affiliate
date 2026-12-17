import { randomUUID } from 'node:crypto';
import { html, type Html, type Part } from './html.js';
import type { Session } from './session.js';

export type Theme = 'system' | 'light' | 'dark';
export type NavKey =
  | 'overview'
  | 'products'
  | 'creative'
  | 'content'
  | 'publications'
  | 'campaigns'
  | 'exceptions'
  | 'reports'
  | 'ai';

export interface Flash {
  kind: 'ok' | 'error';
  text: string;
}

/** What every page needs about the request that is rendering it. */
export interface PageContext {
  session: Session;
  path: string;
  theme: Theme;
  flash: Flash | null;
  /** Asset URLs with a content hash, so they can be cached for good. */
  assets: { css: string; js: string };
}

const NAV: { key: NavKey; href: string; label: string; ownerOnly?: boolean }[] = [
  { key: 'overview', href: '/', label: 'Overview' },
  { key: 'products', href: '/products', label: 'Products' },
  { key: 'creative', href: '/creative', label: 'Creative Studio' },
  { key: 'content', href: '/content', label: 'Content' },
  { key: 'publications', href: '/publications', label: 'Publications' },
  { key: 'campaigns', href: '/campaigns', label: 'Campaigns' },
  { key: 'exceptions', href: '/exceptions', label: 'Exceptions' },
  { key: 'reports', href: '/reports', label: 'Reports' },
  { key: 'ai', href: '/settings/ai', label: 'AI keys', ownerOnly: true },
];

function head(
  title: string,
  theme: Theme,
  assets: PageContext['assets'],
  refreshSeconds?: number,
): Html {
  // The document is opened here and closed by `page`/`loginPage`; keep it one fragment.
  return html`<!doctype html>
<html lang="en"${theme === 'system' ? '' : html` data-theme="${theme}"`}>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
${
  refreshSeconds
    ? html`<meta http-equiv="refresh" content="${refreshSeconds}">
`
    : ''
}<title>${title} · Affiliate Autopilot</title>
<link rel="stylesheet" href="${assets.css}">
<script src="${assets.js}" defer></script>
</head>`;
}

/**
 * Hidden fields every state-changing form carries: the CSRF token, a one-time action key (so a
 * double submit replays instead of acting twice) and the page to return to.
 */
export function formGuard(ctx: Pick<PageContext, 'session' | 'path'>): Html {
  return html`<input type="hidden" name="_csrf" value="${ctx.session.csrf}" /><input
      type="hidden"
      name="_idem"
      value="web:${randomUUID()}"
    /><input type="hidden" name="back" value="${ctx.path}" />`;
}

/** A single-button POST form for a simple action. */
export function actionButton(
  ctx: PageContext,
  action: string,
  label: string,
  options: {
    fields?: Record<string, string | number>;
    style?: 'primary' | 'danger' | 'plain';
    confirm?: string;
    small?: boolean;
  } = {},
): Html {
  const style = options.style ?? 'plain';
  const classes = [
    'btn',
    style === 'primary' ? 'btn-primary' : style === 'danger' ? 'btn-danger' : '',
    options.small ? 'btn-small' : '',
  ]
    .filter(Boolean)
    .join(' ');
  return html`<form
    class="inline"
    method="post"
    action="${action}"
    ${options.confirm ? html` data-confirm="${options.confirm}"` : ''}
  >
    ${formGuard(ctx)}${Object.entries(options.fields ?? {}).map(
      ([name, value]) => html`<input type="hidden" name="${name}" value="${value}" />`,
    )}<button class="${classes}" type="submit">${label}</button>
  </form>`;
}

export function page(
  ctx: PageContext,
  options: { title: string; nav: NavKey | null; refreshSeconds?: number },
  body: Part,
): string {
  const { session } = ctx;
  const expires = new Date(session.expiresAt).toLocaleTimeString('en-GB', {
    timeZone: 'Asia/Jakarta',
    hour: '2-digit',
    minute: '2-digit',
  });
  return html`${head(options.title, ctx.theme, ctx.assets, options.refreshSeconds)}
<body>
<a class="skip" href="#main">Skip to content</a>
<header class="top">
  <div class="bar">
    <a class="brand" href="/">Affiliate Autopilot</a>
    <button class="btn btn-small nav-toggle" id="nav-toggle" type="button" aria-expanded="false" aria-controls="nav">Menu</button>
    <nav class="nav" id="nav" aria-label="Main">
      <ul>${NAV.filter((item) => !item.ownerOnly || session.role === 'owner').map(
        (item) =>
          html`<li>
            <a href="${item.href}" ${item.key === options.nav ? html` aria-current="page"` : ''}
              >${item.label}</a
            >
          </li>`,
      )}</ul>
    </nav>
    <div class="who"><span>${session.username} (${session.role})</span>
      <form class="inline" method="post" action="/logout">${formGuard(ctx)}<button class="btn btn-small" type="submit">Log out</button></form>
    </div>
  </div>
</header>
<main id="main">
${ctx.flash ? html`<p class="flash flash-${ctx.flash.kind}" role="${ctx.flash.kind === 'error' ? 'alert' : 'status'}">${ctx.flash.text}</p>` : ''}
${body}
</main>
<footer>
  <span>Session ends ${expires} WIB.</span>
  <form class="inline" method="post" action="/theme">${formGuard(ctx)}
    <label for="theme-select">Theme</label>
    <select id="theme-select" name="theme">${(['system', 'light', 'dark'] as const).map(
      (t) => html`<option value="${t}" ${t === ctx.theme ? html` selected` : ''}>${t}</option>`,
    )}</select>
    <button class="btn btn-small" type="submit">Apply</button>
  </form>
</footer>
</body>
</html>`.value;
}

/** The login page has no session, so it gets its own minimal shell. */
export function loginPage(options: {
  theme: Theme;
  assets: PageContext['assets'];
  error?: string;
  notice?: string;
  next: string;
  username?: string;
}): string {
  return html`${head('Log in', options.theme, options.assets)}
<body>
<header class="top"><div class="bar"><span class="brand">Affiliate Autopilot</span></div></header>
<main id="main" class="login">
  <h1>Log in</h1>
  ${options.notice ? html`<p class="flash" role="status">${options.notice}</p>` : ''}
  ${options.error ? html`<p class="flash flash-error" role="alert">${options.error}</p>` : ''}
  <form class="panel" method="post" action="/login">
    <div class="panel-body">
      <input type="hidden" name="next" value="${options.next}">
      <div class="field"><label for="username">Username</label>
        <input id="username" name="username" type="text" autocomplete="username" autocapitalize="none" spellcheck="false" required value="${options.username ?? ''}"${options.username ? '' : html` autofocus`}></div>
      <div class="field"><label for="password">Password</label>
        <input id="password" name="password" type="password" autocomplete="current-password" required${options.username ? html` autofocus` : ''}></div>
      <button class="btn btn-primary" type="submit">Log in</button>
    </div>
  </form>
  <p class="muted">Accounts are created on the server with <code>pnpm users create</code>.</p>
</main>
<footer><span>Private dashboard on your tailnet.</span></footer>
</body>
</html>`.value;
}

/** A panel with a header, used by most pages. */
export function panel(
  title: string,
  body: Part,
  options: { note?: Part; extra?: Part; className?: string; id?: string } = {},
): Html {
  return html`<section
    class="panel${options.className ? ` ${options.className}` : ''}"
    ${options.id ? html` id="${options.id}"` : ''}
    aria-labelledby="${slug(title)}"
  >
    <header>
      <h2 id="${slug(title)}">${title}</h2>
      ${options.note ? html`<p>${options.note}</p>` : ''}${options.extra ?? ''}
    </header>
    ${body}
  </section>`;
}

export const slug = (text: string): string =>
  `h-${text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')}`;

/** Filter links that keep the other query parameters. */
export function filters(
  path: string,
  query: Record<string, string | undefined>,
  key: string,
  options: { value: string | undefined; label: string }[],
  label: string,
): Html {
  return html`<nav class="filters" aria-label="${label}">
    ${options.map((o) => {
      const params = new URLSearchParams();
      for (const [k, v] of Object.entries(query))
        if (v && k !== key && k !== 'cursor') params.set(k, v);
      if (o.value) params.set(key, o.value);
      const qs = params.toString();
      const current = (query[key] ?? undefined) === o.value;
      return html`<a
        href="${path}${qs ? `?${qs}` : ''}"
        ${current ? html` aria-current="true"` : ''}
        >${o.label}</a
      >`;
    })}
  </nav>`;
}

/** A "next page" link for keyset pages. */
export function nextPage(
  path: string,
  query: Record<string, string | undefined>,
  cursor: string | null,
): Html {
  if (!cursor) return html``;
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) if (v && k !== 'cursor') params.set(k, v);
  params.set('cursor', cursor);
  return html`<p class="panel-body">
    <a class="btn btn-small" href="${path}?${params.toString()}">Next page</a>
  </p>`;
}
