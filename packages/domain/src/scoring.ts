import { z } from 'zod';
import type { MarketCode } from '@autopilot/contracts';
import { withTransaction, type Queryable } from '@autopilot/database';
import { conflict, invalid, notFound, type DomainContext } from './shared.js';

export const COMPONENTS = [
  'demand',
  'commission',
  'demonstration',
  'price',
  'competition',
  'seller',
] as const;
export type Component = (typeof COMPONENTS)[number];

const perMarket = z.object({ ID: z.number().positive(), US: z.number().positive() });

/** Normalization parameters of the v1 methods (stored in scoring_models.normalization). */
const V1Normalization = z.object({
  demand: z.object({
    method: z.literal('log10_review_count'),
    pointsPerDecade: z.number().positive(),
  }),
  commission: z.object({ method: z.literal('commission_per_sale_vs_target'), target: perMarket }),
  price: z.object({ method: z.literal('linear_low_is_better'), low: perMarket, high: perMarket }),
  seller: z.object({
    method: z.literal('rating_3_to_5_times_availability'),
    availabilityFactor: z.record(z.string(), z.number().min(0).max(1)),
  }),
  confidence: z.object({
    method: z.literal('known_weight_share'),
    staleFactor: z.number().min(0).max(1),
  }),
});
type V1Normalization = z.infer<typeof V1Normalization>;

export interface ScoringModel {
  version: string;
  weights: Record<Component, number>;
  normalization: V1Normalization;
}

/** The facts a score is computed from: the product's latest observation. */
export interface ScoringEvidence {
  market: MarketCode;
  currency: string;
  observationId: string;
  observedAt: string;
  price: number | null;
  commissionRate: number | null;
  commissionFixed: number | null;
  reviewCount: number | null;
  rating: number | null;
  availability: string | null;
}

export interface ComponentResult {
  score: number | null;
  explanation: string;
}

export interface ScoreResult {
  components: Record<Component, ComponentResult>;
  totalScore: number;
  confidence: number;
  stale: boolean;
  rationale: string;
}

const round2 = (n: number) => Math.round(n * 100) / 100;
const clamp = (n: number) => Math.min(100, Math.max(0, n));
const unknown = (why: string): ComponentResult => ({
  score: null,
  explanation: `unknown (${why})`,
});
const money = (n: number, currency: string) =>
  `${currency} ${currency === 'IDR' ? Math.round(n) : n.toFixed(2)}`;

function demand(e: ScoringEvidence, n: V1Normalization): ComponentResult {
  if (e.reviewCount === null) return unknown('no review count in the evidence');
  const score = clamp(n.demand.pointsPerDecade * Math.log10(e.reviewCount + 1));
  return { score: round2(score), explanation: `${e.reviewCount} reviews on a log scale` };
}

function commission(e: ScoringEvidence, n: V1Normalization): ComponentResult {
  const fromRate =
    e.commissionRate !== null && e.price !== null ? e.commissionRate * e.price : null;
  if (fromRate === null && e.commissionFixed === null) {
    return unknown(
      e.commissionRate !== null
        ? 'commission rate known but price unknown'
        : 'no commission terms in the evidence',
    );
  }
  const perSale = (fromRate ?? 0) + (e.commissionFixed ?? 0);
  const target = n.commission.target[e.market];
  return {
    score: round2(clamp((100 * perSale) / target)),
    explanation: `${money(perSale, e.currency)} per sale against a target of ${money(target, e.currency)}`,
  };
}

function price(e: ScoringEvidence, n: V1Normalization): ComponentResult {
  if (e.price === null) return unknown('no price in the evidence');
  const low = n.price.low[e.market];
  const high = n.price.high[e.market];
  const score = clamp((100 * (high - e.price)) / (high - low));
  return {
    score: round2(score),
    explanation: `price ${money(e.price, e.currency)} (full score at or below ${money(low, e.currency)})`,
  };
}

