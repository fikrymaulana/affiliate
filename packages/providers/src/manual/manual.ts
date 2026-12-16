import type { MarketCode } from '@autopilot/contracts';
import {
  keyset,
  sortKey,
  SqlFilter,
  toPage,
  type KeysetRow,
  type Queryable,
} from '@autopilot/database';
import { isAppError } from '@autopilot/observability';
import { ProviderError } from '../errors.js';
import type {
  AffiliateMarketplaceProvider,
  AnalyticsProvider,
  MetricsQuery,
  OrderQuery,
  ProductCandidate,
  ProductLookupInput,
  ProductSearchInput,
  ProviderCommissionStatement,
  ProviderMetricSnapshot,
  ProviderOrder,
  StatementQuery,
} from '../interfaces.js';
import {
  CAPABILITY,
  requireCapability,
  type Capability,
  type CapabilityName,
  type ProviderPage,
} from '../types.js';

export const MANUAL_ID = 'manual';
const NOTES = 'Owner-supplied imports (CSV/JSON exports); not provider-verified data.';

/** Drops keys whose value is null or undefined, so absent data stays absent. */
export function defined<T extends Record<string, unknown>>(
  value: T,
): { [K in keyof T]?: Exclude<T[K], null | undefined> } {
  return Object.fromEntries(
    Object.entries(value).filter(([, v]) => v !== null && v !== undefined),
  ) as {
    [K in keyof T]?: Exclude<T[K], null | undefined>;
  };
}

const iso = (date: Date | null) => (date ? date.toISOString() : null);

function manualCapabilities(
  now: Date,
  market: MarketCode,
  available: CapabilityName[],
  unsupported: CapabilityName[],
  accountId?: string,
): Capability[] {
  const base = {
    market,
    checkedAt: now.toISOString(),
    notes: NOTES,
    ...(accountId ? { accountId } : {}),
  };
  return [
    ...available.map((name) => ({ ...base, name, status: 'available' as const })),
    ...unsupported.map((name) => ({ ...base, name, status: 'not_supported' as const })),
  ];
}

// ---- catalog ---------------------------------------------------------------------------------

interface ProductRow extends KeysetRow {
  market: MarketCode;
  external_product_id: string;
  title: string;
  description: string | null;
  seller_name: string | null;
  product_url: string | null;
  image_url: string | null;
  currency: string;
  observed_price: string | null;
  commission_rate: string | null;
  commission_fixed: string | null;
  availability: ProductCandidate['availability'] | null;
  rating: string | null;
  review_count: string | null;
  sales_indicator: string | null;
  source_url: string;
  evidence_type: string;
  observed_at: Date;
}

const KEYSET = { sort: 'p.last_seen_at', sortType: 'timestamptz', id: 'p.id' } as const;

const PRODUCT_SELECT = `SELECT p.id, m.code AS market, p.external_product_id, p.title, p.description, p.seller_name,
                               p.product_url, p.image_url, p.currency, o.observed_price, o.commission_rate,
                               o.commission_fixed, o.availability, o.rating, o.review_count, o.sales_indicator,
                               o.source_url, o.evidence_type, o.observed_at, ${sortKey(KEYSET)}
                          FROM products p
                          JOIN markets m ON m.id = p.market_id
                          JOIN LATERAL (SELECT * FROM product_observations po WHERE po.product_id = p.id
                                         ORDER BY po.observed_at DESC, po.id DESC LIMIT 1) o ON true`;

function toCandidate(r: ProductRow): ProductCandidate {
  return {
    market: r.market,
    provider: MANUAL_ID,
    externalProductId: r.external_product_id,
    title: r.title,
    currency: r.currency,
    sourceUrl: r.source_url,
    evidenceType: r.evidence_type,
    observedAt: r.observed_at.toISOString(),
    ...defined({
      description: r.description,
      sellerName: r.seller_name,
      productUrl: r.product_url,
      imageUrl: r.image_url,
      price: r.observed_price,
      commissionRate: r.commission_rate === null ? null : Number(r.commission_rate),
      commissionFixed: r.commission_fixed,
      availability: r.availability,
      rating: r.rating === null ? null : Number(r.rating),
      reviewCount: r.review_count === null ? null : Number(r.review_count),
      salesIndicator: r.sales_indicator,
    }),
  };
}

/**
 * Imported products, read back through the marketplace interface with their latest evidence.
 * `ingestion: 'push'`: the rows were recorded at import time, so discovery must not re-ingest
 * them; doing so would make old evidence look freshly observed.
 */
