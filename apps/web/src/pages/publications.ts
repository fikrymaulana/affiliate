import type { RouteKit } from '../app.js';
import { display, status, time, words } from '../format.js';
import { html, type Html } from '../html.js';
import { actionButton, filters, formGuard, nextPage, panel, type PageContext } from '../layout.js';
import type { Page, Publication, Video } from '../types.js';

const STATUSES: { value: string | undefined; label: string }[] = [
  { value: undefined, label: 'All' },
  { value: 'awaiting_creator_action', label: 'Waiting for you' },
  { value: 'queued', label: 'Queued' },
  { value: 'blocked', label: 'Blocked' },
  { value: 'published', label: 'Published' },
  { value: 'failed', label: 'Failed' },
];

const CANCELLABLE = new Set([
  'queued',
  'validating',
  'ready',
  'blocked',
  'awaiting_creator_action',
]);

/** The gate's reasons, whatever shape the stored result has. */
function gateReasons(gate: Record<string, unknown>): string[] {
  const reasons = gate.reasons ?? gate.denied ?? gate.failures;
  if (Array.isArray(reasons)) {
    return reasons.map((r) => {
      if (r && typeof r === 'object') {
        const o = r as { message?: unknown; gate?: unknown };
        return display(o.message ?? o.gate ?? r);
      }
      return display(r);
    });
  }
  return [];
}

function creatorForm(ctx: PageContext, p: Publication): Html {
  return html`<form
    class="panel-body form-grid"
    method="post"
    action="/publications/${p.id}/creator-action"
  >
    ${formGuard(ctx)}<input type="hidden" name="version" value="${p.version}" />
    <p>
      The draft is in your TikTok inbox. Add the product link in the TikTok app, post it, then
      record what you did.
    </p>
    <fieldset class="field">
      <legend>Did you post it?</legend>
      <label><input type="radio" name="posted" value="true" checked /> Yes, it is posted</label>
      <label><input type="radio" name="posted" value="false" /> No, I discarded it</label>
    </fieldset>
    <div class="field">
      <label for="productLinkStatus">Product link</label>
      <select id="productLinkStatus" name="productLinkStatus">
        <option value="attached_by_creator">I attached the product link</option>
        <option value="not_attached">No product link</option>
      </select>
    </div>
    <div class="field">
      <label for="providerPostId">TikTok post ID (optional)</label>
      <input
        id="providerPostId"
        name="providerPostId"
        type="text"
        maxlength="255"
        placeholder="The number at the end of the post URL"
      />
    </div>
    <div class="field">
      <label for="note">Note (optional)</label
      ><input id="note" name="note" type="text" maxlength="500" />
    </div>
    <button class="btn btn-primary" type="submit">Record it</button>
  </form>`;
}