function seller(e: ScoringEvidence, n: V1Normalization): ComponentResult {
  const availability = e.availability ?? 'unknown';
  const factor = n.seller.availabilityFactor[availability] ?? 1;
  if (e.rating === null) {
    // A product that cannot be bought scores 0 regardless of rating; otherwise reliability is unknown.
    return factor === 0
      ? { score: 0, explanation: `product is ${availability}` }
      : unknown('no rating in the evidence');
  }
  const score = clamp(((e.rating - 3) / 2) * 100) * factor;
  return {
    score: round2(score),
    explanation: `rating ${e.rating}/5, availability ${availability}`,
  };
}

/**
 * Scores one product from its latest evidence. Unknown components contribute 0 to the total, so
 * missing data never raises a score, and they reduce confidence by their weight. Evidence older
 * than the market's freshness window multiplies confidence by the model's stale factor.
 */
export function computeScore(
  evidence: ScoringEvidence,
  model: ScoringModel,
  asOf: Date,
  freshnessHours: number,
): ScoreResult {
  const n = model.normalization;
  const components: Record<Component, ComponentResult> = {
    demand: demand(evidence, n),
    commission: commission(evidence, n),
    demonstration: unknown('not computed by model v1'),
    price: price(evidence, n),
    competition: unknown('no lawful competition data source yet'),
    seller: seller(evidence, n),
  };
  let total = 0;
  let knownWeight = 0;
  for (const name of COMPONENTS) {
    const score = components[name].score;
    if (score === null) continue;
    total += (model.weights[name] * score) / 100;
    knownWeight += model.weights[name];
  }
  const ageHours = (asOf.getTime() - Date.parse(evidence.observedAt)) / 3_600_000;
  const stale = ageHours > freshnessHours;
  const confidence = knownWeight * (stale ? n.confidence.staleFactor : 1);

  const lines = COMPONENTS.map(
    (name) =>
      `${name} (weight ${model.weights[name]}): ${components[name].score ?? '—'} — ${components[name].explanation}`,
  );
  const rationale = [
    `Model ${model.version}, evidence ${evidence.observationId} observed ${evidence.observedAt}.`,
    ...lines,
    `Total ${round2(total)}: unknown components count as 0. Confidence ${round2(confidence)}: ${knownWeight}% of the weight is known${
      stale ? `, halved because the evidence is older than ${freshnessHours} h` : ''
    }.`,
    'A prioritization heuristic, not a sales prediction.',
  ].join('\n');

  return {
    components,
    totalScore: round2(total),
    confidence: round2(confidence),
    stale,
    rationale,
  };
}

// ---- persistence -----------------------------------------------------------------------------

export async function loadScoringModel(db: Queryable, version?: string): Promise<ScoringModel> {
  const { rows } = await db.query<{
    version: string;
    weights: Record<Component, number>;
    normalization: unknown;
  }>(
    version
      ? 'SELECT version, weights, normalization FROM scoring_models WHERE version = $1'
      : 'SELECT version, weights, normalization FROM scoring_models WHERE is_active',
    version ? [version] : [],
  );
  const row = rows[0];
  if (!row)
    throw version
      ? notFound(`Scoring model ${version}`)
      : conflict('NO_ACTIVE_MODEL', 'No scoring model is active.');
  const normalization = V1Normalization.safeParse(row.normalization);
  if (!normalization.success) {
    throw invalid(
      'MODEL_NOT_SUPPORTED',
      `Scoring model ${row.version} uses methods this version cannot compute.`,
    );
  }
  return { version: row.version, weights: row.weights, normalization: normalization.data };
}

interface EvidenceRow {
  product_id: string;
  market_id: string;
  market: MarketCode;
  currency: string;
  freshness_hours: number;
  lifecycle_status: string;
  observation_id: string;
  observed_at: Date;
  observed_price: string | null;
  commission_rate: string | null;
  commission_fixed: string | null;
  review_count: string | null;
  rating: string | null;
  availability: string | null;
}