export class ManualCatalogProvider implements AffiliateMarketplaceProvider {
  readonly id = MANUAL_ID;
  readonly ingestion = 'push' as const;
  private readonly db: Queryable;
  private readonly now: () => Date;

  constructor(db: Queryable, options: { now?: () => Date } = {}) {
    this.db = db;
    this.now = options.now ?? (() => new Date());
  }

  getCapabilities(market: MarketCode): Promise<Capability[]> {
    // Commission terms and links come from official interfaces, never from an import.
    return Promise.resolve(
      manualCapabilities(
        this.now(),
        market,
        [CAPABILITY.manualProducts, CAPABILITY.productSearch],
        [CAPABILITY.commissionTerms, CAPABILITY.createLink],
      ),
    );
  }

  async searchProducts(input: ProductSearchInput): Promise<ProviderPage<ProductCandidate>> {
    requireCapability(this.id, await this.getCapabilities(input.market), CAPABILITY.productSearch);
    const filter = new SqlFilter()
      .where('p.provider = ?', MANUAL_ID)
      .where('m.code = ?', input.market)
      .whereIf(
        input.keywords ? `%${input.keywords.replace(/[%_\\]/g, '\\$&')}%` : undefined,
        'p.title ILIKE ?',
      );
    const page = { limit: input.limit, cursor: input.cursor };
    let tail: string;
    try {
      tail = keyset(filter, page, KEYSET);
    } catch (error) {
      if (isAppError(error)) throw new ProviderError(this.id, 'invalid_request', error.message);
      throw error;
    }
    const { rows } = await this.db.query<ProductRow>(
      `${PRODUCT_SELECT} ${filter.toSql()} ${tail}`,
      filter.params,
    );
    return toPage(rows, page, toCandidate);
  }

  async getProduct(input: ProductLookupInput): Promise<ProductCandidate | null> {
    requireCapability(this.id, await this.getCapabilities(input.market), CAPABILITY.productSearch);
    const { rows } = await this.db.query<ProductRow>(
      `${PRODUCT_SELECT} WHERE p.provider = $1 AND m.code = $2 AND p.external_product_id = $3`,
      [MANUAL_ID, input.market, input.externalProductId],
    );
    return rows[0] ? toCandidate(rows[0]) : null;
  }
}

// ---- analytics -------------------------------------------------------------------------------

const COUNT_COLUMNS = {
  views: 'views',
  likes: 'likes',
  comments: 'comments',
  shares: 'shares',
  product_clicks: 'productClicks',
  attributed_orders: 'attributedOrders',
} as const;

/** Imported snapshots, orders and statements, read back through the analytics interface. */
export class ManualAnalyticsProvider implements AnalyticsProvider {
  readonly id = MANUAL_ID;
  readonly ingestion = 'push' as const;
  private readonly db: Queryable;
  private readonly now: () => Date;

  constructor(db: Queryable, options: { now?: () => Date } = {}) {
    this.db = db;
    this.now = options.now ?? (() => new Date());
  }

  getCapabilities(accountId: string, market: MarketCode): Promise<Capability[]> {
    return Promise.resolve(
      manualCapabilities(
        this.now(),
        market,
        [
          CAPABILITY.manualAnalytics,
          CAPABILITY.videoMetrics,
          CAPABILITY.orders,
          CAPABILITY.commissionStatements,
        ],
        [],
        accountId,
      ),
    );
  }

  async getPublicationMetrics(input: MetricsQuery): Promise<ProviderPage<ProviderMetricSnapshot>> {
    requireCapability(
      this.id,
      await this.getCapabilities(input.accountId, input.market),
      CAPABILITY.videoMetrics,
    );
    const { rows } = await this.db.query<
      Record<keyof typeof COUNT_COLUMNS, string | null> & {
        provider_post_id: string;
        metric_window: string;
        attribution_window: string | null;
        currency: string | null;
        attributed_revenue: string | null;
        estimated_commission: string | null;
        settled_commission: string | null;
        raw_metric_names: Record<string, string>;
        provider_updated_at: Date | null;
        observed_at: Date;
      }
    >(
      `SELECT DISTINCT ON (pub.provider_post_id, s.metric_window) pub.provider_post_id, s.*
         FROM analytics_snapshots s
         JOIN publications pub ON pub.id = s.publication_id
         JOIN markets m ON m.id = s.market_id
        WHERE s.provider = $1 AND m.code = $2 AND pub.account_id = $3 AND pub.provider_post_id = ANY($4)
        ORDER BY pub.provider_post_id, s.metric_window, s.observed_at DESC`,
      [MANUAL_ID, input.market, input.accountId, input.providerPostIds],
    );
    return {
      items: rows.map((r) => ({
        providerPostId: r.provider_post_id,
        metricWindow: r.metric_window,
        metrics: Object.fromEntries(
          Object.entries(COUNT_COLUMNS)
            .filter(([column]) => r[column as keyof typeof COUNT_COLUMNS] !== null)
            .map(([column, name]) => [name, Number(r[column as keyof typeof COUNT_COLUMNS])]),
        ),
        rawMetricNames: r.raw_metric_names,
        observedAt: r.observed_at.toISOString(),
        ...defined({
          attributionWindow: r.attribution_window,
          providerUpdatedAt: iso(r.provider_updated_at),
        }),
        ...(r.currency
          ? {
              money: {
                currency: r.currency,
                ...defined({
                  attributedRevenue: r.attributed_revenue,
                  estimatedCommission: r.estimated_commission,
                  settledCommission: r.settled_commission,
                }),
              },
            }
          : {}),
      })),
      nextCursor: null,
    };
  }

