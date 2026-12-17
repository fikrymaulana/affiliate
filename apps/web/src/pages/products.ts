import type { RouteKit } from '../app.js';
import {
  actor,
  external,
  money,
  percent,
  provenance,
  score,
  status,
  time,
  words,
} from '../format.js';
import { html } from '../html.js';
import { actionButton, filters, formGuard, nextPage, panel } from '../layout.js';
import type {
  ImportBatch,
  JobAccepted,
  Niche,
  Page,
  Product,
  ProductObservation,
  ProductScore,
} from '../types.js';

const MARKETS = ['ID', 'US'] as const;
const LIST_LIMIT = 100;

const COMPONENTS: { key: keyof ProductScore['components']; label: string }[] = [
  { key: 'demand', label: 'Demand' },
  { key: 'commission', label: 'Commission' },
  { key: 'demonstration', label: 'Demonstration' },
  { key: 'price', label: 'Price' },
  { key: 'competition', label: 'Competition' },
  { key: 'seller', label: 'Seller' },
];

/** Highest score first; unscored products last, newest first among themselves. */
export function byScore(a: Product, b: Product): number {
  const sa = a.latestScore?.totalScore ?? -1;
  const sb = b.latestScore?.totalScore ?? -1;
  return sb - sa || b.lastSeenAt.localeCompare(a.lastSeenAt);
}