const num = (v: string | null) => (v === null ? null : Number(v));

export interface ScoreRequest {
  productIds?: string[];
  market?: MarketCode;
  modelVersion?: string;
  campaignId?: string;
  /** Scoring time; fixed in tests for reproducibility. Defaults to now. */
  asOf?: Date;
}

/**
 * Scores products from their latest observation and appends the scores, with the exact inputs,
 * as new rows. Products seen for the first time move from `discovered` to `candidate`.
 */
export async function scoreProducts(
  ctx: DomainContext,
  request: ScoreRequest,
): Promise<{ scored: number; scoreIds: string[] }> {
  if (!request.productIds?.length && !request.market) {
    throw invalid('SCOPE_REQUIRED', 'Score either specific products or a whole market.');
  }
  const asOf = request.asOf ?? new Date();
  return withTransaction(ctx.pool, async (tx) => {
    const model = await loadScoringModel(tx, request.modelVersion);
    const { rows } = await tx.query<EvidenceRow>(
      `SELECT p.id AS product_id, p.market_id, m.code AS market, p.currency, m.freshness_hours, p.lifecycle_status,
              o.id AS observation_id, o.observed_at, o.observed_price, o.commission_rate, o.commission_fixed,
              o.review_count, o.rating, o.availability
         FROM products p
         JOIN markets m ON m.id = p.market_id
         JOIN LATERAL (SELECT * FROM product_observations po WHERE po.product_id = p.id
                        ORDER BY po.observed_at DESC, po.id DESC LIMIT 1) o ON true
        WHERE ($1::uuid[] IS NULL OR p.id = ANY($1)) AND ($2::text IS NULL OR m.code = $2)
          AND p.lifecycle_status NOT IN ('rejected', 'archived')
        ORDER BY p.id`,
      [request.productIds ?? null, request.market ?? null],
    );
    if (request.productIds?.length && rows.length !== new Set(request.productIds).size) {
      throw invalid(
        'INVALID_REFERENCE',
        'Some products do not exist, have no evidence, or are archived.',
      );
    }

    const scoreIds: string[] = [];
    for (const row of rows) {
      const evidence: ScoringEvidence = {
        market: row.market,
        currency: row.currency,
        observationId: row.observation_id,
        observedAt: row.observed_at.toISOString(),
        price: num(row.observed_price),
        commissionRate: num(row.commission_rate),
        commissionFixed: num(row.commission_fixed),
        reviewCount: num(row.review_count),
        rating: num(row.rating),
        availability: row.availability,
      };
      const result = computeScore(evidence, model, asOf, row.freshness_hours);
      const c = result.components;
      const { rows: inserted } = await tx.query<{ id: string }>(
        `INSERT INTO product_scores (product_id, market_id, campaign_id, model_version, demand_score, commission_score,
                                     demonstration_score, price_score, competition_score, seller_score, total_score,
                                     confidence, rationale, evidence_refs, inputs, as_of, scored_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $16) RETURNING id`,
        [
          row.product_id,
          row.market_id,
          request.campaignId ?? null,
          model.version,
          c.demand.score,
          c.commission.score,
          c.demonstration.score,
          c.price.score,
          c.competition.score,
          c.seller.score,
          result.totalScore,
          result.confidence,
          result.rationale,
          JSON.stringify([row.observation_id]),
          { evidence, freshnessHours: row.freshness_hours, stale: result.stale },
          asOf,
        ],
      );
      scoreIds.push((inserted[0] as { id: string }).id);
      if (row.lifecycle_status === 'discovered') {
        await tx.query(`UPDATE products SET lifecycle_status = 'candidate' WHERE id = $1`, [
          row.product_id,
        ]);
      }
    }
    return { scored: rows.length, scoreIds };
  });
}
