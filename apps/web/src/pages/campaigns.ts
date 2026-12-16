import type { RouteKit } from '../app.js';
import { actor, score, status, time, words } from '../format.js';
import { html } from '../html.js';
import { actionButton, filters, formGuard, panel } from '../layout.js';
import type { Campaign, CampaignProduct, JobAccepted, Page, Product } from '../types.js';
import { byScore } from './products.js';

/** Status changes the dashboard offers from each status. */
const NEXT: Record<string, { to: string; label: string; confirm?: string }[]> = {
  draft: [
    { to: 'active', label: 'Activate' },
    { to: 'cancelled', label: 'Cancel campaign', confirm: 'Cancel this campaign?' },
  ],
  active: [
    { to: 'paused', label: 'Pause' },
    {
      to: 'completed',
      label: 'Complete',
      confirm: 'Mark this campaign completed? Content production for it stops.',
    },
  ],
  paused: [
    { to: 'active', label: 'Resume' },
    { to: 'completed', label: 'Complete', confirm: 'Mark this campaign completed?' },
  ],
};

export function campaignRoutes(routes: RouteKit): void {
  routes.get('/campaigns', async (ctx) => {
    const st = ['draft', 'active', 'paused', 'completed', 'cancelled'].find(
      (s) => s === ctx.query.status,
    );
    const list = await ctx.api.get<Page<Campaign>>('/campaigns', { status: st, limit: 50 });
    return ctx.render(
      { title: 'Campaigns', nav: 'campaigns' },
      html`<div class="page-head">
          <div>
            <h1>Campaigns</h1>
            <p>
              Content production runs for active campaigns, using the products you select in each.
            </p>
          </div>
        </div>
        ${filters(
          '/campaigns',
          ctx.query,
          'status',
          [
            { value: undefined, label: 'All' },
            { value: 'active', label: 'Active' },
            { value: 'draft', label: 'Draft' },
            { value: 'paused', label: 'Paused' },
            { value: 'completed', label: 'Completed' },
          ],
          'Status',
        )}
        <div class="grid-2">
          ${panel(
            'Campaigns',
            list.items.length
              ? html`<ul class="rows">
                  ${list.items.map(
                    (c) =>
                      html`<li>
                        <span class="market">${c.market}</span
                        ><span class="grow"
                          ><a href="/campaigns/${c.id}">${c.name}</a><br /><span class="muted"
                            >${c.targetVideosPerDay} video${c.targetVideosPerDay === 1 ? '' : 's'} a
                            day${c.startDate ? ` · from ${c.startDate}` : ''}</span
                          ></span
                        >${status(c.status)}
                      </li>`,
                  )}
                </ul>`
              : html`<p class="empty">
                  No campaigns yet. Create one, add products, then activate it.
                </p>`,
          )}
          <form class="panel" method="post" action="/campaigns">
            <header><h2>New campaign</h2></header>
            ${formGuard(ctx)}
            <div class="panel-body form-grid">
              <div class="field">
                <label for="c-market">Market</label
                ><select id="c-market" name="market">
                  <option value="ID">ID</option>
                  <option value="US">US</option>
                </select>
              </div>
              <div class="field">
                <label for="c-name">Name</label
                ><input
                  id="c-name"
                  name="name"
                  type="text"
                  required
                  maxlength="200"
                  placeholder="Gadgets, January"
                />
              </div>
              <div class="field">
                <label for="c-objective">Objective (optional)</label
                ><input id="c-objective" name="objective" type="text" maxlength="500" />
              </div>
              <div class="row-form">
                <div class="field">
                  <label for="c-start">Start (optional)</label
                  ><input id="c-start" name="startDate" type="date" />
                </div>
                <div class="field">
                  <label for="c-end">End (optional)</label
                  ><input id="c-end" name="endDate" type="date" />
                </div>
                <div class="field">
                  <label for="c-per-day">Videos a day</label
                  ><input
                    id="c-per-day"
                    name="targetVideosPerDay"
                    type="number"
                    min="1"
                    max="10"
                    value="1"
                    required
                  />
                </div>
              </div>
              <button class="btn btn-primary" type="submit">Create campaign</button>
            </div>
          </form>
        </div>`,
    );
  });

  routes.post('/campaigns', async (ctx) => {
    const f = ctx.form;
    const body: Record<string, unknown> = {
      market: f.market === 'US' ? 'US' : 'ID',
      name: (f.name ?? '').trim(),
      targetVideosPerDay: Number(f.targetVideosPerDay ?? 1),
    };
    if ((f.objective ?? '').trim()) body.objective = f.objective?.trim();
    if (f.startDate) body.startDate = f.startDate;
    if (f.endDate) body.endDate = f.endDate;
    const c = await ctx.api.send<Campaign>('POST', '/campaigns', body, { idempotencyKey: f._idem });
    return ctx.back(`/campaigns/${c.id}`, {
      kind: 'ok',
      text: 'Campaign created as a draft. Add products, then activate it.',
    });
  });

  routes.get('/campaigns/:id', async (ctx) => {
    const id = encodeURIComponent(ctx.params.id ?? '');
    const [c, members] = await Promise.all([
      ctx.api.get<Campaign>(`/campaigns/${id}`),
      ctx.api.get<Page<CampaignProduct>>(`/campaigns/${id}/products`, { limit: 100 }),
    ]);
    const candidates = await ctx.api.get<Page<Product>>('/products', {
      market: c.market,
      limit: 100,
    });
    const byId = new Map(candidates.items.map((p) => [p.id, p]));
    // Members outside the first page of products are fetched one by one (rare: campaigns are small).
    await Promise.all(
      members.items
        .filter((m) => !byId.has(m.productId))
        .map(async (m) =>
          byId.set(
            m.productId,
            await ctx.api.get<Product>(`/products/${encodeURIComponent(m.productId)}`),
          ),
        ),
    );
    const memberIds = new Set(members.items.map((m) => m.productId));
    const addable = candidates.items
      .filter((p) => !memberIds.has(p.id))
      .sort(byScore)
      .slice(0, 30);

    const memberRows = members.items.length
      ? html`<ul class="rows">
          ${members.items.map((m) => {
            const p = byId.get(m.productId);
            return html`<li>
              <span class="grow"
                ><a href="/products/${m.productId}">${p?.title ?? m.productId}</a><br /><span
                  class="muted"
                  >${m.rationale}${m.selectedBy ? ` · ${actor(m.selectedBy)}` : ''}</span
                ></span
              >
              <span class="num">score ${score(p?.latestScore?.totalScore)}</span>${status(m.status)}
              <span class="actions"
                >${m.status !== 'selected' ? actionButton(ctx, `/campaigns/${c.id}/products`, 'Select', { small: true, fields: { productId: m.productId, status: 'selected', rationale: m.rationale } }) : ''}${m.status !== 'excluded' ? actionButton(ctx, `/campaigns/${c.id}/products`, 'Exclude', { small: true, fields: { productId: m.productId, status: 'excluded', rationale: m.rationale } }) : ''}</span
              >
            </li>`;
          })}
        </ul>`
      : html`<p class="empty">
          No products yet. Ask the planner for proposals, or add one below.
        </p>`;

    const addForm = addable.length
      ? html`<form class="panel-body row-form" method="post" action="/campaigns/${c.id}/products">
          ${formGuard(ctx)}<input type="hidden" name="status" value="selected" />
          <div class="field">
            <label for="add-product">Product</label
            ><select id="add-product" name="productId">
              ${addable.map((p) => html`<option value="${p.id}">${p.title} (score ${score(p.latestScore?.totalScore)})</option>`)}
            </select>
          </div>
          <div class="field">
            <label for="add-why">Why this product</label
            ><input
              id="add-why"
              name="rationale"
              type="text"
              required
              maxlength="500"
              placeholder="High commission, demo-friendly"
            />
          </div>
          <button class="btn" type="submit">Add as selected</button>
        </form>`
      : html`<p class="empty">No other ${c.market} products to add. Import products first.</p>`;

    return ctx.render(
      { title: c.name, nav: 'campaigns' },
      html`<div class="page-head">
          <div>
            <h1>${c.name}</h1>
            <p>
              ${c.market} · ${status(c.status)} · ${c.targetVideosPerDay}
              video${c.targetVideosPerDay === 1 ? '' : 's'} a day · created ${time(c.createdAt)}
            </p>
          </div>
          <div class="actions">
            ${(NEXT[c.status] ?? []).map((n) =>
              actionButton(ctx, `/campaigns/${c.id}/status`, n.label, {
                style: n.to === 'active' ? 'primary' : 'plain',
                fields: { status: n.to, version: c.version },
                ...(n.confirm ? { confirm: n.confirm } : {}),
              }),
            )}
          </div>
        </div>
        ${c.objective ? html`<p>${c.objective}</p>` : ''}
        ${panel('Products', memberRows, {
          note: 'Proposed products wait for your choice; only selected ones get content.',
          extra: actionButton(ctx, `/campaigns/${c.id}/plan`, 'Ask the planner for products', {
            small: true,
          }),
        })}
        ${panel('Add a product', addForm)}`,
    );
  });

  routes.post('/campaigns/:id/status', async (ctx) => {
    const id = ctx.params.id ?? '';
    const to = ['active', 'paused', 'completed', 'cancelled'].find((s) => s === ctx.form.status);
    if (!to) return ctx.back(`/campaigns/${id}`, { kind: 'error', text: 'Unknown status.' });
    await ctx.api.send(
      'PATCH',
      `/campaigns/${encodeURIComponent(id)}`,
      { version: Number(ctx.form.version), status: to },
      {
        idempotencyKey: ctx.form._idem,
      },
    );
    return ctx.back(`/campaigns/${id}`, { kind: 'ok', text: `Campaign ${words(to)}.` });
  });

  routes.post('/campaigns/:id/plan', async (ctx) => {
    const id = ctx.params.id ?? '';
    await ctx.api.send<JobAccepted>(
      'POST',
      `/campaigns/${encodeURIComponent(id)}/plan`,
      {},
      {
        idempotencyKey: ctx.form._idem,
      },
    );
    return ctx.back(`/campaigns/${id}`, {
      kind: 'ok',
      text: 'The planner is proposing products. Reload in a few seconds; proposals wait for your choice.',
    });
  });

  routes.post('/campaigns/:id/products', async (ctx) => {
    const id = ctx.params.id ?? '';
    const f = ctx.form;
    const to = f.status === 'excluded' ? 'excluded' : 'selected';
    await ctx.api.send(
      'POST',
      `/campaigns/${encodeURIComponent(id)}/products`,
      {
        productId: f.productId,
        status: to,
        rationale: (f.rationale ?? '').trim() || 'Chosen in the dashboard',
      },
      { idempotencyKey: f._idem },
    );
    return ctx.back(`/campaigns/${id}`, {
      kind: 'ok',
      text: to === 'selected' ? 'Product selected.' : 'Product excluded.',
    });
  });
}
