import type { RouteKit } from '../app.js';
import { actor, status, time, words } from '../format.js';
import { html, type Html } from '../html.js';
import { actionButton, filters, nextPage, panel, type PageContext } from '../layout.js';
import type {
  ComplianceCheck,
  ContentPackage,
  JobAccepted,
  Page,
  Product,
  Video,
} from '../types.js';

const STATUSES: { value: string | undefined; label: string }[] = [
  { value: 'draft', label: 'Waiting for review' },
  { value: 'approved', label: 'Approved' },
  { value: 'in_production', label: 'In production' },
  { value: 'ready', label: 'Ready' },
  { value: 'rejected', label: 'Rejected' },
  { value: undefined, label: 'All' },
];

const EMPTY: Record<string, string> = {
  draft:
    'No scripts are waiting for review. Content production runs every 4 hours for active campaigns. In production mode it needs a real AI model, which is not configured yet.',
  approved: 'No approved scripts. Approve a script to render its video.',
  in_production: 'Nothing is being rendered right now.',
  ready: 'No finished videos yet.',
  rejected: 'No rejected scripts.',
};

function field(label: string, value: Html | string | undefined | null): Html {
  if (value === undefined || value === null || value === '') return html``;
  return html`<dt>${label}</dt>
    <dd class="script">${value}</dd>`;
}

function scriptPanel(c: ContentPackage): Html {
  const scenes = c.storyboard?.length
    ? html`<div class="panel-body">
        ${c.storyboard.map(
          (s) =>
            html`<div class="scene">
              <span class="n">${s.order}</span>
              <div>
                <strong>${s.visual}</strong>
                <span class="muted">${s.durationSeconds}s</span
                >${s.onScreenText ? html`<br />On screen: ${s.onScreenText}` : ''}${s.voiceover ? html`<br /><span class="muted">Voice: ${s.voiceover}</span>` : ''}
              </div>
            </div>`,
        )}
      </div>`
    : html`<p class="empty">No storyboard.</p>`;
  return html`${panel(
    'Script',
    html`<div class="panel-body">
      <dl class="facts">
        ${field('Hook', c.hook)} ${field('Opening visual', c.openingVisual)}
        ${field('Script', c.script)} ${field('Voice-over', c.voiceoverText)}
        ${field('On screen', c.onScreenText?.join('\n'))} ${field('Caption', c.caption)}
        ${field('Hashtags', c.hashtags?.map((h) => (h.startsWith('#') ? h : `#${h}`)).join(' '))}
        ${field('Call to action', c.cta)} ${field('Disclosure', c.disclosureText)}
        ${c.aiDisclosure ? field('AI label', `${c.aiDisclosure.required ? 'Required' : 'Not required'}: ${c.aiDisclosure.reason}`) : ''}
      </dl>
    </div>`,
    { note: `${words(c.angle)} angle · ${c.language} · ${c.targetDurationSeconds ?? '?'} s` },
  )}
  ${panel('Storyboard', scenes)}
  ${panel(
    'Claims and their evidence',
    c.claimEvidence?.length
      ? html`<ul class="rows">
          ${c.claimEvidence.map(
            (e) =>
              html`<li>
                <span class="grow">${e.claim}</span
                ><span class="muted"
                  >${e.evidenceRefs.length} evidence
                  record${e.evidenceRefs.length === 1 ? '' : 's'}</span
                >
              </li>`,
          )}
        </ul>`
      : html`<p class="empty">This script makes no factual claims.</p>`,
    { note: 'Every claim must point at recorded product evidence.' },
  )}`;
}

function decisionPanel(ctx: PageContext, c: ContentPackage, videos: Video[]): Html {
  const rendered = videos.find((v) => v.renderStatus === 'rendered');
  const rendering = videos.some(
    (v) => v.renderStatus === 'pending' || v.renderStatus === 'rendering',
  );
  let body: Html;
  if (c.status === 'draft') {
    body = html`<div class="panel-body">
      <p>Read the script and its claims. Approving lets it be rendered; nothing is posted.</p>
      <div class="actions">
        ${actionButton(ctx, `/content/${c.id}/decision`, 'Approve script', { style: 'primary', fields: { status: 'approved', version: c.version } })}
        ${actionButton(ctx, `/content/${c.id}/decision`, 'Reject', { style: 'danger', fields: { status: 'rejected', version: c.version }, confirm: 'Reject this script? It will not be rendered.' })}
      </div>
    </div>`;
  } else if (c.status === 'approved' || c.status === 'in_production' || c.status === 'ready') {
    body = html`<div class="panel-body">
      <p>
        ${c.approvedBy ? html`Approved by ${actor(c.approvedBy)} ${time(c.approvedAt)}.` : 'Approved.'}
      </p>
      <div class="actions">
        ${!rendered && !rendering ? actionButton(ctx, `/content/${c.id}/render`, 'Render video', { style: 'primary' }) : ''}
        ${rendering ? html`<span>${status('pending', 'rendering')} <span class="muted">Reload to see the video.</span></span>` : ''}
        ${actionButton(ctx, `/content/${c.id}/compliance`, rendered ? 'Check video compliance' : 'Check script compliance', { fields: rendered ? { videoId: rendered.id } : {} })}
      </div>
    </div>`;
  } else {
    body = html`<p class="empty">This script is ${words(c.status)}. No further action.</p>`;
  }
  return panel('Decision', body, {
    extra: status(
      c.status === 'draft' ? 'draft' : c.status,
      c.status === 'draft' ? 'waiting for review' : words(c.status),
    ),
  });
}

