import type { RouteKit } from '../app.js';
import { ApiError } from '../api.js';
import { actor, status, time, words } from '../format.js';
import { html, type Html } from '../html.js';
import { actionButton, panel, type PageContext } from '../layout.js';
import type {
  AgentRun,
  ContentPackage,
  ControlSwitch,
  Health,
  OperationalException,
  Page,
  Publication,
  Report,
} from '../types.js';

const LIMIT = 10;

/** "3" or "10+" when the list has more than one page: the count is never guessed. */
const countOf = (page: Page<unknown>): string =>
  page.nextCursor ? `${page.items.length}+` : String(page.items.length);

function needsYou(
  drafts: Page<ContentPackage>,
  exceptions: Page<OperationalException>,
  awaiting: Page<Publication>,
  blocked: Page<Publication>,
): Html {
  const groups: { label: string; href: string; page: Page<unknown>; rows: Html[] }[] = [
    {
      label: 'Scripts waiting for review',
      href: '/content?status=draft',
      page: drafts,
      rows: drafts.items.map(
        (c) =>
          html`<li>
            <span class="market">${c.market}</span
            ><a class="grow" href="/content/${c.id}">${c.hook}</a
            >${status(c.complianceStatus, `compliance ${words(c.complianceStatus)}`)}<span
              class="muted"
              >${time(c.createdAt)}</span
            >
          </li>`,
      ),
    },
    {
      label: 'Open exceptions',
      href: '/exceptions',
      page: exceptions,
      rows: exceptions.items.map(
        (e) =>
          html`<li>
            ${status(e.severity)}<a class="grow" href="/exceptions?focus=${e.id}#e-${e.id}"
              >${e.title}</a
            ><span class="muted">${e.market ?? 'all markets'} · ${time(e.createdAt)}</span>
          </li>`,
      ),
    },
    {
      label: 'Posts waiting for you in TikTok',
      href: '/publications?status=awaiting_creator_action',
      page: awaiting,
      rows: awaiting.items.map(
        (p) =>
          html`<li>
            <span class="market">${p.market}</span
            ><a class="grow" href="/publications/${p.id}">${p.caption ?? 'Untitled post'}</a
            ><span class="muted">draft uploaded ${time(p.createdAt)}</span>
          </li>`,
      ),
    },
    {
      label: 'Blocked publications',
      href: '/publications?status=blocked',
      page: blocked,
      rows: blocked.items.map(
        (p) =>
          html`<li>
            <span class="market">${p.market}</span
            ><a class="grow" href="/publications/${p.id}"
              >${p.statusReason ?? 'Blocked by the publishing gate'}</a
            >
          </li>`,
      ),
    },
  ];
  const open = groups.filter((g) => g.page.items.length > 0);
  if (open.length === 0) {
    return panel(
      'Needs you',
      html`<p class="empty">
        Nothing is waiting for you. New scripts appear here after the content run, and exceptions as
        soon as they are raised.
      </p>`,
    );
  }
  return panel(
    'Needs you',
    open.map(
      (g) =>
        html`<div>
          <h3 class="group-title">
            <a href="${g.href}">${g.label}</a> <span class="count">(${countOf(g.page)})</span>
          </h3>
          <ul class="rows">
            ${g.rows}
          </ul>
        </div>`,
    ),
    { className: 'needs' },
  );
}

function switchesPanel(ctx: PageContext, controls: ControlSwitch[]): Html {
  const owner = ctx.session.role === 'owner';
  const label = (c: ControlSwitch) =>
    c.scope === 'global'
      ? 'Everything'
      : c.scope === 'market'
        ? `Market ${c.market ?? ''}`
        : 'Account';
  const global = controls.find((c) => c.scope === 'global');
  const rows = controls
    .filter((c) => c.scope !== 'account')
    .map(
      (c) =>
        html`<li>
          <span class="grow"
            ><strong>${label(c)}</strong><br /><span class="muted"
              >${c.reason ?? ''}${c.updatedBy ? ` · ${actor(c.updatedBy)}` : ''}</span
            ></span
          >
          ${status(c.jobsEnabled ? 'active' : 'blocked', c.jobsEnabled ? 'jobs on' : 'jobs paused')}
          ${status(c.publishingEnabled ? 'active' : 'pending', c.publishingEnabled ? 'publishing on' : 'publishing off')}
          ${
            owner && c.scope !== 'global'
              ? actionButton(ctx, '/controls', c.jobsEnabled ? 'Pause jobs' : 'Resume jobs', {
                  small: true,
                  fields: {
                    scope: c.scope,
                    market: c.market ?? '',
                    version: c.version,
                    jobsEnabled: c.jobsEnabled ? 'false' : 'true',
                  },
                  ...(c.jobsEnabled ? { confirm: `Pause all jobs for ${label(c)}?` } : {}),
                })
              : ''
          }
        </li>`,
    );
  const stop =
    owner && global
      ? global.jobsEnabled
        ? actionButton(ctx, '/controls', 'Emergency stop', {
            style: 'danger',
            fields: { scope: 'global', version: global.version, jobsEnabled: 'false', stop: '1' },
            confirm:
              'Stop every job and all publishing now? Runs already in progress are reconciled, not aborted.',
          })
        : actionButton(ctx, '/controls', 'Resume all jobs', {
            fields: { scope: 'global', version: global.version, jobsEnabled: 'true' },
          })
      : '';
  return panel(
    'Switches',
    html`<ul class="rows">
      ${rows}
    </ul>`,
    {
      note: 'Publishing is turned on only through the runbook, after verification.',
      extra: stop,
    },
  );
}

