import type {
  MarketCode,
  Product,
  ProductObservation,
  ProductObservationInput,
  ProductScore,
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
import {
  assertCurrency,
  findMarket,
  iso,
  isoRequired,
  notFound,
  num,
  type DomainContext,
} from './shared.js';

export interface CatalogSettings {
  freshnessHours: number;
}

// ---- observations --------------------------------------------------------------------------

interface ObservationRow extends KeysetRow {
  product_id: string;
  currency: string;
  observed_price: string | null;
  commission_rate: string | null;
  commission_fixed: string | null;
  rating: string | null;
  review_count: string | null;
  sales_indicator: string | null;
  availability: ProductObservation['availability'];
  source_url: string;
  evidence_type: string;
  import_batch_id: string | null;
  observed_at: Date;
}

const toObservation = (r: ObservationRow): ProductObservation => ({
  id: r.id,
  productId: r.product_id,
  currency: r.currency,
  price: r.observed_price,
  commissionRate: num(r.commission_rate),
  commissionFixed: r.commission_fixed,
  rating: num(r.rating),
  reviewCount: num(r.review_count),
  salesIndicator: r.sales_indicator,
  availability: r.availability,
  sourceUrl: r.source_url,
  evidenceType: r.evidence_type,
  importBatchId: r.import_batch_id,
  observedAt: isoRequired(r.observed_at),
});

const OBSERVATION_KEYSET = { sort: 'o.observed_at', sortType: 'timestamptz', id: 'o.id' } as const;

export async function listObservations(db: Queryable, productId: string, page: PageRequest) {
  await assertProductExists(db, productId);
  const filter = new SqlFilter().where('o.product_id = ?', productId);
  const tail = keyset(filter, page, OBSERVATION_KEYSET);
  const { rows } = await db.query<ObservationRow>(
    `SELECT o.*, ${sortKey(OBSERVATION_KEYSET)} FROM product_observations o ${filter.toSql()} ${tail}`,
    filter.params,
  );
  return toPage(rows, page, toObservation);
}

// ---- scores --------------------------------------------------------------------------------

interface ScoreRow extends KeysetRow {
  product_id: string;
  market: MarketCode;
  campaign_id: string | null;
  model_version: string;
  demand_score: string | null;
  commission_score: string | null;
  demonstration_score: string | null;
  price_score: string | null;
  competition_score: string | null;
  seller_score: string | null;
  total_score: string;
  confidence: string | null;
  rationale: string;
  evidence_refs: string[];
  scored_at: Date;
}

export const toScore = (r: ScoreRow): ProductScore => ({
  id: r.id,
  productId: r.product_id,
  market: r.market,
  campaignId: r.campaign_id,
  modelVersion: r.model_version,
  components: {
    demand: num(r.demand_score),
    commission: num(r.commission_score),
    demonstration: num(r.demonstration_score),
    price: num(r.price_score),
    competition: num(r.competition_score),
    seller: num(r.seller_score),
  },
  totalScore: Number(r.total_score),
  confidence: num(r.confidence) ?? 0,
  rationale: r.rationale,
  evidenceRefs: r.evidence_refs,
  scoredAt: isoRequired(r.scored_at),
});

const SCORE_HISTORY_KEYSET = { sort: 's.scored_at', sortType: 'timestamptz', id: 's.id' } as const;

export async function listProductScores(db: Queryable, productId: string, page: PageRequest) {
  await assertProductExists(db, productId);
  const filter = new SqlFilter().where('s.product_id = ?', productId);
  const tail = keyset(filter, page, SCORE_HISTORY_KEYSET);
  const { rows } = await db.query<ScoreRow>(
    `SELECT s.*, m.code AS market, ${sortKey(SCORE_HISTORY_KEYSET)}
       FROM product_scores s JOIN markets m ON m.id = s.market_id ${filter.toSql()} ${tail}`,
    filter.params,
  );
  return toPage(rows, page, toScore);
}

const RANK_KEYSET = { sort: 'ranked.total_score', sortType: 'numeric', id: 'ranked.id' } as const;

/** Latest score per product in a market, highest total first. */
export async function rankScores(
  db: Queryable,
  query: {
    market: MarketCode;
    modelVersion?: string | undefined;
    campaignId?: string | undefined;
    minConfidence?: number | undefined;
  },
  page: PageRequest,
): Promise<Page<ProductScore>> {
  const inner = new SqlFilter()
    .where('m.code = ?', query.market)
    .whereIf(query.modelVersion, 's.model_version = ?')
    .whereIf(query.campaignId, 's.campaign_id = ?');
  const outer = new SqlFilter(inner.params).whereIf(query.minConfidence, 'ranked.confidence >= ?');
  const tail = keyset(outer, page, RANK_KEYSET);
  const { rows } = await db.query<ScoreRow>(
    `SELECT ranked.*, ${sortKey(RANK_KEYSET)} FROM (
       SELECT DISTINCT ON (s.product_id) s.*, m.code AS market
         FROM product_scores s JOIN markets m ON m.id = s.market_id
         ${inner.toSql()}
        ORDER BY s.product_id, s.scored_at DESC, s.id DESC
     ) ranked ${outer.toSql()} ${tail}`,
    inner.params,
  );
  return toPage(rows, page, toScore);
}

interface ScoringModelRow {
  version: string;
  description: string | null;
  weights: Record<
    'demand' | 'commission' | 'demonstration' | 'price' | 'competition' | 'seller',
    number
  >;
  normalization: Record<string, unknown>;
  is_active: boolean;
  created_at: Date;
}

export async function listScoringModels(db: Queryable) {
  const { rows } = await db.query<ScoringModelRow>(
    'SELECT * FROM scoring_models ORDER BY created_at DESC',
  );
  return {
    items: rows.map((r) => ({
      version: r.version,
      description: r.description,
      weights: r.weights,
      normalization: r.normalization,
      isActive: r.is_active,
      createdAt: isoRequired(r.created_at),
    })),
    nextCursor: null,
  };
}

// ---- products ------------------------------------------------------------------------------

interface ProductRow extends KeysetRow {
  market: MarketCode;
  market_id: string;
  niche_id: string | null;
  provider: string;
  external_product_id: string;
  title: string;
  description: string | null;
  seller_name: string | null;
  product_url: string | null;
  image_url: string | null;
  currency: string;
  current_price: string | null;
  commission_rate: string | null;
  commission_fixed: string | null;
  availability: Product['availability'];
  eligibility_status: Product['eligibilityStatus'];
  lifecycle_status: Product['lifecycleStatus'];
  first_seen_at: Date;
  last_seen_at: Date;
  last_verified_at: Date | null;
  version: number;
  is_fresh: boolean;
  latest_observation:
    (Omit<ObservationRow, 'observed_at' | 'sort_key'> & { observed_at: string }) | null;
  latest_score: (Omit<ScoreRow, 'scored_at' | 'sort_key'> & { scored_at: string }) | null;
}

const toProduct = (r: ProductRow): Product => ({
  id: r.id,
  market: r.market,
  nicheId: r.niche_id,
  provider: r.provider,
  externalProductId: r.external_product_id,
  title: r.title,
  description: r.description,
  sellerName: r.seller_name,
  productUrl: r.product_url,
  imageUrl: r.image_url,
  currency: r.currency,
  currentPrice: r.current_price,
  commissionRate: num(r.commission_rate),
  commissionFixed: r.commission_fixed,
  availability: r.availability,
  eligibilityStatus: r.eligibility_status,
  lifecycleStatus: r.lifecycle_status,
  firstSeenAt: isoRequired(r.first_seen_at),
  lastSeenAt: isoRequired(r.last_seen_at),
  lastVerifiedAt: iso(r.last_verified_at),
  isFresh: r.is_fresh,
  // row_to_json yields JSON numbers/strings; normalize through the same mappers.
  latestObservation: r.latest_observation
    ? toObservation({
        ...r.latest_observation,
        observed_price: jsonDecimal(r.latest_observation.observed_price),
        commission_fixed: jsonDecimal(r.latest_observation.commission_fixed),
        observed_at: new Date(r.latest_observation.observed_at),
        sort_key: '',
      })
    : null,
  latestScore: r.latest_score
    ? toScore({ ...r.latest_score, scored_at: new Date(r.latest_score.scored_at), sort_key: '' })
    : null,
  version: r.version,
});

/** row_to_json renders NUMERIC(14,2) as a JSON number; restore the two-decimal string form. */
function jsonDecimal(value: string | number | null): string | null {
  return value === null ? null : Number(value).toFixed(2);
}

const PRODUCT_KEYSET = { sort: 'p.last_seen_at', sortType: 'timestamptz', id: 'p.id' } as const;

function productSelect(freshnessParam: string): string {
  return `SELECT p.*, m.code AS market, ${sortKey(PRODUCT_KEYSET)},
                 p.last_seen_at >= now() - make_interval(hours => ${freshnessParam}) AS is_fresh,
                 (SELECT row_to_json(o) FROM product_observations o
                   WHERE o.product_id = p.id ORDER BY o.observed_at DESC, o.id DESC LIMIT 1) AS latest_observation,
                 (SELECT row_to_json(s) FROM (
                    SELECT sc.*, m.code AS market FROM product_scores sc
                     WHERE sc.product_id = p.id ORDER BY sc.scored_at DESC, sc.id DESC LIMIT 1) s) AS latest_score
            FROM products p JOIN markets m ON m.id = p.market_id`;
}

export async function listProducts(
  db: Queryable,
  settings: CatalogSettings,
  query: {
    market?: MarketCode | undefined;
    nicheId?: string | undefined;
    lifecycleStatus?: Product['lifecycleStatus'] | undefined;
    fresh?: boolean | undefined;
  },
  page: PageRequest,
): Promise<Page<Product>> {
  const filter = new SqlFilter();
  const freshness = filter.param(settings.freshnessHours);
  filter
    .whereIf(query.market, 'm.code = ?')
    .whereIf(query.nicheId, 'p.niche_id = ?')
    .whereIf(query.lifecycleStatus, 'p.lifecycle_status = ?');
  if (query.fresh !== undefined) {
    filter.where(
      `(p.last_seen_at >= now() - make_interval(hours => ${freshness})) = ?`,
      query.fresh,
    );
  }
  const tail = keyset(filter, page, PRODUCT_KEYSET);
  const { rows } = await db.query<ProductRow>(
    `${productSelect(freshness)} ${filter.toSql()} ${tail}`,
    filter.params,
  );
  return toPage(rows, page, toProduct);
}

export async function getProduct(
  db: Queryable,
  settings: CatalogSettings,
  id: string,
): Promise<Product> {
  const { rows } = await db.query<ProductRow>(`${productSelect('$2')} WHERE p.id = $1`, [
    id,
    settings.freshnessHours,
  ]);
  if (!rows[0]) throw notFound('Product');
  return toProduct(rows[0]);
}

async function assertProductExists(db: Queryable, id: string): Promise<void> {
  const { rowCount } = await db.query('SELECT 1 FROM products WHERE id = $1', [id]);
  if (!rowCount) throw notFound('Product');
}

/**
 * Appends an observation and creates the product head if it is new. The head only takes the
 * observation's values when the observation is at least as recent as what the head already
 * reflects, so backfilling older evidence never overwrites newer facts.
 */
export async function recordObservation(
  ctx: DomainContext,
  settings: CatalogSettings,
  input: ProductObservationInput,
  options: { importBatchId?: string } = {},
): Promise<Product> {
  return withTransaction(ctx.pool, async (tx) => {
    const market = await findMarket(tx, input.market);
    assertCurrency(market, input.currency);
    const observedAt = input.observedAt ? new Date(input.observedAt) : new Date();

    const head = [
      input.title,
      input.description ?? null,
      input.sellerName ?? null,
      input.productUrl ?? null,
      input.imageUrl ?? null,
      input.price ?? null,
      input.commissionRate ?? null,
      input.commissionFixed ?? null,
      input.availability ?? 'unknown',
    ];
    const inserted = await tx.query<{ id: string }>(
      `INSERT INTO products (market_id, provider, external_product_id, niche_id, currency,
                             title, description, seller_name, product_url, image_url,
                             current_price, commission_rate, commission_fixed, availability,
                             first_seen_at, last_seen_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $15)
       ON CONFLICT (market_id, provider, external_product_id) DO NOTHING
       RETURNING id`,
      [
        market.id,
        input.provider,
        input.externalProductId,
        input.nicheId ?? null,
        market.currency,
        ...head,
        observedAt,
      ],
    );

    let productId = inserted.rows[0]?.id;
    if (!productId) {
      const { rows } = await tx.query<{ id: string; last_seen_at: Date }>(
        `SELECT id, last_seen_at FROM products
          WHERE market_id = $1 AND provider = $2 AND external_product_id = $3 FOR UPDATE`,
        [market.id, input.provider, input.externalProductId],
      );
      const existing = rows[0] as { id: string; last_seen_at: Date };
      productId = existing.id;
      if (observedAt >= existing.last_seen_at) {
        await tx.query(
          `UPDATE products
              SET title = $2, description = COALESCE($3, description), seller_name = COALESCE($4, seller_name),
                  product_url = COALESCE($5, product_url), image_url = COALESCE($6, image_url),
                  current_price = $7, commission_rate = $8, commission_fixed = $9, availability = $10,
                  niche_id = COALESCE($11, niche_id), last_seen_at = $12
            WHERE id = $1`,
          [productId, ...head, input.nicheId ?? null, observedAt],
        );
      } else if (input.nicheId) {
        await tx.query('UPDATE products SET niche_id = COALESCE(niche_id, $2) WHERE id = $1', [
          productId,
          input.nicheId,
        ]);
      }
    }

    await tx.query(
      `INSERT INTO product_observations
         (product_id, market_id, currency, observed_price, commission_rate, commission_fixed, rating,
          review_count, sales_indicator, availability, source_url, evidence_type, raw_evidence,
          import_batch_id, observed_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
       ON CONFLICT (product_id, observed_at, source_url, evidence_type) DO NOTHING`,
      [
        productId,
        market.id,
        market.currency,
        input.price ?? null,
        input.commissionRate ?? null,
        input.commissionFixed ?? null,
        input.rating ?? null,
        input.reviewCount ?? null,
        input.salesIndicator ?? null,
        input.availability ?? null,
        input.sourceUrl,
        input.evidenceType,
        input.evidence ?? {},
        options.importBatchId ?? null,
        observedAt,
      ],
    );
    return getProduct(tx, settings, productId);
  });
}