function videosPanel(videos: Video[]): Html {
  if (!videos.length)
    return panel(
      'Video',
      html`<p class="empty">No video yet. Approve the script, then render it.</p>`,
    );
  return panel(
    'Video',
    html`<div class="panel-body">
      ${videos.map((v) =>
        v.renderStatus === 'rendered'
          ? html`<video
                controls
                preload="metadata"
                width="${v.width ?? 1080}"
                height="${v.height ?? 1920}"
                src="/media/videos/${v.id}"
              >
                <a href="/media/videos/${v.id}">Download the video</a>
              </video>
              <p class="muted">
                ${v.width ?? '?'}×${v.height ?? '?'}, ${v.durationSeconds ?? '?'} s,
                ${v.sizeBytes ? `${(v.sizeBytes / 1_048_576).toFixed(1)} MB` : 'size unknown'} ·
                rendered ${time(v.createdAt)}
              </p>`
          : html`<p>${status(v.renderStatus)} <span class="muted">${time(v.createdAt)}</span></p>`,
      )}
    </div>`,
  );
}

function compliancePanel(checks: ComplianceCheck[], current: string): Html {
  if (!checks.length)
    return panel(
      'Compliance',
      html`<p class="empty">
        Not checked yet.
        ${current === 'pending' ? 'Checks run after rendering, or on request.' : ''}
      </p>`,
    );
  const [latest, ...older] = checks;
  if (!latest) return html``;
  return panel(
    'Compliance',
    html`<div class="panel-body">
        <p>
          ${status(latest.result)}
          <span class="muted"
            >policy ${latest.policyVersion}, ${latest.videoId ? 'video' : 'script'} checked
            ${time(latest.checkedAt)}</span
          >
        </p>
      </div>
      <ul class="rows">
        ${latest.findings.map(
          (f) =>
            html`<li>
              ${status(f.result)}<span class="grow"
                ><strong>${words(f.rule)}</strong><br />${f.message}</span
              >
            </li>`,
        )}
      </ul>
      ${older.length ? html`<p class="panel-body muted">${older.length} earlier check${older.length === 1 ? '' : 's'}.</p>` : ''}`,
  );
}

