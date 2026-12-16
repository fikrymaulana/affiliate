import type { MarketCode } from '@autopilot/contracts';
import type { Queryable } from '@autopilot/database';
import { findMarket, invalid } from './shared.js';

export type GroupBy = 'niche' | 'product' | 'angle' | 'account' | 'campaign';

const GROUPS: Record<GroupBy, { key: string; label: string }> = {
  niche: { key: `COALESCE(n.id::text, 'unassigned')`, label: `COALESCE(n.name, 'Unassigned')` },
  product: { key: 'p.id::text', label: 'p.title' },
  angle: { key: 'ci.angle', label: 'ci.angle' },
  account: { key: 'a.id::text', label: `COALESCE(a.display_name, a.id::text)` },
  campaign: { key: `COALESCE(c.id::text, 'none')`, label: `COALESCE(c.name, 'No campaign')` },
};

const money = (value: string | null) => (value === null ? null : Number(value).toFixed(2));
const ratio = (numerator: string | null, denominator: string | null) =>
  numerator !== null && denominator !== null && Number(denominator) > 0
    ? Math.round((Number(numerator) / Number(denominator)) * 1e6) / 1e6
    : null;
const count = (value: string | null) => (value === null ? null : Number(value));

interface Row {
  key: string;
  label: string;
  attribution_window: string;
  metric_window: string;
  sample_size: string;
  views: string | null;
  product_clicks: string | null;
  attributed_orders: string | null;
  estimated_commission: string | null;
  settled_commission: string | null;
  ctr_clicks: string | null;
  ctr_views: string | null;
  cvr_orders: string | null;
  cvr_clicks: string | null;
  epc_commission: string | null;
  epc_clicks: string | null;
}

/**
 * Derived metrics per group, never mixing attribution or metric windows. Each publication
 * contributes its latest snapshot in the period per window. Ratios use only snapshots that report
 * both numerator and denominator, and are null when the denominator is zero or unknown.
 *
 * Totals carry the market-level net contribution: settled commission from commission statements
 * (status settled or paid) minus operating costs in the period. Costs are not attributable to
 * niches or products, so rows carry no net contribution. It is null when settled commission is
 * unknown or a cost has no amount in the market currency.
 */