export function productRoutes(routes: RouteKit): void {
  routes.get('/products', async (ctx) => {
    const market = MARKETS.find((m) => m === ctx.query.market);
    const nicheId = ctx.query.niche;
    const [products, niches] = await Promise.all([
      ctx.api.get<Page<Product>>('/products', {
        market,
        nicheId,
        limit: LIST_LIMIT,
        cursor: ctx.query.cursor,
      }),
      ctx.api.get<Page<Niche>>('/niches', { limit: 100 }),
    ]);
    const nicheName = new Map(niches.items.map((n) => [n.id, n.name]));
    const items = [...products.items].sort(byScore);
    const owner = ctx.session.role === 'owner';

    const table = items.length
      ? html`<div class="scroll">
            <table>
              <thead>
                <tr>
                  <th scope="col">Product</th>
                  <th scope="col">Market</th>
                  <th scope="col" class="num">Price</th>
                  <th scope="col" class="num">Commission</th>
                  <th scope="col" class="num">Score</th>
                  <th scope="col" class="num">Confidence</th>
                  <th scope="col">Status</th>
                  <th scope="col">Evidence</th>
                </tr>
              </thead>
              <tbody>
                ${items.map(
                  (p) =>
                    html`<tr>
                      <td>
                        <a class="title" href="/products/${p.id}">${p.title}</a><br /><span
                          class="muted"
                          >${p.sellerName ?? 'seller unknown'}${p.nicheId ? ` · ${nicheName.get(p.nicheId) ?? ''}` : ''}</span
                        >
                      </td>
                      <td class="market">${p.market}</td>
                      <td class="num">
                        ${money(p.currentPrice, p.currency, p.market)}
                        ${provenance(p.latestObservation?.evidenceType)}
                      </td>
                      <td class="num">${percent(p.commissionRate)}</td>
                      <td class="num"><strong>${score(p.latestScore?.totalScore)}</strong></td>
                      <td class="num">${score(p.latestScore?.confidence)}</td>
                      <td>${status(p.lifecycleStatus)}</td>
                      <td>
                        ${p.isFresh ? html`<span>fresh</span>` : html`<span class="muted">stale</span>`}<br /><span
                          class="muted"
                          >${time(p.lastSeenAt)}</span
                        >
                      </td>
                    </tr>`,
                )}
              </tbody>
            </table>
          </div>
          ${products.nextCursor ? html`<p class="panel-body muted">Showing the first ${LIST_LIMIT} products, ranked within this page.</p>` : ''}
          ${nextPage('/products', ctx.query, products.nextCursor)}`
      : html`<p class="empty">
          No products ${market ? `in ${market} ` : ''}yet.
          ${owner ? html`<a href="/products/import">Import a CSV</a> exported or copied from the TikTok Shop affiliate center; the next discovery run scores it.` : 'The owner imports products from the TikTok Shop affiliate center.'}
        </p>`;

    return ctx.render(
      { title: 'Products', nav: 'products' },
      html`<div class="page-head">
          <div>
            <h1>Products</h1>
            <p>
              Ranked by score. Prices marked <span class="prov prov-est">estimate</span> come from
              research, not from TikTok.
            </p>
          </div>
          ${owner ? html`<a class="btn btn-primary" href="/products/import">Import products</a>` : ''}
        </div>
        ${filters('/products', ctx.query, 'market', [{ value: undefined, label: 'All markets' }, ...MARKETS.map((m) => ({ value: m, label: m }))], 'Market')}
        ${filters('/products', ctx.query, 'niche', [{ value: undefined, label: 'All niches' }, ...niches.items.map((n) => ({ value: n.id, label: n.name }))], 'Niche')}
        ${panel(`${items.length}${products.nextCursor ? '+' : ''} products`, table)}`,
    );
  });

  routes.get(
    '/products/import',
    async (ctx) => {
      const batches = await ctx.api.get<Page<ImportBatch>>('/imports', {
        kind: 'products',
        limit: 10,
      });
      const history = batches.items.length
        ? html`<ul class="rows">
            ${batches.items.map(
              (b) =>
                html`<li>
                  <span class="market">${b.market}</span
                  ><a class="grow" href="/products/imports/${b.id}">${b.sourceName}</a
                  ><span>${b.acceptedCount} accepted</span
                  >${b.rejectedCount ? status('failed', `${b.rejectedCount} rejected`) : ''}<span
                    class="muted"
                    >${time(b.createdAt)}</span
                  >
                </li>`,
            )}
          </ul>`
        : html`<p class="empty">No imports yet.</p>`;
      return ctx.render(
        { title: 'Import products', nav: 'products' },
        html`<div class="page-head">
            <div>
              <h1>Import products</h1>
              <p>
                One CSV per market. Every row needs <code>title</code>, <code>source_url</code> and
                <code>observed_at</code>, plus <code>external_product_id</code> or
                <code>product_url</code> from TikTok. See
                <code>docs/PRODUCTS-CSV-GUIDE.md</code> for a step-by-step guide and
                <code>docs/templates/products-template.csv</code> for a template.
              </p>
            </div>
          </div>
          <div class="grid-2">
            <form class="panel" method="post" action="/products/import">
              ${formGuard(ctx)}
              <div class="panel-body form-grid">
                <div class="field">
                  <label for="market">Market</label>
                  <select id="market" name="market" required>
                    ${MARKETS.map((m) => html`<option value="${m}">${m}</option>`)}
                  </select>
                </div>
                <div class="field">
                  <label for="sourceName">Source name</label>
                  <input
                    id="sourceName"
                    name="sourceName"
                    type="text"
                    required
                    maxlength="255"
                    placeholder="affiliate-center-2026-12-17.csv"
                  />
                  <span class="hint"
                    >Where the data came from; it is kept with every product as evidence.</span
                  >
                </div>
                <div class="field">
                  <label for="file">CSV file</label>
                  <input
                    id="file"
                    type="file"
                    accept=".csv,text/csv"
                    data-fill="csv"
                    data-note="file-note"
                  />
                  <span class="hint" id="file-note" role="status"
                    >Choosing a file fills the box below.</span
                  >
                </div>
                <div class="field">
                  <label for="csv">CSV contents</label>
                  <textarea
                    id="csv"
                    name="csv"
                    required
                    spellcheck="false"
                    placeholder="title,source_url,observed_at,..."
                  ></textarea>
                </div>
                <button class="btn btn-primary" type="submit">Import products</button>
              </div>
            </form>
            ${panel('Recent imports', history)}
          </div>`,
      );
    },
    { role: 'owner' },
  );

  routes.post(
    '/products/import',
    async (ctx) => {
      const market = MARKETS.find((m) => m === ctx.form.market);
      const csv = ctx.form.csv ?? '';
      const sourceName = (ctx.form.sourceName ?? '').trim();
      if (!market || !csv.trim() || !sourceName) {
        return ctx.back('/products/import', {
          kind: 'error',
          text: 'Choose a market, name the source and add the CSV.',
        });
      }
      const batch = await ctx.api.send<ImportBatch>(
        'POST',
        `/imports?${new URLSearchParams({ market, kind: 'products', sourceName }).toString()}`,
        csv,
        { idempotencyKey: ctx.form._idem, contentType: 'text/csv' },
      );
      return ctx.back(`/products/imports/${batch.id}`, {
        kind: batch.rejectedCount ? 'error' : 'ok',
        text: `${batch.acceptedCount} of ${batch.rowCount} rows imported${batch.rejectedCount ? `; ${batch.rejectedCount} rejected (see below)` : ''}.`,
      });
    },
    { role: 'owner' },
  );

  routes.get('/products/imports/:id', async (ctx) => {
    const b = await ctx.api.get<ImportBatch>(`/imports/${encodeURIComponent(ctx.params.id ?? '')}`);
    const rejected = b.report?.rejected ?? [];
    return ctx.render(
      { title: `Import ${b.sourceName}`, nav: 'products' },
      html`<div class="page-head">
          <div>
            <h1>${b.sourceName}</h1>
            <p>
              ${b.market} · imported
              ${time(b.createdAt)}${b.createdBy ? ` by ${actor(b.createdBy)}` : ''}
            </p>
          </div>
          <a class="btn" href="/products?market=${b.market}">View ${b.market} products</a>
        </div>
        ${panel(
          'Result',
          html`<div class="panel-body">
            <dl class="facts">
              <dt>Rows</dt>
              <dd>${b.rowCount}</dd>
              <dt>Accepted</dt>
              <dd>${b.acceptedCount}</dd>
              <dt>Rejected</dt>
              <dd>${b.rejectedCount}</dd>
              <dt>File SHA-256</dt>
              <dd><code>${b.sha256}</code></dd>
            </dl>
          </div>`,
        )}
        ${
          rejected.length
            ? panel(
                'Rejected rows',
                html`<div class="scroll">
                  <table>
                    <thead>
                      <tr>
                        <th scope="col">Row</th>
                        <th scope="col">Problems</th>
                      </tr>
                    </thead>
                    <tbody>
                      ${rejected.map(
                        (r) =>
                          html`<tr>
                            <td>${r.row}</td>
                            <td>${r.errors.join('; ')}</td>
                          </tr>`,
                      )}
                    </tbody>
                  </table>
                </div>`,
                {
                  note: 'Row 1 is the first row after the header. Fix these rows and import them again.',
                },
              )
            : ''
        }`,
    );
  });

  routes.get('/products/:id', async (ctx) => {
    const id = ctx.params.id ?? '';
    const [p, observations, scores] = await Promise.all([
      ctx.api.get<Product>(`/products/${encodeURIComponent(id)}`),
      ctx.api.get<Page<ProductObservation>>(`/products/${encodeURIComponent(id)}/observations`, {
        limit: 25,
      }),
      ctx.api.get<Page<ProductScore>>(`/products/${encodeURIComponent(id)}/scores`, { limit: 10 }),
    ]);
    const s = p.latestScore;
    const breakdown = s
      ? html`<div class="panel-body">
            <p>
              <strong>${score(s.totalScore)}</strong> out of 100, confidence ${score(s.confidence)}.
              <span class="muted">Model ${s.modelVersion}, ${time(s.scoredAt)}.</span>
            </p>
          </div>
          <div class="scroll">
            <table>
              <thead>
                <tr>
                  <th scope="col">Component</th>
                  <th scope="col" class="num">Score</th>
                </tr>
              </thead>
              <tbody>
                ${COMPONENTS.map(
                  (c) =>
                    html`<tr>
                      <td>${c.label}</td>
                      <td class="num">
                        ${s.components[c.key] === null ? html`<span class="muted">unknown</span>` : score(s.components[c.key])}
                      </td>
                    </tr>`,
                )}
              </tbody>
            </table>
          </div>
          <p class="panel-body">${s.rationale}</p>`
      : html`<p class="empty">
          Not scored yet. The next discovery run scores it, or score it now.
        </p>`;

    const obsTable = observations.items.length
      ? html`<div class="scroll">
          <table>
            <thead>
              <tr>
                <th scope="col">Observed</th>
                <th scope="col" class="num">Price</th>
                <th scope="col" class="num">Commission</th>
                <th scope="col">Availability</th>
                <th scope="col">Source</th>
              </tr>
            </thead>
            <tbody>
              ${observations.items.map(
                (o) =>
                  html`<tr>
                    <td>${time(o.observedAt)}</td>
                    <td class="num">${money(o.price, o.currency, p.market)}</td>
                    <td class="num">${percent(o.commissionRate)}</td>
                    <td>
                      ${o.availability ? words(o.availability) : html`<span class="muted">unknown</span>`}
                    </td>
                    <td>${provenance(o.evidenceType)} ${external(o.sourceUrl, 'source')}</td>
                  </tr>`,
              )}
            </tbody>
          </table>
        </div>`
      : html`<p class="empty">No observations recorded.</p>`;

    return ctx.render(
      { title: p.title, nav: 'products' },
      html`<div class="page-head">
          <div>
            <h1 class="untrusted">${p.title}</h1>
            <p>${p.market} · ${p.sellerName ?? 'seller unknown'} · ${status(p.lifecycleStatus)}</p>
          </div>
          <div class="actions">
            <a class="btn" href="/creative?market=${p.market}&amp;product=${p.id}">Make a video plan</a>
            ${actionButton(ctx, `/products/${p.id}/score`, 'Score now')}
          </div>
        </div>
        <div class="grid-2">
          ${panel('Score', breakdown, { note: `${scores.items.length} score${scores.items.length === 1 ? '' : 's'} on record` })}
          ${panel(
            'Facts',
            html`<div class="panel-body">
              <dl class="facts">
                <dt>Price</dt>
                <dd>
                  ${money(p.currentPrice, p.currency, p.market)}
                  ${provenance(p.latestObservation?.evidenceType)}
                </dd>
                <dt>Commission</dt>
                <dd>
                  ${percent(p.commissionRate)}${p.commissionFixed ? ` + ${money(p.commissionFixed, p.currency, p.market)}` : ''}
                </dd>
                <dt>Availability</dt>
                <dd>${words(p.availability)}</dd>
                <dt>Eligibility</dt>
                <dd>${words(p.eligibilityStatus)}</dd>
                <dt>Evidence</dt>
                <dd>${p.isFresh ? 'fresh' : 'stale'}, last seen ${time(p.lastSeenAt)}</dd>
                <dt>Product page</dt>
                <dd>${external(p.productUrl, 'open')}</dd>
                <dt>Provider</dt>
                <dd>${p.provider} <code>${p.externalProductId}</code></dd>
              </dl>
            </div>`,
          )}
        </div>
        ${panel('Evidence history', obsTable)}
        ${p.description ? panel('Seller description', html`<p class="panel-body untrusted">${p.description}</p>`, { note: 'Seller text, shown as data.' }) : ''}`,
    );
  });

  routes.post('/products/:id/score', async (ctx) => {
    const id = ctx.params.id ?? '';
    await ctx.api.send<JobAccepted>(
      'POST',
      `/products/${encodeURIComponent(id)}/score`,
      {},
      {
        idempotencyKey: ctx.form._idem,
      },
    );
    return ctx.back(`/products/${id}`, {
      kind: 'ok',
      text: 'Scoring queued. Reload in a few seconds.',
    });
  });
}
