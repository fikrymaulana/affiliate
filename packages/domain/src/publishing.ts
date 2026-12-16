import type { z } from 'zod';
import type {
  AnalyticsSnapshot,
  AnalyticsSnapshotInput,
  MarketCode,
  OperatingCostInput,
  Publication,
  PublicationInput,
} from '@autopilot/contracts';
import {
  keyset,
  sortKey,
  SqlFilter,
  toPage,
  withTransaction,
  type KeysetRow,
  type Page,
  type PageRequest,
  type Queryable,
} from '@autopilot/database';
import { recordAudit } from './audit.js';
import {
  assertCurrency,
  compact,
  conflict,
  findMarket,
  int,
  invalid,
  iso,
  isoRequired,
  missingReference,
  nonEmpty,
  notFound,
  num,
  type DomainContext,
} from './shared.js';

// ---- publications --------------------------------------------------------------------------

type PublicationStatus = Publication['status'];

/** States before anything was submitted to a provider; only these can be cancelled. */
export const CANCELLABLE_STATUSES: readonly PublicationStatus[] = [
  'queued',
  'validating',
  'ready',
  'blocked',
];

interface PublicationRow extends KeysetRow {
  video_id: string;
  account_id: string;
  market: MarketCode;
  market_id: string;
  affiliate_link_id: string | null;
  provider: string;
  publish_mode: 'draft' | 'direct' | null;
  status: PublicationStatus;
  status_reason: string | null;
  gate_result: Record<string, unknown>;
  product_link_status: Publication['productLinkStatus'];
  caption: string | null;
  scheduled_at: Date | null;
  published_at: Date | null;
  provider_publish_id: string | null;
  provider_post_id: string | null;
  creator_action_confirmed_at: Date | null;
  last_reconciled_at: Date | null;
  idempotency_key: string;
  version: number;
  created_at: Date;
}

const toPublication = (r: PublicationRow): Publication => ({
  id: r.id,
  videoId: r.video_id,
  accountId: r.account_id,
  market: r.market,
  affiliateLinkId: r.affiliate_link_id,
  provider: r.provider,
  publishMode: r.publish_mode,
  status: r.status,
  statusReason: r.status_reason,
  gateResult: r.gate_result,
  productLinkStatus: r.product_link_status,
  caption: r.caption,
  scheduledAt: iso(r.scheduled_at),
  publishedAt: iso(r.published_at),
  providerPublishId: r.provider_publish_id,
  providerPostId: r.provider_post_id,
  creatorActionConfirmedAt: iso(r.creator_action_confirmed_at),
  lastReconciledAt: iso(r.last_reconciled_at),
  idempotencyKey: r.idempotency_key,
  version: r.version,
  createdAt: isoRequired(r.created_at),
});

const PUBLICATION_KEYSET = {
  sort: 'pub.created_at',
  sortType: 'timestamptz',
  id: 'pub.id',
} as const;
const PUBLICATION_SELECT = `SELECT pub.*, m.code AS market, ${sortKey(PUBLICATION_KEYSET)}
                              FROM publications pub JOIN markets m ON m.id = pub.market_id`;

export async function listPublications(
  db: Queryable,
  query: {
    market?: MarketCode | undefined;
    accountId?: string | undefined;
    status?: PublicationStatus | undefined;
    dueBefore?: string | undefined;
  },
  page: PageRequest,
): Promise<Page<Publication>> {
  const filter = new SqlFilter()
    .whereIf(query.market, 'm.code = ?')
    .whereIf(query.accountId, 'pub.account_id = ?')
    .whereIf(query.status, 'pub.status = ?')
    .whereIf(query.dueBefore, 'pub.scheduled_at <= ?::timestamptz');
  const tail = keyset(filter, page, PUBLICATION_KEYSET);
  const { rows } = await db.query<PublicationRow>(
    `${PUBLICATION_SELECT} ${filter.toSql()} ${tail}`,
    filter.params,
  );
  return toPage(rows, page, toPublication);
}