export async function summarizeAnalytics(
  db: Queryable,
  query: { market: MarketCode; from: string; to: string; groupBy: GroupBy },
) {
  if (query.to < query.from) throw invalid('INVALID_PERIOD', '`to` must not precede `from`.');
  const market = await findMarket(db, query.market);
  const group = GROUPS[query.groupBy];
  const { rows } = await db.query<Row>(
    `WITH latest AS (
       SELECT DISTINCT ON (s.publication_id, s.metric_window, COALESCE(s.attribution_window, 'unspecified')) s.*
         FROM analytics_snapshots s
        WHERE s.market_id = $1 AND s.observed_at >= $2::date AND s.observed_at < ($3::date + 1)
        ORDER BY s.publication_id, s.metric_window, COALESCE(s.attribution_window, 'unspecified'), s.observed_at DESC
     )
     SELECT ${group.key} AS key, ${group.label} AS label,
            COALESCE(l.attribution_window, 'unspecified') AS attribution_window, l.metric_window,
            count(DISTINCT l.publication_id) AS sample_size,
            sum(l.views) AS views, sum(l.product_clicks) AS product_clicks, sum(l.attributed_orders) AS attributed_orders,
            sum(l.estimated_commission) AS estimated_commission, sum(l.settled_commission) AS settled_commission,
            sum(l.product_clicks) FILTER (WHERE l.views IS NOT NULL AND l.product_clicks IS NOT NULL) AS ctr_clicks,
            sum(l.views) FILTER (WHERE l.views IS NOT NULL AND l.product_clicks IS NOT NULL) AS ctr_views,
            sum(l.attributed_orders) FILTER (WHERE l.product_clicks IS NOT NULL AND l.attributed_orders IS NOT NULL) AS cvr_orders,
            sum(l.product_clicks) FILTER (WHERE l.product_clicks IS NOT NULL AND l.attributed_orders IS NOT NULL) AS cvr_clicks,
            sum(l.estimated_commission) FILTER (WHERE l.product_clicks IS NOT NULL AND l.estimated_commission IS NOT NULL) AS epc_commission,
            sum(l.product_clicks) FILTER (WHERE l.product_clicks IS NOT NULL AND l.estimated_commission IS NOT NULL) AS epc_clicks
       FROM latest l
       JOIN publications pub ON pub.id = l.publication_id
       JOIN accounts a ON a.id = pub.account_id
       JOIN videos v ON v.id = pub.video_id
       JOIN content_ideas ci ON ci.id = v.content_idea_id
       JOIN products p ON p.id = ci.product_id
       LEFT JOIN niches n ON n.id = p.niche_id
       LEFT JOIN campaigns c ON c.id = ci.campaign_id
      GROUP BY 1, 2, 3, 4
      ORDER BY 3, 4, sum(l.estimated_commission) DESC NULLS LAST, 1`,
    [market.id, query.from, query.to],
  );

  const totals = await marketTotals(db, market.id, market.currency, query.from, query.to);
  return {
    market: query.market,
    currency: market.currency,
    from: query.from,
    to: query.to,
    groupBy: query.groupBy,
    rows: rows.map((r) => ({
      key: r.key,
      label: r.label,
      attributionWindow: r.attribution_window,
      metricWindow: r.metric_window,
      sampleSize: Number(r.sample_size),
      views: count(r.views),
      productClicks: count(r.product_clicks),
      attributedOrders: count(r.attributed_orders),
      estimatedCommission: money(r.estimated_commission),
      settledCommission: money(r.settled_commission),
      ctr: ratio(r.ctr_clicks, r.ctr_views),
      cvr: ratio(r.cvr_orders, r.cvr_clicks),
      epc:
        r.epc_commission !== null && r.epc_clicks !== null && Number(r.epc_clicks) > 0
          ? (Number(r.epc_commission) / Number(r.epc_clicks)).toFixed(2)
          : null,
      operatingCost: null,
      netContribution: null,
    })),
    totals,
  };
}

async function marketTotals(
  db: Queryable,
  marketId: string,
  currency: string,
  from: string,
  to: string,
) {
  const { rows: settled } = await db.query<{ settled: string | null; statements: string }>(
    `SELECT sum(net_commission) AS settled, count(*) AS statements FROM (
       SELECT DISTINCT ON (account_id, provider, period_start, period_end) *
         FROM commission_statements
        WHERE market_id = $1 AND period_start >= $2::date AND period_end <= $3::date
        ORDER BY account_id, provider, period_start, period_end, observed_at DESC
     ) latest WHERE status IN ('settled', 'paid')`,
    [marketId, from, to],
  );
  const { rows: costs } = await db.query<{ total: string | null; unconverted: string }>(
    `SELECT sum(COALESCE(amount_market_currency, CASE WHEN currency = $4 THEN amount END)) AS total,
            count(*) FILTER (WHERE amount_market_currency IS NULL AND currency <> $4) AS unconverted
       FROM operating_costs
      WHERE market_id = $1 AND period_end >= $2::date AND period_start <= $3::date`,
    [marketId, from, to, currency],
  );
  const settledCommission =
    Number(settled[0]?.statements ?? 0) > 0 ? money(settled[0]?.settled ?? null) : null;
  const unconverted = Number(costs[0]?.unconverted ?? 0);
  const operatingCost = money(costs[0]?.total ?? null) ?? '0.00';
  const notes: string[] = [];
  if (settledCommission === null)
    notes.push('No settled commission statements cover this period; net contribution is unknown.');
  if (unconverted > 0)
    notes.push(
      `${unconverted} cost(s) have no amount in ${currency}; net contribution is unknown.`,
    );
  notes.push('Costs that span the period boundary are counted in full.');
  return {
    settledCommission,
    operatingCost,
    netContribution:
      settledCommission !== null && unconverted === 0
        ? (Number(settledCommission) - Number(operatingCost)).toFixed(2)
        : null,
    notes,
  };
}