  async getAffiliateOrders(input: OrderQuery): Promise<ProviderPage<ProviderOrder>> {
    requireCapability(
      this.id,
      await this.getCapabilities(input.accountId, input.market),
      CAPABILITY.orders,
    );
    const { rows } = await this.db.query<{
      external_order_id: string;
      order_status: ProviderOrder['orderStatus'];
      external_product_id: string | null;
      quantity: number | null;
      currency: string;
      gmv: string | null;
      estimated_commission: string | null;
      settled_commission: string | null;
      attribution_window: string | null;
      ordered_at: Date | null;
      settled_at: Date | null;
      provider_updated_at: Date | null;
      observed_at: Date;
    }>(
      // Orders are append-only observations; the latest per order wins.
      `SELECT DISTINCT ON (o.external_order_id) o.*, p.external_product_id
         FROM affiliate_orders o
         JOIN markets m ON m.id = o.market_id
         LEFT JOIN products p ON p.id = o.product_id
        WHERE o.provider = $1 AND m.code = $2 AND o.account_id = $3
          AND COALESCE(o.ordered_at, o.observed_at) BETWEEN $4::timestamptz AND $5::timestamptz
        ORDER BY o.external_order_id, o.observed_at DESC`,
      [MANUAL_ID, input.market, input.accountId, input.from, input.to],
    );
    return {
      items: rows.map((r) => ({
        externalOrderId: r.external_order_id,
        orderStatus: r.order_status,
        currency: r.currency,
        observedAt: r.observed_at.toISOString(),
        ...defined({
          externalProductId: r.external_product_id,
          quantity: r.quantity,
          gmv: r.gmv,
          estimatedCommission: r.estimated_commission,
          settledCommission: r.settled_commission,
          attributionWindow: r.attribution_window,
          orderedAt: iso(r.ordered_at),
          settledAt: iso(r.settled_at),
          providerUpdatedAt: iso(r.provider_updated_at),
        }),
      })),
      nextCursor: null,
    };
  }

  async getCommissionStatements(
    input: StatementQuery,
  ): Promise<ProviderPage<ProviderCommissionStatement>> {
    requireCapability(
      this.id,
      await this.getCapabilities(input.accountId, input.market),
      CAPABILITY.commissionStatements,
    );
    const { rows } = await this.db.query<{
      external_statement_id: string | null;
      period_start: string;
      period_end: string;
      status: ProviderCommissionStatement['status'];
      currency: string;
      gross_commission: string | null;
      adjustments: string | null;
      net_commission: string | null;
      observed_at: Date;
    }>(
      `SELECT DISTINCT ON (s.period_start, s.period_end) s.*
         FROM commission_statements s JOIN markets m ON m.id = s.market_id
        WHERE s.provider = $1 AND m.code = $2 AND s.account_id = $3
          AND s.period_end >= $4::date AND s.period_start <= $5::date
        ORDER BY s.period_start, s.period_end, s.observed_at DESC`,
      [MANUAL_ID, input.market, input.accountId, input.from, input.to],
    );
    return {
      items: rows.map((r) => ({
        periodStart: r.period_start,
        periodEnd: r.period_end,
        status: r.status,
        currency: r.currency,
        observedAt: r.observed_at.toISOString(),
        ...defined({
          externalStatementId: r.external_statement_id,
          grossCommission: r.gross_commission,
          adjustments: r.adjustments,
          netCommission: r.net_commission,
        }),
      })),
      nextCursor: null,
    };
  }
}
