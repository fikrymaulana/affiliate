import type { RouteKit } from '../app.js';
import { display, status, time } from '../format.js';
import { html, type Html } from '../html.js';
import { filters, nextPage, panel } from '../layout.js';
import type { Page, Report } from '../types.js';
import { reportTitle } from './overview.js';

/** The stored report format (domain `ReportContent`); read defensively, it is JSON. */
interface Section {
  title?: string;
  kind?: 'facts' | 'estimates' | 'assumptions' | 'recommendations';
  note?: string;
  items?: string[];
  table?: {
    columns: { key: string; label: string; untrusted?: boolean }[];
    rows: Record<string, unknown>[];
  };
}

const KIND: Record<string, string> = {
  facts: 'recorded facts',
  estimates: 'estimates',
  assumptions: 'assumptions',
  recommendations: 'recommendations',
};

function section(s: Section): Html {
  const table = s.table
    ? html`<div class="scroll">
        <table>
          <thead>
            <tr>
              ${s.table.columns.map((c) => html`<th scope="col">${c.label}</th>`)}
            </tr>
          </thead>
          <tbody>
            ${
              s.table.rows.length
                ? s.table.rows.map(
                    (row) =>
                      html`<tr>
                        ${s.table?.columns.map((c) => {
                          const text = display(row[c.key]);
                          return c.untrusted
                            ? html`<td class="untrusted">${text}</td>`
                            : html`<td>${text}</td>`;
                        })}
                      </tr>`,
                  )
                : html`<tr>
                    <td colspan="${s.table.columns.length}" class="muted">None</td>
                  </tr>`
            }
          </tbody>
        </table>
      </div>`
    : '';
  return panel(
    s.title ?? 'Section',
    html`${
      s.items?.length
        ? html`<ul class="panel-body">
            ${s.items.map((i) => html`<li>${i}</li>`)}
          </ul>`
        : ''
    }${table}`,
    {
      note: html`${s.kind ? html`<span class="prov ${s.kind === 'facts' ? 'prov-fact' : 'prov-est'}">${KIND[s.kind] ?? s.kind}</span> ` : ''}${s.note ?? ''}`,
    },
  );
}

export function reportRoutes(routes: RouteKit): void {
  routes.get('/reports', async (ctx) => {
    const type = [
      'daily_discovery',
      'daily_operations',
      'weekly_campaign',
      'weekly_optimization',
    ].find((t) => t === ctx.query.type);
    const market =
      ctx.query.market === 'ID' || ctx.query.market === 'US' ? ctx.query.market : undefined;
    const list = await ctx.api.get<Page<Report>>('/reports', {
      type,
      market,
      limit: 30,
      cursor: ctx.query.cursor,
    });
    return ctx.render(
      { title: 'Reports', nav: 'reports' },
      html`<div class="page-head">
          <div>
            <h1>Reports</h1>
            <p>
              Written after the scheduled runs. Facts, estimates and recommendations are kept apart.
            </p>
          </div>
        </div>
        ${filters(
          '/reports',
          ctx.query,
          'type',
          [
            { value: undefined, label: 'All types' },
            { value: 'daily_discovery', label: 'Daily discovery' },
            { value: 'daily_operations', label: 'Daily operations' },
            { value: 'weekly_campaign', label: 'Weekly campaigns' },
            { value: 'weekly_optimization', label: 'Weekly optimization' },
          ],
          'Report type',
        )}
        ${filters(
          '/reports',
          ctx.query,
          'market',
          [
            { value: undefined, label: 'All markets' },
            { value: 'ID', label: 'ID' },
            { value: 'US', label: 'US' },
          ],
          'Market',
        )}
        ${panel(
          'Reports',
          list.items.length
            ? html`<ul class="rows">
                  ${list.items.map(
                    (r) =>
                      html`<li>
                        <span class="market">${r.market ?? 'All'}</span
                        ><span class="grow"
                          ><a href="/reports/${r.id}">${reportTitle(r.type)}</a><br /><span
                            class="muted"
                            >${r.summary ?? ''}</span
                          ></span
                        >${status(r.status)}<span class="muted">${time(r.createdAt)}</span>
                      </li>`,
                  )}
                </ul>
                ${nextPage('/reports', ctx.query, list.nextCursor)}`
            : html`<p class="empty">
                No reports yet. The 06:00 discovery run writes the first daily reports.
              </p>`,
        )}`,
    );
  });

  routes.get('/reports/:id', async (ctx) => {
    const r = await ctx.api.get<Report>(`/reports/${encodeURIComponent(ctx.params.id ?? '')}`);
    const sections = Array.isArray((r.content as { sections?: unknown }).sections)
      ? (r.content as { sections: Section[] }).sections
      : [];
    const window =
      r.windowStart && r.windowEnd
        ? html`Covers ${time(r.windowStart)} to ${time(r.windowEnd)}.`
        : r.periodStart
          ? html`Covers ${r.periodStart} to ${r.periodEnd ?? r.periodStart}.`
          : '';
    return ctx.render(
      { title: reportTitle(r.type), nav: 'reports' },
      html`<div class="page-head">
          <div>
            <h1>${reportTitle(r.type)}${r.market ? ` · ${r.market}` : ''}</h1>
            <p>${window} ${status(r.status)}</p>
          </div>
        </div>
        ${r.summary ? html`<p>${r.summary}</p>` : ''}
        ${sections.length ? sections.map(section) : html`<p class="empty">${r.status === 'ready' ? 'This report has no sections.' : 'This report is not ready yet. Reload in a minute.'}</p>`}
        <p class="muted">Text in quotation marks comes from sellers and is shown as data.</p>`,
    );
  });
}