async function getPublicationRow(db: Queryable, id: string, lock = false): Promise<PublicationRow> {
  const { rows } = await db.query<PublicationRow>(
    `${PUBLICATION_SELECT} WHERE pub.id = $1 ${lock ? 'FOR UPDATE OF pub' : ''}`,
    [id],
  );
  if (!rows[0]) throw notFound('Publication');
  return rows[0];
}

export async function getPublication(db: Queryable, id: string): Promise<Publication> {
  return toPublication(await getPublicationRow(db, id));
}

/**
 * Schedules a publication. Nothing is sent to a provider here: execution, with every publishing
 * gate, happens in Phase 6. The request's Idempotency-Key becomes the publication's key.
 */
export async function schedulePublication(
  ctx: DomainContext,
  input: z.infer<typeof PublicationInput>,
  idempotencyKey: string,
): Promise<Publication> {
  return withTransaction(ctx.pool, async (tx) => {
    const { rows: accounts } = await tx.query<{ market_id: string; platform: string }>(
      'SELECT market_id, platform FROM accounts WHERE id = $1',
      [input.accountId],
    );
    const account = accounts[0];
    if (!account) throw missingReference('Account');
    const { rows: videos } = await tx.query<{ market_id: string; render_status: string }>(
      'SELECT market_id, render_status FROM videos WHERE id = $1',
      [input.videoId],
    );
    const video = videos[0];
    if (!video) throw missingReference('Video');
    if (video.market_id !== account.market_id) {
      throw invalid('MARKET_MISMATCH', 'The video and the account belong to different markets.');
    }
    if (video.render_status !== 'rendered') {
      throw conflict('VIDEO_NOT_RENDERED', 'Only a rendered video can be scheduled.');
    }
    if (input.affiliateLinkId) {
      const { rows: links } = await tx.query<{ account_id: string; status: string }>(
        'SELECT account_id, status FROM affiliate_links WHERE id = $1',
        [input.affiliateLinkId],
      );
      if (!links[0]) throw missingReference('Affiliate link');
      if (links[0].account_id !== input.accountId) {
        throw invalid(
          'LINK_ACCOUNT_MISMATCH',
          'The affiliate link belongs to a different account.',
        );
      }
      if (links[0].status !== 'active')
        throw conflict('LINK_NOT_ACTIVE', 'The affiliate link is not active.');
    }
    const { rows } = await tx.query<{ id: string }>(
      `INSERT INTO publications (video_id, account_id, market_id, affiliate_link_id, provider, caption, scheduled_at, idempotency_key)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
      [
        input.videoId,
        input.accountId,
        account.market_id,
        input.affiliateLinkId ?? null,
        account.platform,
        input.caption ?? null,
        input.scheduledAt,
        idempotencyKey,
      ],
    );
    const id = (rows[0] as { id: string }).id;
    await recordAudit(tx, ctx, {
      action: 'publication.scheduled',
      resourceType: 'publication',
      resourceId: id,
      marketId: account.market_id,
      details: {
        videoId: input.videoId,
        accountId: input.accountId,
        scheduledAt: input.scheduledAt,
      },
    });
    return getPublication(tx, id);
  });
}

export async function cancelPublication(ctx: DomainContext, id: string): Promise<Publication> {
  return withTransaction(ctx.pool, async (tx) => {
    const current = await getPublicationRow(tx, id, true);
    if (current.status === 'cancelled') return toPublication(current);
    if (!CANCELLABLE_STATUSES.includes(current.status)) {
      throw conflict(
        'PUBLICATION_SUBMITTED',
        `A ${current.status} publication was already submitted to the provider and cannot be cancelled.`,
      );
    }
    await tx.query(
      `UPDATE publications SET status = 'cancelled', status_reason = 'cancelled by ' || $2 WHERE id = $1`,
      [id, ctx.actor.name],
    );
    await recordAudit(tx, ctx, {
      action: 'publication.cancelled',
      resourceType: 'publication',
      resourceId: id,
      marketId: current.market_id,
      details: { fromStatus: current.status },
    });
    return getPublication(tx, id);
  });
}

// ---- analytics snapshots -------------------------------------------------------------------

interface SnapshotRow extends KeysetRow {
  publication_id: string;
  market: MarketCode;
  provider: string;
  metric_window: string;
  attribution_window: string | null;
  views: string | null;
  likes: string | null;
  comments: string | null;
  shares: string | null;
  watch_time_seconds: string | null;
  completion_rate: string | null;
  product_clicks: string | null;
  attributed_orders: string | null;
  attributed_revenue: string | null;
  estimated_commission: string | null;
  settled_commission: string | null;
  currency: string | null;
  raw_metric_names: Record<string, unknown>;
  raw_evidence: Record<string, unknown>;
  source_ref: string | null;
  import_batch_id: string | null;
  provider_updated_at: Date | null;
  observed_at: Date;
}

// Metrics a provider did not report stay absent rather than becoming 0 or null.
const toSnapshot = (r: SnapshotRow): AnalyticsSnapshot => ({
  id: r.id,
  market: r.market,
  publicationId: r.publication_id,
  provider: r.provider,
  observedAt: isoRequired(r.observed_at),
  metricWindow: r.metric_window,
  importBatchId: r.import_batch_id,
  ...compact({
    providerUpdatedAt: iso(r.provider_updated_at),
    attributionWindow: r.attribution_window,
    views: int(r.views),
    likes: int(r.likes),
    comments: int(r.comments),
    shares: int(r.shares),
    watchTimeSeconds: num(r.watch_time_seconds),
    completionRate: num(r.completion_rate),
    productClicks: int(r.product_clicks),
    attributedOrders: int(r.attributed_orders),
    currency: r.currency,
    attributedRevenue: r.attributed_revenue,
    estimatedCommission: r.estimated_commission,
    settledCommission: r.settled_commission,
    rawMetricNames: nonEmpty(r.raw_metric_names),
    rawMetrics: nonEmpty(r.raw_evidence),
    sourceRef: r.source_ref,
  }),
});

const SNAPSHOT_KEYSET = { sort: 's.observed_at', sortType: 'timestamptz', id: 's.id' } as const;
const SNAPSHOT_SELECT = `SELECT s.*, m.code AS market, ${sortKey(SNAPSHOT_KEYSET)}
                           FROM analytics_snapshots s JOIN markets m ON m.id = s.market_id`;

export async function listSnapshots(
  db: Queryable,
  query: { market?: MarketCode | undefined; publicationId?: string | undefined },
  page: PageRequest,
): Promise<Page<AnalyticsSnapshot>> {
  const filter = new SqlFilter()
    .whereIf(query.market, 'm.code = ?')
    .whereIf(query.publicationId, 's.publication_id = ?');
  const tail = keyset(filter, page, SNAPSHOT_KEYSET);
  const { rows } = await db.query<SnapshotRow>(
    `${SNAPSHOT_SELECT} ${filter.toSql()} ${tail}`,
    filter.params,
  );
  return toPage(rows, page, toSnapshot);
}

const MONEY_FIELDS = ['attributedRevenue', 'estimatedCommission', 'settledCommission'] as const;

/** Stores an immutable snapshot. Money requires a currency, which must be the market's. */
export async function ingestSnapshot(
  ctx: DomainContext,
  input: AnalyticsSnapshotInput,
  options: { importBatchId?: string } = {},
): Promise<AnalyticsSnapshot> {
  return withTransaction(ctx.pool, async (tx) => {
    const { rows: pubs } = await tx.query<{ market_id: string; market: MarketCode }>(
      'SELECT p.market_id, m.code AS market FROM publications p JOIN markets m ON m.id = p.market_id WHERE p.id = $1',
      [input.publicationId],
    );
    const publication = pubs[0];
    if (!publication) throw missingReference('Publication');
    const market = await findMarket(tx, publication.market);
    if (MONEY_FIELDS.some((field) => input[field] !== undefined) && input.currency === undefined) {
      throw invalid('CURRENCY_REQUIRED', 'Monetary metrics require a currency.');
    }
    assertCurrency(market, input.currency);
    const { rows } = await tx.query<{ id: string }>(
      `INSERT INTO analytics_snapshots
         (publication_id, market_id, provider, metric_window, attribution_window, views, likes, comments, shares,
          watch_time_seconds, completion_rate, product_clicks, attributed_orders, attributed_revenue,
          estimated_commission, settled_commission, currency, raw_metric_names, raw_evidence, source_ref,
          import_batch_id, provider_updated_at, observed_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23)
       RETURNING id`,
      [
        input.publicationId,
        market.id,
        input.provider,
        input.metricWindow,
        input.attributionWindow ?? null,
        input.views ?? null,
        input.likes ?? null,
        input.comments ?? null,
        input.shares ?? null,
        input.watchTimeSeconds ?? null,
        input.completionRate ?? null,
        input.productClicks ?? null,
        input.attributedOrders ?? null,
        input.attributedRevenue ?? null,
        input.estimatedCommission ?? null,
        input.settledCommission ?? null,
        input.currency ?? null,
        input.rawMetricNames ?? {},
        input.rawMetrics ?? {},
        input.sourceRef ?? null,
        options.importBatchId ?? null,
        input.providerUpdatedAt ?? null,
        input.observedAt,
      ],
    );
    const { rows: created } = await tx.query<SnapshotRow>(`${SNAPSHOT_SELECT} WHERE s.id = $1`, [
      rows[0]?.id,
    ]);
    return toSnapshot(created[0] as SnapshotRow);
  });
}

// ---- affiliate orders (read) -----------------------------------------------------------------

interface OrderRow extends KeysetRow {
  market: MarketCode;
  account_id: string;
  provider: string;
  external_order_id: string;
  product_id: string | null;
  affiliate_link_id: string | null;
  publication_id: string | null;
  order_status: 'pending' | 'completed' | 'cancelled' | 'refunded' | 'unknown';
  quantity: number | null;
  currency: string;
  gmv: string | null;
  estimated_commission: string | null;
  settled_commission: string | null;
  attribution_window: string | null;
  ordered_at: Date | null;
  settled_at: Date | null;
  observed_at: Date;
}

const ORDER_KEYSET = { sort: 'o.observed_at', sortType: 'timestamptz', id: 'o.id' } as const;

export async function listOrders(
  db: Queryable,
  query: {
    market?: MarketCode | undefined;
    accountId?: string | undefined;
    orderStatus?: OrderRow['order_status'] | undefined;
  },
  page: PageRequest,
) {
  const filter = new SqlFilter()
    .whereIf(query.market, 'm.code = ?')
    .whereIf(query.accountId, 'o.account_id = ?')
    .whereIf(query.orderStatus, 'o.order_status = ?');
  const tail = keyset(filter, page, ORDER_KEYSET);
  const { rows } = await db.query<OrderRow>(
    `SELECT o.*, m.code AS market, ${sortKey(ORDER_KEYSET)} FROM affiliate_orders o JOIN markets m ON m.id = o.market_id
      ${filter.toSql()} ${tail}`,
    filter.params,
  );
  return toPage(rows, page, (r) => ({
    id: r.id,
    market: r.market,
    accountId: r.account_id,
    provider: r.provider,
    externalOrderId: r.external_order_id,
    productId: r.product_id,
    affiliateLinkId: r.affiliate_link_id,
    publicationId: r.publication_id,
    orderStatus: r.order_status,
    quantity: r.quantity,
    currency: r.currency,
    gmv: r.gmv,
    estimatedCommission: r.estimated_commission,
    settledCommission: r.settled_commission,
    attributionWindow: r.attribution_window,
    orderedAt: iso(r.ordered_at),
    settledAt: iso(r.settled_at),
    observedAt: isoRequired(r.observed_at),
  }));
}

// ---- operating costs -----------------------------------------------------------------------

interface CostRow extends KeysetRow {
  market: MarketCode;
  category: OperatingCostInput['category'];
  description: string;
  amount: string;
  currency: string;
  amount_market_currency: string | null;
  fx_rate: string | null;
  fx_source: string | null;
  period_start: string;
  period_end: string;
  source: OperatingCostInput['source'];
  reference: string | null;
  created_by: string | null;
  created_at: Date;
}

const toCost = (r: CostRow) => ({
  id: r.id,
  market: r.market,
  category: r.category,
  description: r.description,
  amount: r.amount,
  currency: r.currency,
  periodStart: r.period_start,
  periodEnd: r.period_end,
  source: r.source,
  createdBy: r.created_by,
  createdAt: isoRequired(r.created_at),
  ...compact({
    amountMarketCurrency: r.amount_market_currency,
    fxRate: num(r.fx_rate),
    fxSource: r.fx_source,
    reference: r.reference,
  }),
});

const COST_KEYSET = { sort: 'c.created_at', sortType: 'timestamptz', id: 'c.id' } as const;
const COST_SELECT = `SELECT c.*, m.code AS market, ${sortKey(COST_KEYSET)} FROM operating_costs c JOIN markets m ON m.id = c.market_id`;

export async function listCosts(
  db: Queryable,
  query: { market?: MarketCode | undefined; from?: string | undefined; to?: string | undefined },
  page: PageRequest,
) {
  const filter = new SqlFilter()
    .whereIf(query.market, 'm.code = ?')
    .whereIf(query.from, 'c.period_end >= ?::date')
    .whereIf(query.to, 'c.period_start <= ?::date');
  const tail = keyset(filter, page, COST_KEYSET);
  const { rows } = await db.query<CostRow>(
    `${COST_SELECT} ${filter.toSql()} ${tail}`,
    filter.params,
  );
  return toPage(rows, page, toCost);
}

/**
 * Records a cost. A cost billed in another currency (e.g. a USD invoice for the ID market) needs
 * its market-currency amount and FX rate before it can count toward net contribution.
 */
export async function recordCost(
  ctx: DomainContext,
  input: OperatingCostInput,
  options: { importBatchId?: string } = {},
) {
  return withTransaction(ctx.pool, async (tx) => {
    const market = await findMarket(tx, input.market);
    if (
      input.currency === market.currency &&
      input.amountMarketCurrency !== undefined &&
      input.amountMarketCurrency !== input.amount
    ) {
      throw invalid(
        'FX_NOT_APPLICABLE',
        'A cost in the market currency must not carry a different converted amount.',
      );
    }
    const { rows } = await tx.query<{ id: string }>(
      `INSERT INTO operating_costs (market_id, category, description, amount, currency, amount_market_currency,
                                    fx_rate, fx_source, period_start, period_end, source, reference, created_by,
                                    import_batch_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14) RETURNING id`,
      [
        market.id,
        input.category,
        input.description,
        input.amount,
        input.currency,
        input.amountMarketCurrency ?? null,
        input.fxRate ?? null,
        input.fxSource ?? null,
        input.periodStart,
        input.periodEnd,
        input.source,
        input.reference ?? null,
        ctx.actor.name,
        options.importBatchId ?? null,
      ],
    );
    const id = (rows[0] as { id: string }).id;
    await recordAudit(tx, ctx, {
      action: 'cost.recorded',
      resourceType: 'operating_cost',
      resourceId: id,
      marketId: market.id,
      details: { category: input.category, amount: input.amount, currency: input.currency },
    });
    const { rows: created } = await tx.query<CostRow>(`${COST_SELECT} WHERE c.id = $1`, [id]);
    return toCost(created[0] as CostRow);
  });
}

// ---- order and commission-statement observations (imports, provider pulls) --------------------

export interface OrderObservation {
  accountId: string;
  provider: string;
  externalOrderId: string;
  orderStatus: OrderRow['order_status'];
  currency: string;
  productId?: string | undefined;
  affiliateLinkId?: string | undefined;
  publicationId?: string | undefined;
  quantity?: number | undefined;
  gmv?: string | undefined;
  estimatedCommission?: string | undefined;
  settledCommission?: string | undefined;
  attributionWindow?: string | undefined;
  orderedAt?: string | undefined;
  settledAt?: string | undefined;
  providerUpdatedAt?: string | undefined;
  observedAt: string;
  raw?: Record<string, unknown> | undefined;
}

async function accountMarket(db: Queryable, accountId: string, market: MarketCode) {
  const { rows } = await db.query<{ market_id: string; market: MarketCode }>(
    'SELECT a.market_id, m.code AS market FROM accounts a JOIN markets m ON m.id = a.market_id WHERE a.id = $1',
    [accountId],
  );
  const account = rows[0];
  if (!account) throw missingReference('Account');
  if (account.market !== market) {
    throw invalid(
      'MARKET_MISMATCH',
      `The account belongs to market ${account.market}, not ${market}.`,
    );
  }
  return account.market_id;
}

/** Appends an order observation; a later status (e.g. refunded) is a new row, never an edit. */
export async function recordOrder(
  ctx: DomainContext,
  market: MarketCode,
  input: OrderObservation,
  options: { importBatchId?: string } = {},
): Promise<string> {
  return withTransaction(ctx.pool, async (tx) => {
    const marketId = await accountMarket(tx, input.accountId, market);
    assertCurrency(await findMarket(tx, market), input.currency);
    const { rows } = await tx.query<{ id: string }>(
      `INSERT INTO affiliate_orders (market_id, account_id, provider, external_order_id, product_id, affiliate_link_id,
                                     publication_id, import_batch_id, order_status, quantity, currency, gmv,
                                     estimated_commission, settled_commission, attribution_window, ordered_at,
                                     settled_at, provider_updated_at, raw_evidence, observed_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20)
       RETURNING id`,
      [
        marketId,
        input.accountId,
        input.provider,
        input.externalOrderId,
        input.productId ?? null,
        input.affiliateLinkId ?? null,
        input.publicationId ?? null,
        options.importBatchId ?? null,
        input.orderStatus,
        input.quantity ?? null,
        input.currency,
        input.gmv ?? null,
        input.estimatedCommission ?? null,
        input.settledCommission ?? null,
        input.attributionWindow ?? null,
        input.orderedAt ?? null,
        input.settledAt ?? null,
        input.providerUpdatedAt ?? null,
        input.raw ?? {},
        input.observedAt,
      ],
    );
    return (rows[0] as { id: string }).id;
  });
}

export interface StatementObservation {
  accountId: string;
  provider: string;
  externalStatementId?: string | undefined;
  periodStart: string;
  periodEnd: string;
  status: 'estimated' | 'pending' | 'settled' | 'paid' | 'unknown';
  currency: string;
  grossCommission?: string | undefined;
  adjustments?: string | undefined;
  netCommission?: string | undefined;
  observedAt: string;
  raw?: Record<string, unknown> | undefined;
}

export async function recordCommissionStatement(
  ctx: DomainContext,
  market: MarketCode,
  input: StatementObservation,
  options: { importBatchId?: string } = {},
): Promise<string> {
  return withTransaction(ctx.pool, async (tx) => {
    const marketId = await accountMarket(tx, input.accountId, market);
    assertCurrency(await findMarket(tx, market), input.currency);
    const { rows } = await tx.query<{ id: string }>(
      `INSERT INTO commission_statements (market_id, account_id, provider, external_statement_id, import_batch_id,
                                          period_start, period_end, status, currency, gross_commission, adjustments,
                                          net_commission, raw_evidence, observed_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14) RETURNING id`,
      [
        marketId,
        input.accountId,
        input.provider,
        input.externalStatementId ?? null,
        options.importBatchId ?? null,
        input.periodStart,
        input.periodEnd,
        input.status,
        input.currency,
        input.grossCommission ?? null,
        input.adjustments ?? null,
        input.netCommission ?? null,
        input.raw ?? {},
        input.observedAt,
      ],
    );
    return (rows[0] as { id: string }).id;
  });
}