export function contentRoutes(routes: RouteKit): void {
  routes.get('/content', async (ctx) => {
    const statusFilter = 'status' in ctx.query ? ctx.query.status : 'draft';
    const query = { ...ctx.query, status: statusFilter };
    const market =
      ctx.query.market === 'ID' || ctx.query.market === 'US' ? ctx.query.market : undefined;
    const list = await ctx.api.get<Page<ContentPackage>>('/content', {
      status: statusFilter,
      market,
      limit: 50,
      cursor: ctx.query.cursor,
    });
    const table = list.items.length
      ? html`<div class="scroll">
            <table>
              <thead>
                <tr>
                  <th scope="col">Hook</th>
                  <th scope="col">Market</th>
                  <th scope="col">Angle</th>
                  <th scope="col">Compliance</th>
                  <th scope="col">Status</th>
                  <th scope="col">Created</th>
                </tr>
              </thead>
              <tbody>
                ${list.items.map(
                  (c) =>
                    html`<tr>
                      <td><a class="title" href="/content/${c.id}">${c.hook}</a></td>
                      <td class="market">${c.market}</td>
                      <td>${words(c.angle)}</td>
                      <td>${status(c.complianceStatus)}</td>
                      <td>
                        ${status(c.status, c.status === 'draft' ? 'waiting for review' : words(c.status))}
                      </td>
                      <td>${time(c.createdAt)}</td>
                    </tr>`,
                )}
              </tbody>
            </table>
          </div>
          ${nextPage('/content', query, list.nextCursor)}`
      : html`<p class="empty">${EMPTY[statusFilter ?? ''] ?? 'No content yet.'}</p>`;
    return ctx.render(
      { title: 'Content', nav: 'content' },
      html`<div class="page-head">
          <div>
            <h1>Content</h1>
            <p>Scripts are written by the content run, reviewed here, then rendered into videos.</p>
          </div>
        </div>
        ${filters('/content', query, 'status', STATUSES, 'Status')}
        ${filters(
          '/content',
          query,
          'market',
          [
            { value: undefined, label: 'All markets' },
            { value: 'ID', label: 'ID' },
            { value: 'US', label: 'US' },
          ],
          'Market',
        )}
        ${panel(STATUSES.find((s) => s.value === statusFilter)?.label ?? 'Content', table)}`,
    );
  });

  routes.get('/content/:id', async (ctx) => {
    const id = encodeURIComponent(ctx.params.id ?? '');
    const [c, checks, videos] = await Promise.all([
      ctx.api.get<ContentPackage>(`/content/${id}`),
      ctx.api.get<Page<ComplianceCheck>>(`/content/${id}/compliance`, { limit: 10 }),
      ctx.api.get<Page<Video>>('/videos', { contentId: ctx.params.id, limit: 10 }),
    ]);
    const product = await ctx.api.get<Product>(`/products/${encodeURIComponent(c.productId)}`);
    return ctx.render(
      { title: c.hook, nav: 'content' },
      html`<div class="page-head">
          <div>
            <h1>${c.hook}</h1>
            <p>${c.market} · for <a href="/products/${product.id}">${product.title}</a></p>
          </div>
        </div>
        <div class="grid-2">
          <div class="stack">${scriptPanel(c)}</div>
          <div class="stack">
            ${decisionPanel(ctx, c, videos.items)} ${videosPanel(videos.items)}
            ${compliancePanel(checks.items, c.complianceStatus)}
            ${panel(
              'Provenance',
              html`<div class="panel-body">
                <dl class="facts">
                  <dt>Written by</dt>
                  <dd>
                    ${c.generationProvider ?? 'unknown'}${c.modelVersion ? ` (${c.modelVersion})` : ''}
                  </dd>
                  <dt>Prompt</dt>
                  <dd>${c.promptVersion ?? 'unknown'}</dd>
                  <dt>Created</dt>
                  <dd>${time(c.createdAt)}</dd>
                  <dt>Version</dt>
                  <dd>${c.version}</dd>
                </dl>
              </div>`,
            )}
          </div>
        </div>`,
    );
  });

  routes.post('/content/:id/decision', async (ctx) => {
    const id = ctx.params.id ?? '';
    const decision = ctx.form.status === 'approved' ? 'approved' : 'rejected';
    await ctx.api.send(
      'PATCH',
      `/content/${encodeURIComponent(id)}`,
      { version: Number(ctx.form.version), status: decision },
      {
        idempotencyKey: ctx.form._idem,
      },
    );
    return ctx.back(`/content/${id}`, {
      kind: 'ok',
      text:
        decision === 'approved'
          ? 'Script approved. Render the video when ready.'
          : 'Script rejected.',
    });
  });

  routes.post('/content/:id/render', async (ctx) => {
    const id = ctx.params.id ?? '';
    await ctx.api.send<JobAccepted>(
      'POST',
      `/content/${encodeURIComponent(id)}/render`,
      {},
      {
        idempotencyKey: ctx.form._idem,
      },
    );
    return ctx.back(`/content/${id}`, {
      kind: 'ok',
      text: 'Render queued. A video takes under a minute.',
    });
  });

  routes.post('/content/:id/compliance', async (ctx) => {
    const id = ctx.params.id ?? '';
    await ctx.api.send<JobAccepted>(
      'POST',
      `/content/${encodeURIComponent(id)}/compliance`,
      ctx.form.videoId ? { videoId: ctx.form.videoId } : {},
      { idempotencyKey: ctx.form._idem },
    );
    return ctx.back(`/content/${id}`, {
      kind: 'ok',
      text: 'Compliance check queued. Reload in a few seconds.',
    });
  });

  /** The rendered MP4, relayed from the API with byte ranges so every browser can play it. */
  routes.get('/media/videos/:id', async (ctx) => {
    const range = ctx.headers.range;
    const res = await ctx.api.raw(`/videos/${encodeURIComponent(ctx.params.id ?? '')}/file`, {
      headers: range ? { range } : {},
    });
    return ctx.relay(res);
  });
}