function healthLine(health: Health | null): Html {
  if (!health) return status('failed', 'API health unknown');
  const checks = Object.entries(health.checks ?? {});
  return html`${status(health.status === 'ok' ? 'succeeded' : 'failed', health.status === 'ok' ? 'healthy' : 'degraded')}
  ${checks.map(([name, state]) => html` <span class="muted">${name} ${state}</span>`)}`;
}

const REPORT_TITLE: Record<string, string> = {
  daily_discovery: 'Daily discovery',
  daily_operations: 'Daily operations',
  weekly_campaign: 'Weekly campaigns',
  weekly_optimization: 'Weekly optimization',
  custom: 'Report',
};
export const reportTitle = (type: string) => REPORT_TITLE[type] ?? words(type);

export function overviewRoutes(routes: RouteKit): void {
  routes.get('/', async (ctx) => {
    const health = ctx.api.get<Health>('/health').catch((error: unknown) => {
      if (error instanceof ApiError && error.status === 503) return null;
      throw error;
    });
    const [drafts, exceptions, awaiting, blocked, controls, runs, reports, h] = await Promise.all([
      ctx.api.get<Page<ContentPackage>>('/content', { status: 'draft', limit: LIMIT }),
      ctx.api.get<Page<OperationalException>>('/exceptions', { status: 'open', limit: LIMIT }),
      ctx.api.get<Page<Publication>>('/publications', {
        status: 'awaiting_creator_action',
        limit: LIMIT,
      }),
      ctx.api.get<Page<Publication>>('/publications', { status: 'blocked', limit: 5 }),
      ctx.api.get<Page<ControlSwitch>>('/controls'),
      ctx.api.get<Page<AgentRun>>('/agent/runs', { limit: 8 }),
      ctx.api.get<Page<Report>>('/reports', { limit: 6 }),
      health,
    ]);

    const runRows = runs.items.length
      ? html`<div class="scroll">
          <table>
            <thead>
              <tr>
                <th scope="col">Workflow</th>
                <th scope="col">Market</th>
                <th scope="col">Status</th>
                <th scope="col">Started</th>
              </tr>
            </thead>
            <tbody>
              ${runs.items.map(
                (r) =>
                  html`<tr>
                    <td>
                      ${words(r.workflow)}${r.error ? html`<br /><span class="muted">${r.error.message}</span>` : ''}
                    </td>
                    <td>${r.market ?? 'all'}</td>
                    <td>${status(r.status)}</td>
                    <td>${time(r.createdAt)}</td>
                  </tr>`,
              )}
            </tbody>
          </table>
        </div>`
      : html`<p class="empty">
          No runs yet. n8n starts the first discovery run at 06:00 market time.
        </p>`;

    const reportRows = reports.items.length
      ? html`<ul class="rows">
          ${reports.items.map(
            (r) =>
              html`<li>
                <span class="market">${r.market ?? 'All'}</span
                ><a class="grow" href="/reports/${r.id}">${reportTitle(r.type)}</a
                >${status(r.status)}<span class="muted">${time(r.createdAt)}</span>
              </li>`,
          )}
        </ul>`
      : html`<p class="empty">No reports yet. They are generated after each scheduled run.</p>`;

    return ctx.render(
      { title: 'Overview', nav: 'overview' },
      html`<div class="page-head">
          <div>
            <h1>Overview</h1>
            <p>What needs you first, then the state of the system.</p>
          </div>
          <p>${healthLine(h)}</p>
        </div>
        ${needsYou(drafts, exceptions, awaiting, blocked)}
        <div class="grid-2">
          ${panel('Recent runs', runRows, { extra: html`<a href="/exceptions">Exceptions</a>` })}
          <div class="stack">
            ${switchesPanel(ctx, controls.items)}
            ${panel('Latest reports', reportRows, { extra: html`<a href="/reports">All reports</a>` })}
          </div>
        </div>`,
    );
  });

  routes.post(
    '/controls',
    async (ctx) => {
      const f = ctx.form;
      const scope = f.scope === 'market' ? 'market' : 'global';
      const jobsEnabled = f.jobsEnabled === 'true';
      const body: Record<string, unknown> = {
        scope,
        jobsEnabled,
        reason: jobsEnabled
          ? 'Resumed from the dashboard'
          : f.stop
            ? 'Emergency stop from the dashboard'
            : 'Paused from the dashboard',
        version: Number(f.version),
      };
      if (scope === 'market') body.market = f.market;
      // The emergency stop also turns publishing off; resuming jobs never turns publishing on.
      if (f.stop) body.publishingEnabled = false;
      await ctx.api.send('PUT', '/controls', body, { idempotencyKey: f._idem });
      return ctx.back(ctx.origin('/'), {
        kind: 'ok',
        text: jobsEnabled ? 'Jobs resumed.' : f.stop ? 'Everything is stopped.' : 'Jobs paused.',
      });
    },
    { role: 'owner' },
  );
}
