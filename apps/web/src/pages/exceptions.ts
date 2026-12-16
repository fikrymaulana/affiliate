import type { RouteKit } from '../app.js';
import { actor, display, status, time, words } from '../format.js';
import { html, type Html } from '../html.js';
import { actionButton, filters, nextPage, panel, type PageContext } from '../layout.js';
import type { OperationalException, Page } from '../types.js';

const STATUSES = [
  { value: 'open', label: 'Open' },
  { value: 'acknowledged', label: 'Acknowledged' },
  { value: 'resolved', label: 'Resolved' },
  { value: undefined, label: 'All' },
];

const RESOURCE_PATH: Record<string, string> = {
  publication: '/publications/',
  content: '/content/',
  content_idea: '/content/',
  product: '/products/',
  report: '/reports/',
};

/** Detail values worth showing; nested objects are summarized, never expanded into markup. */
function details(d: Record<string, unknown>): Html {
  const entries = Object.entries(d)
    .filter(([, v]) => v !== null && v !== undefined && v !== '')
    .slice(0, 8);
  if (!entries.length) return html``;
  return html`<dl class="facts">
    ${entries.map(
      ([k, v]) =>
        html`<dt>${words(k)}</dt>
          <dd>${display(v).slice(0, 300)}</dd>`,
    )}
  </dl>`;
}

function row(ctx: PageContext, e: OperationalException): Html {
  const link = e.resourceType && e.resourceId && RESOURCE_PATH[e.resourceType];
  return html`<li id="e-${e.id}">
    ${status(e.severity)}
    <div class="grow">
      <strong>${e.title}</strong><br /><span class="muted"
        >${words(e.category)} · ${e.market ?? 'all markets'} ·
        ${time(e.createdAt)}${e.resolvedBy ? ` · resolved by ${actor(e.resolvedBy)}` : ''}</span
      >
      ${details(e.details)}
      ${link ? html`<p><a href="${link}${e.resourceId}">Open the ${words(e.resourceType ?? '')}</a></p>` : ''}
    </div>
    <div class="actions">
      ${e.status === 'open' ? actionButton(ctx, `/exceptions/${e.id}`, 'Acknowledge', { small: true, fields: { status: 'acknowledged' } }) : ''}
      ${e.status !== 'resolved' ? actionButton(ctx, `/exceptions/${e.id}`, 'Resolve', { small: true, fields: { status: 'resolved' } }) : status('resolved')}
    </div>
  </li>`;
}

export function exceptionRoutes(routes: RouteKit): void {
  routes.get('/exceptions', async (ctx) => {
    const st = 'status' in ctx.query ? ctx.query.status : 'open';
    const query = { ...ctx.query, status: st };
    const severity = ['info', 'warning', 'critical'].find((s) => s === ctx.query.severity);
    const list = await ctx.api.get<Page<OperationalException>>('/exceptions', {
      status: st,
      severity,
      limit: 50,
      cursor: ctx.query.cursor,
    });
    return ctx.render(
      { title: 'Exceptions', nav: 'exceptions' },
      html`<div class="page-head">
          <div>
            <h1>Exceptions</h1>
            <p>
              Problems the system could not handle alone. Critical ones are also sent to Telegram.
            </p>
          </div>
        </div>
        ${filters('/exceptions', query, 'status', STATUSES, 'Status')}
        ${filters(
          '/exceptions',
          query,
          'severity',
          [
            { value: undefined, label: 'Any severity' },
            { value: 'critical', label: 'Critical' },
            { value: 'warning', label: 'Warning' },
            { value: 'info', label: 'Info' },
          ],
          'Severity',
        )}
        ${panel(
          STATUSES.find((s) => s.value === st)?.label ?? 'Exceptions',
          list.items.length
            ? html`<ul class="rows">
                  ${list.items.map((e) => row(ctx, e))}
                </ul>
                ${nextPage('/exceptions', query, list.nextCursor)}`
            : html`<p class="empty">
                ${st === 'open' ? 'No open exceptions. Everything the system raised has been handled.' : 'None.'}
              </p>`,
        )}`,
    );
  });

  routes.post('/exceptions/:id', async (ctx) => {
    const id = ctx.params.id ?? '';
    const next = ctx.form.status === 'resolved' ? 'resolved' : 'acknowledged';
    await ctx.api.send(
      'PATCH',
      `/exceptions/${encodeURIComponent(id)}`,
      { status: next },
      {
        idempotencyKey: ctx.form._idem,
      },
    );
    return ctx.back(ctx.origin('/exceptions'), { kind: 'ok', text: `Exception ${next}.` });
  });
}