export function publicationRoutes(routes: RouteKit): void {
  routes.get('/publications', async (ctx) => {
    const st = STATUSES.find((s) => s.value === ctx.query.status)?.value;
    const list = await ctx.api.get<Page<Publication>>('/publications', {
      status: st,
      limit: 50,
      cursor: ctx.query.cursor,
    });
    const table = list.items.length
      ? html`<div class="scroll">
            <table>
              <thead>
                <tr>
                  <th scope="col">Caption</th>
                  <th scope="col">Market</th>
                  <th scope="col">Status</th>
                  <th scope="col">Product link</th>
                  <th scope="col">Scheduled</th>
                </tr>
              </thead>
              <tbody>
                ${list.items.map(
                  (p) =>
                    html`<tr>
                      <td>
                        <a class="title" href="/publications/${p.id}"
                          >${p.caption ?? 'Untitled post'}</a
                        >
                      </td>
                      <td class="market">${p.market}</td>
                      <td>${status(p.status)}</td>
                      <td>${words(p.productLinkStatus)}</td>
                      <td>${time(p.scheduledAt)}</td>
                    </tr>`,
                )}
              </tbody>
            </table>
          </div>
          ${nextPage('/publications', ctx.query, list.nextCursor)}`
      : html`<p class="empty">
          No publications${st ? ' with this status' : ''}. Publishing is off until each market is
          verified (see the runbook), so nothing is scheduled yet.
        </p>`;
    return ctx.render(
      { title: 'Publications', nav: 'publications' },
      html`<div class="page-head">
          <div>
            <h1>Publications</h1>
            <p>Rendered videos scheduled for TikTok, and what happened to each.</p>
          </div>
        </div>
        ${filters('/publications', ctx.query, 'status', STATUSES, 'Status')}
        ${panel(STATUSES.find((s) => s.value === st)?.label ?? 'All', table)}`,
    );
  });

  routes.get('/publications/:id', async (ctx) => {
    const p = await ctx.api.get<Publication>(
      `/publications/${encodeURIComponent(ctx.params.id ?? '')}`,
    );
    const video = await ctx.api.get<Video>(`/videos/${encodeURIComponent(p.videoId)}`);
    const reasons = gateReasons(p.gateResult);
    const owner = ctx.session.role === 'owner';
    return ctx.render(
      { title: 'Publication', nav: 'publications' },
      html`<div class="page-head">
          <div>
            <h1>${p.caption ?? 'Untitled post'}</h1>
            <p>${p.market} · ${status(p.status)}</p>
          </div>
          <div class="actions">
            ${CANCELLABLE.has(p.status) ? actionButton(ctx, `/publications/${p.id}/cancel`, 'Cancel', { style: 'danger', confirm: 'Cancel this publication? It will not be posted.' }) : ''}
          </div>
        </div>
        <div class="grid-2">
          <div class="stack">
            ${p.status === 'awaiting_creator_action' ? panel('Waiting for you', owner ? creatorForm(ctx, p) : html`<p class="empty">The owner records this after posting in the TikTok app.</p>`, { className: 'needs' }) : ''}
            ${
              reasons.length || p.statusReason
                ? panel(
                    'Why it stopped',
                    html`<div class="panel-body">
                      ${p.statusReason ? html`<p>${p.statusReason}</p>` : ''}${
                        reasons.length
                          ? html`<ul>
                              ${reasons.map((r) => html`<li>${r}</li>`)}
                            </ul>`
                          : ''
                      }
                    </div>`,
                  )
                : ''
            }
            ${panel(
              'Video',
              html`<div class="panel-body">
                ${video.renderStatus === 'rendered' ? html`<video controls preload="metadata" width="${video.width ?? 1080}" height="${video.height ?? 1920}" src="/media/videos/${video.id}"><a href="/media/videos/${video.id}">Download the video</a></video>` : status(video.renderStatus)}
                <p><a href="/content/${video.contentId}">Open the script</a></p>
              </div>`,
            )}
          </div>
          ${panel(
            'Details',
            html`<div class="panel-body">
              <dl class="facts">
                <dt>Mode</dt>
                <dd>${p.publishMode ?? 'not set'}</dd>
                <dt>Provider</dt>
                <dd>${p.provider}</dd>
                <dt>Product link</dt>
                <dd>${words(p.productLinkStatus)}</dd>
                <dt>Scheduled</dt>
                <dd>${time(p.scheduledAt)}</dd>
                <dt>Published</dt>
                <dd>${time(p.publishedAt)}</dd>
                <dt>Creator confirmed</dt>
                <dd>${time(p.creatorActionConfirmedAt)}</dd>
                <dt>Last reconciled</dt>
                <dd>${time(p.lastReconciledAt)}</dd>
                <dt>TikTok post</dt>
                <dd>${p.providerPostId ?? html`<span class="muted">none</span>`}</dd>
              </dl>
            </div>`,
          )}
        </div>`,
    );
  });

  routes.post(
    '/publications/:id/creator-action',
    async (ctx) => {
      const id = ctx.params.id ?? '';
      const f = ctx.form;
      const body: Record<string, unknown> = {
        version: Number(f.version),
        posted: f.posted === 'true',
        productLinkStatus:
          f.productLinkStatus === 'not_attached' ? 'not_attached' : 'attached_by_creator',
      };
      const postId = (f.providerPostId ?? '').trim();
      if (postId) body.providerPostId = postId;
      if ((f.note ?? '').trim()) body.note = f.note?.trim();
      await ctx.api.send('POST', `/publications/${encodeURIComponent(id)}/creator-action`, body, {
        idempotencyKey: f._idem,
      });
      return ctx.back(`/publications/${id}`, { kind: 'ok', text: 'Recorded.' });
    },
    { role: 'owner' },
  );

  routes.post('/publications/:id/cancel', async (ctx) => {
    const id = ctx.params.id ?? '';
    await ctx.api.send('POST', `/publications/${encodeURIComponent(id)}/cancel`, undefined, {
      idempotencyKey: ctx.form._idem,
    });
    return ctx.back(`/publications/${id}`, { kind: 'ok', text: 'Publication cancelled.' });
  });
}
