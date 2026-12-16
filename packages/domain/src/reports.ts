import type { MarketCode, PublishMode } from '@autopilot/contracts';
import { withTransaction, type Queryable } from '@autopilot/database';
import { summarizeAnalytics } from './analytics.js';
import { recordAudit } from './audit.js';
import { startRun } from './operations.js';
import { findMarket, invalid, notFound, type DomainContext } from './shared.js';

export type ReportType =
  'daily_discovery' | 'daily_operations' | 'weekly_campaign' | 'weekly_optimization';

/**
 * Report content is data, rendered as JSON or as an HTML page. Each section says what kind of
 * statement it holds, so a reader (the owner or an operator agent) can tell verified facts from
 * estimates, assumptions and recommendations. Columns marked `untrusted` hold seller-supplied text.
 */
export interface ReportSection {
  key: string;
  title: string;
  kind: 'facts' | 'estimates' | 'assumptions' | 'recommendations';
  note?: string;
  items?: string[];
  table?: ReportTable;
}

export interface ReportTable {
  columns: { key: string; label: string; untrusted?: boolean }[];
  rows: Record<string, string | number | null>[];
}

interface Built {
  summary: string;
  sections: ReportSection[];
}

export interface ReportContent {
  version: 1;
  generatedAt: string;
  sections: ReportSection[];
}

/** Weekly reports default to the 7 market-local calendar days ending yesterday. */
async function defaultPeriod(db: Queryable, market: MarketCode | undefined, type: ReportType) {
  const { rows } = await db.query<{ yesterday: string }>(
    `SELECT ((now() AT TIME ZONE COALESCE((SELECT timezone FROM markets WHERE code = $1), 'UTC'))::date - 1)::text AS yesterday`,
    [market ?? null],
  );
  const end = rows[0]?.yesterday ?? new Date().toISOString().slice(0, 10);
  const days = type.startsWith('weekly') ? 6 : 0;
  const start = new Date(Date.parse(`${end}T00:00:00Z`) - days * 86_400_000)
    .toISOString()
    .slice(0, 10);
  return { periodStart: start, periodEnd: end };
}

const WORKFLOW_FOR: Record<ReportType, 'optimization-report' | 'report-generation'> = {
  daily_discovery: 'report-generation',
  daily_operations: 'report-generation',
  weekly_campaign: 'report-generation',
  weekly_optimization: 'optimization-report',
};

/** Creates a queued report and the run that generates it. */
export async function requestReport(
  ctx: DomainContext,
  input: {
    type: ReportType | 'custom';
    market?: MarketCode | undefined;
    periodStart?: string | undefined;
    periodEnd?: string | undefined;
  },
) {
  if (input.type === 'custom') {
    throw invalid(
      'REPORT_NOT_GENERATED',
      'Custom reports are written by an operator, not generated.',
    );
  }
  const type = input.type;
  if (type !== 'daily_operations' && !input.market) {
    throw invalid('MARKET_REQUIRED', `A ${type} report is per market.`);
  }
  if ((input.periodStart === undefined) !== (input.periodEnd === undefined)) {
    throw invalid('INVALID_PERIOD', 'Give both periodStart and periodEnd, or neither.');
  }
  // A daily report without explicit dates covers the 24 hours before it was requested, so the
  // morning digest includes the run that just finished. Other periods are whole market-local days.
  const rolling = type.startsWith('daily') && input.periodStart === undefined;
  const period =
    input.periodStart && input.periodEnd
      ? { periodStart: input.periodStart, periodEnd: input.periodEnd }
      : rolling
        ? null
        : await defaultPeriod(ctx.pool, input.market, type);
  if (period && period.periodEnd < period.periodStart)
    throw invalid('INVALID_PERIOD', '`periodEnd` must not precede `periodStart`.');

  return withTransaction(ctx.pool, async (tx) => {
    const market = input.market ? await findMarket(tx, input.market) : null;
    const tz = `COALESCE((SELECT timezone FROM markets WHERE id = $1), 'UTC')`;
    const { rows } = await tx.query<{ id: string; period_start: string; period_end: string }>(
      period
        ? `INSERT INTO reports (market_id, report_type, period_start, period_end, window_start, window_end)
           VALUES ($1, $2, $3::date, $4::date, $3::date::timestamp AT TIME ZONE ${tz}, ($4::date + 1)::timestamp AT TIME ZONE ${tz})
           RETURNING id, period_start::text, period_end::text`
        : `INSERT INTO reports (market_id, report_type, period_start, period_end, window_start, window_end)
           VALUES ($1, $2, ((now() - interval '24 hours') AT TIME ZONE ${tz})::date, (now() AT TIME ZONE ${tz})::date,
                   now() - interval '24 hours', now())
           RETURNING id, period_start::text, period_end::text`,
      period
        ? [market?.id ?? null, type, period.periodStart, period.periodEnd]
        : [market?.id ?? null, type],
    );
    const reportId = (rows[0] as { id: string }).id;
    const run = await startRun(
      { ...ctx, pool: tx },
      {
        workflow: WORKFLOW_FOR[type],
        // Runs are per market; a cross-market operations report is attributed to ID by convention.
        market: input.market ?? 'ID',
        input: { reportId },
      },
    );
    await tx.query('UPDATE reports SET agent_run_id = $2 WHERE id = $1', [reportId, run.id]);
    await recordAudit(tx, ctx, {
      action: 'report.requested',
      resourceType: 'report',
      resourceId: reportId,
      ...(market ? { marketId: market.id } : {}),
      details: {
        type,
        periodStart: rows[0]?.period_start,
        periodEnd: rows[0]?.period_end,
        rolling,
      },
    });
    return { jobId: run.jobId ?? run.id, status: 'queued' as const, runId: run.id, reportId };
  });
}

interface ReportTarget {
  id: string;
  report_type: ReportType | 'custom';
  market: MarketCode | null;
  market_id: string | null;
  period_start: string;
  period_end: string;
  window_start: Date;
  window_end: Date;
}

export interface ReportSettings {
  /** PUBLISH_MODE of the environment, shown in the operations report. */
  environmentMode: PublishMode;
}

/** Generates a queued report. On failure the report is marked failed and the error rethrown. */
export async function generateReport(
  ctx: DomainContext,
  reportId: string,
  settings: ReportSettings,
) {
  const { rows } = await ctx.pool.query<ReportTarget>(
    `UPDATE reports r SET status = 'generating'
       FROM (SELECT r2.id, m.code AS market, COALESCE(m.timezone, 'UTC') AS tz FROM reports r2
               LEFT JOIN markets m ON m.id = r2.market_id WHERE r2.id = $1) t
      WHERE r.id = t.id
      RETURNING r.id, r.report_type, t.market, r.market_id, r.period_start::text, r.period_end::text,
                COALESCE(r.window_start, r.period_start::timestamp AT TIME ZONE t.tz) AS window_start,
                COALESCE(r.window_end, (r.period_end + 1)::timestamp AT TIME ZONE t.tz) AS window_end`,
    [reportId],
  );
  const target = rows[0];
  if (!target) throw notFound('Report');
  try {
    const { summary, sections } = await build(ctx.pool, target, settings);
    const content: ReportContent = { version: 1, generatedAt: new Date().toISOString(), sections };
    await ctx.pool.query(
      `UPDATE reports SET status = 'ready', summary = $2, content = $3, completed_at = now() WHERE id = $1`,
      [reportId, summary, content],
    );
    return { reportId, summary, sections: sections.length };
  } catch (error) {
    await ctx.pool.query(
      `UPDATE reports SET status = 'failed', summary = $2, completed_at = now() WHERE id = $1`,
      [reportId, `Generation failed: ${error instanceof Error ? error.message : String(error)}`],
    );
    throw error;
  }
}

function build(db: Queryable, r: ReportTarget, settings: ReportSettings): Promise<Built> {
  switch (r.report_type) {
    case 'daily_discovery':
      return dailyDiscovery(db, r);
    case 'daily_operations':
      return dailyOperations(db, r, settings);
    case 'weekly_campaign':
      return weeklyCampaign(db, r);
    case 'weekly_optimization':
      return weeklyOptimization(db, r);
    default:
      throw invalid('REPORT_NOT_GENERATED', `A ${r.report_type} report cannot be generated.`);
  }
}

const iso = (d: Date | null) => (d ? d.toISOString() : null);
/** The report's window: $2 and $3 are its start and end instants. */
const PERIOD = '$2::timestamptz';
const PERIOD_END = '$3::timestamptz';

async function dailyDiscovery(db: Queryable, r: ReportTarget): Promise<Built> {
  const params = [r.market_id, r.window_start, r.window_end];
  const { rows: observed } = await db.query<{ products: number; observations: number }>(
    `SELECT count(DISTINCT product_id)::int AS products, count(*)::int AS observations FROM product_observations
      WHERE market_id = $1 AND observed_at >= ${PERIOD} AND observed_at < ${PERIOD_END}`,
    params,
  );
  const { rows: shortlist } = await db.query<{
    title: string;
    price: string | null;
    currency: string;
    total_score: string;
    confidence: string;
    as_of: Date | null;
    eligibility_status: string;
    selection: string | null;
  }>(
    `SELECT p.title, p.current_price AS price, p.currency, s.total_score, s.confidence, s.as_of, p.eligibility_status,
            (SELECT cp.status FROM campaign_products cp WHERE cp.product_id = p.id ORDER BY cp.updated_at DESC LIMIT 1) AS selection
       FROM products p
       JOIN LATERAL (SELECT * FROM product_scores ps WHERE ps.product_id = p.id ORDER BY ps.scored_at DESC LIMIT 1) s ON true
      WHERE p.market_id = $1 AND p.lifecycle_status NOT IN ('rejected', 'archived', 'paused')
      ORDER BY s.total_score DESC, s.confidence DESC, p.id LIMIT 20`,
    [r.market_id],
  );
  const proposed = shortlist.filter((p) => p.selection === 'proposed').length;
  const facts = observed[0] ?? { products: 0, observations: 0 };
  return {
    summary: `${facts.observations} observation(s) of ${facts.products} product(s); ${shortlist.length} scored product(s) on the shortlist, ${proposed} proposed for selection.`,
    sections: [
      {
        key: 'observed',
        title: 'Observed in the period',
        kind: 'facts',
        items: [`${facts.observations} observation(s) recorded for ${facts.products} product(s).`],
      },
      {
        key: 'shortlist',
        title: 'Top scored products',
        kind: 'estimates',
        note: 'Scores are estimates from scoring model v1 over recorded evidence; see the as-of time for freshness.',
        table: {
          columns: [
            { key: 'title', label: 'Product', untrusted: true },
            { key: 'price', label: 'Price' },
            { key: 'score', label: 'Score' },
            { key: 'confidence', label: 'Confidence' },
            { key: 'asOf', label: 'Evidence as of' },
            { key: 'eligibility', label: 'Eligibility' },
            { key: 'selection', label: 'Campaign status' },
          ],
          rows: shortlist.map((p) => ({
            title: p.title,
            price: p.price === null ? null : `${p.price} ${p.currency}`,
            score: Number(p.total_score),
            confidence: Number(p.confidence),
            asOf: iso(p.as_of),
            eligibility: p.eligibility_status,
            selection: p.selection,
          })),
        },
      },
      {
        key: 'assumptions',
        title: 'Assumptions',
        kind: 'assumptions',
        items: [
          'Demonstration and competition are unknown to scoring v1 and count as 0, so confidence is at most 70.',
          'Stale evidence (older than the market freshness window) halves confidence.',
        ],
      },
      {
        key: 'next',
        title: 'Recommended next steps',
        kind: 'recommendations',
        items:
          proposed > 0
            ? [`Review the ${proposed} proposed product(s) and select or exclude them.`]
            : ['No products await selection.'],
      },
    ],
  };
}

async function dailyOperations(
  db: Queryable,
  r: ReportTarget,
  settings: ReportSettings,
): Promise<Built> {
  const params = [r.market_id, r.window_start, r.window_end];
  const marketFilter = (alias: string) => `($1::uuid IS NULL OR ${alias}.market_id = $1)`;
  const { rows: runs } = await db.query<{ workflow_name: string; status: string; n: number }>(
    `SELECT workflow_name, status, count(*)::int AS n FROM agent_runs r
      WHERE ${marketFilter('r')} AND created_at >= ${PERIOD} AND created_at < ${PERIOD_END}
      GROUP BY 1, 2 ORDER BY 1, 2`,
    params,
  );
  const { rows: failed } = await db.query<{
    workflow_name: string;
    error: { code?: string; message?: string } | null;
    trace_id: string;
    created_at: Date;
  }>(
    `SELECT workflow_name, error, trace_id, created_at FROM agent_runs r
      WHERE ${marketFilter('r')} AND status IN ('failed', 'dead_lettered') AND created_at >= ${PERIOD} AND created_at < ${PERIOD_END}
      ORDER BY created_at DESC LIMIT 20`,
    params,
  );
  const { rows: exceptions } = await db.query<{
    severity: string;
    category: string;
    title: string;
    created_at: Date;
  }>(
    `SELECT severity, category, title, created_at FROM exceptions e WHERE ${marketFilter('e')} AND status = 'open'
      ORDER BY CASE severity WHEN 'critical' THEN 0 WHEN 'warning' THEN 1 ELSE 2 END, created_at DESC LIMIT 25`,
    [r.market_id],
  );
  const { rows: publications } = await db.query<{
    status: string;
    market: string;
    scheduled_at: Date | null;
    status_reason: string | null;
    id: string;
  }>(
    `SELECT p.id, p.status, m.code AS market, p.scheduled_at, p.status_reason FROM publications p JOIN markets m ON m.id = p.market_id
      WHERE ${marketFilter('p')} AND p.status IN ('blocked', 'reconciling', 'awaiting_creator_action', 'failed')
      ORDER BY p.status, p.scheduled_at NULLS LAST LIMIT 50`,
    [r.market_id],
  );
  const { rows: capabilities } = await db.query<{
    provider: string;
    capability: string;
    status: string;
    scope: string;
    checked_at: Date;
  }>(
    `SELECT c.provider, c.capability, c.status, COALESCE(a.display_name, a.id::text, m.code, 'all markets') AS scope, c.checked_at
       FROM provider_capabilities c LEFT JOIN accounts a ON a.id = c.account_id LEFT JOIN markets m ON m.id = c.market_id
      WHERE ($1::uuid IS NULL OR c.market_id IS NULL OR c.market_id = $1 OR a.market_id = $1)
      ORDER BY c.provider, c.capability, scope`,
    [r.market_id],
  );
  const { rows: switches } = await db.query<{
    scope: string;
    target: string | null;
    jobs_enabled: boolean;
    publishing_enabled: boolean;
  }>(
    `SELECT s.scope, COALESCE(m.code, s.account_id::text) AS target, s.jobs_enabled, s.publishing_enabled
       FROM control_switches s LEFT JOIN markets m ON m.id = s.market_id
      WHERE s.scope = 'global' OR $1::uuid IS NULL OR s.market_id = $1
      ORDER BY s.scope, target`,
    [r.market_id],
  );

  const count = (status: string) => publications.filter((p) => p.status === status).length;
  const critical = exceptions.filter((e) => e.severity === 'critical').length;
  const recommendations: string[] = [];
  if (count('awaiting_creator_action'))
    recommendations.push(
      `Finish ${count('awaiting_creator_action')} draft(s) in the TikTok app, then record the creator action.`,
    );
  if (count('blocked'))
    recommendations.push(
      `Resolve the gate reasons on ${count('blocked')} blocked publication(s), then request execution again.`,
    );
  if (count('reconciling'))
    recommendations.push(
      `${count('reconciling')} publication(s) are being reconciled; do not repost them manually.`,
    );
  if (critical) recommendations.push(`Acknowledge ${critical} critical exception(s).`);
  if (failed.length)
    recommendations.push(`Check ${failed.length} failed run(s) by trace id in the worker log.`);
  if (!recommendations.length) recommendations.push('Nothing needs attention.');

  return {
    summary: `${runs.reduce((n, x) => n + x.n, 0)} run(s), ${failed.length} failed; ${exceptions.length} open exception(s) (${critical} critical); ${count('blocked')} blocked, ${count('awaiting_creator_action')} awaiting the creator.`,
    sections: [
      {
        key: 'mode',
        title: 'Publishing controls',
        kind: 'facts',
        note: `Environment publishing mode: ${settings.environmentMode}. The effective mode is the most restrictive of this, the switches, the account mode and verified capabilities.`,
        table: {
          columns: [
            { key: 'scope', label: 'Scope' },
            { key: 'target', label: 'Target' },
            { key: 'jobs', label: 'Jobs' },
            { key: 'publishing', label: 'Publishing' },
          ],
          rows: switches.map((s) => ({
            scope: s.scope,
            target: s.target,
            jobs: s.jobs_enabled ? 'on' : 'off',
            publishing: s.publishing_enabled ? 'on' : 'off',
          })),
        },
      },
      {
        key: 'runs',
        title: 'Runs in the period',
        kind: 'facts',
        table: {
          columns: [
            { key: 'workflow', label: 'Workflow' },
            { key: 'status', label: 'Status' },
            { key: 'count', label: 'Runs' },
          ],
          rows: runs.map((x) => ({ workflow: x.workflow_name, status: x.status, count: x.n })),
        },
      },
      {
        key: 'failed_runs',
        title: 'Failed runs',
        kind: 'facts',
        table: {
          columns: [
            { key: 'workflow', label: 'Workflow' },
            { key: 'error', label: 'Error' },
            { key: 'traceId', label: 'Trace id' },
            { key: 'at', label: 'Created' },
          ],
          rows: failed.map((f) => ({
            workflow: f.workflow_name,
            error: f.error?.message ?? f.error?.code ?? null,
            traceId: f.trace_id,
            at: iso(f.created_at),
          })),
        },
      },
      {
        key: 'publications',
        title: 'Publications needing attention',
        kind: 'facts',
        table: {
          columns: [
            { key: 'market', label: 'Market' },
            { key: 'status', label: 'Status' },
            { key: 'scheduledAt', label: 'Scheduled' },
            { key: 'reason', label: 'Reason' },
            { key: 'id', label: 'Publication' },
          ],
          rows: publications.map((p) => ({
            market: p.market,
            status: p.status,
            scheduledAt: iso(p.scheduled_at),
            reason: p.status_reason,
            id: p.id,
          })),
        },
      },
      {
        key: 'exceptions',
        title: 'Open exceptions',
        kind: 'facts',
        table: {
          columns: [
            { key: 'severity', label: 'Severity' },
            { key: 'category', label: 'Category' },
            { key: 'title', label: 'Title', untrusted: true },
            { key: 'at', label: 'Raised' },
          ],
          rows: exceptions.map((e) => ({
            severity: e.severity,
            category: e.category,
            title: e.title,
            at: iso(e.created_at),
          })),
        },
      },
      {
        key: 'capabilities',
        title: 'Capability matrix',
        kind: 'facts',
        note: 'Only `available` capabilities are used. Declared real-provider capabilities stay unverified until verification-record.md says otherwise.',
        table: {
          columns: [
            { key: 'provider', label: 'Provider' },
            { key: 'capability', label: 'Capability' },
            { key: 'scope', label: 'Scope' },
            { key: 'status', label: 'Status' },
            { key: 'checkedAt', label: 'Checked' },
          ],
          rows: capabilities.map((c) => ({
            provider: c.provider,
            capability: c.capability,
            scope: c.scope,
            status: c.status,
            checkedAt: iso(c.checked_at),
          })),
        },
      },
      {
        key: 'next',
        title: 'Recommended next steps',
        kind: 'recommendations',
        items: recommendations,
      },
    ],
  };
}

async function weeklyCampaign(db: Queryable, r: ReportTarget): Promise<Built> {
  const { rows: campaigns } = await db.query<{
    id: string;
    name: string;
    status: string;
    start_date: string | null;
    end_date: string | null;
    proposed: number;
    selected: number;
    content: number;
    ready: number;
  }>(
    `SELECT c.id, c.name, c.status, c.start_date::text, c.end_date::text,
            (SELECT count(*)::int FROM campaign_products cp WHERE cp.campaign_id = c.id AND cp.status = 'proposed') AS proposed,
            (SELECT count(*)::int FROM campaign_products cp WHERE cp.campaign_id = c.id AND cp.status = 'selected') AS selected,
            (SELECT count(*)::int FROM content_ideas ci WHERE ci.campaign_id = c.id) AS content,
            (SELECT count(*)::int FROM content_ideas ci WHERE ci.campaign_id = c.id AND ci.status = 'ready') AS ready
       FROM campaigns c
      WHERE c.market_id = $1 AND c.status NOT IN ('completed', 'cancelled')
         OR (c.market_id = $1 AND c.updated_at >= $2::date)
      ORDER BY c.start_date NULLS LAST, c.name LIMIT 30`,
    [r.market_id, r.period_start],
  );
  const recommendations = campaigns.flatMap((c) => {
    const out: string[] = [];
    if (c.status === 'draft' && c.selected === 0)
      out.push(`"${c.name}": no products selected yet; it should not be activated.`);
    if (c.proposed > 0) out.push(`"${c.name}": review ${c.proposed} proposed product(s).`);
    if (c.status === 'active' && c.ready === 0)
      out.push(`"${c.name}" is active with no ready content.`);
    return out;
  });
  return {
    summary: `${campaigns.length} current campaign(s); ${campaigns.reduce((n, c) => n + c.selected, 0)} selected product(s), ${campaigns.reduce((n, c) => n + c.ready, 0)} ready content package(s).`,
    sections: [
      {
        key: 'campaigns',
        title: 'Campaigns',
        kind: 'facts',
        table: {
          columns: [
            { key: 'name', label: 'Campaign' },
            { key: 'status', label: 'Status' },
            { key: 'period', label: 'Period' },
            { key: 'proposed', label: 'Proposed' },
            { key: 'selected', label: 'Selected' },
            { key: 'content', label: 'Content' },
            { key: 'ready', label: 'Ready' },
          ],
          rows: campaigns.map((c) => ({
            name: c.name,
            status: c.status,
            period: `${c.start_date ?? '?'} – ${c.end_date ?? '?'}`,
            proposed: c.proposed,
            selected: c.selected,
            content: c.content,
            ready: c.ready,
          })),
        },
      },
      {
        key: 'next',
        title: 'Recommended next steps',
        kind: 'recommendations',
        items: recommendations.length ? recommendations : ['No campaign needs attention.'],
      },
    ],
  };
}

/** A group is a candidate winner only with enough independent posts and clicks behind it. */
export const WINNER_MIN_PUBLICATIONS = 3;
export const WINNER_MIN_CLICKS = 100;

async function weeklyOptimization(db: Queryable, r: ReportTarget): Promise<Built> {
  const market = r.market as MarketCode;
  const query = { market, from: r.period_start, to: r.period_end };
  const [byNiche, byProduct, byAngle] = await Promise.all([
    summarizeAnalytics(db, { ...query, groupBy: 'niche' }),
    summarizeAnalytics(db, { ...query, groupBy: 'product' }),
    summarizeAnalytics(db, { ...query, groupBy: 'angle' }),
  ]);
  const table = (rows: typeof byNiche.rows, untrusted: boolean): ReportTable => ({
    columns: [
      { key: 'label', label: 'Group', untrusted },
      { key: 'window', label: 'Windows (metric / attribution)' },
      { key: 'posts', label: 'Posts' },
      { key: 'views', label: 'Views' },
      { key: 'clicks', label: 'Clicks' },
      { key: 'orders', label: 'Orders' },
      { key: 'ctr', label: 'CTR' },
      { key: 'cvr', label: 'CVR' },
      { key: 'epc', label: `EPC (${byNiche.currency})` },
      { key: 'commission', label: 'Est. commission' },
    ],
    rows: rows.map((x) => ({
      label: x.label ?? x.key,
      window: `${x.metricWindow} / ${x.attributionWindow}`,
      posts: x.sampleSize,
      views: x.views,
      clicks: x.productClicks,
      orders: x.attributedOrders,
      ctr: x.ctr,
      cvr: x.cvr,
      epc: x.epc,
      commission: x.estimatedCommission,
    })),
  });

  const eligible = (rows: typeof byAngle.rows) =>
    rows.filter(
      (x) =>
        x.sampleSize >= WINNER_MIN_PUBLICATIONS &&
        (x.productClicks ?? 0) >= WINNER_MIN_CLICKS &&
        x.epc !== null,
    );
  const recommendations: string[] = [];
  for (const [name, rows] of [
    ['angle', byAngle.rows],
    ['niche', byNiche.rows],
  ] as const) {
    const ranked = eligible(rows).sort((a, b) => Number(b.epc) - Number(a.epc));
    const best = ranked[0];
    if (best && ranked.length > 1) {
      recommendations.push(
        `Within ${best.metricWindow} / ${best.attributionWindow}, the ${name} "${best.label ?? best.key}" leads on EPC (${best.epc} ${byNiche.currency} over ${best.sampleSize} posts). Test it against the runner-up next week before shifting volume.`,
      );
    }
  }
  const posts = Math.max(0, ...byAngle.rows.map((x) => x.sampleSize));
  if (!recommendations.length) {
    recommendations.push(
      `Not enough data to name a winner (needs ≥${WINNER_MIN_PUBLICATIONS} posts and ≥${WINNER_MIN_CLICKS} clicks per group in the same windows; the largest group has ${posts} post(s)). Keep varying angles.`,
    );
  }

  const t = byNiche.totals;
  return {
    summary: `Net contribution ${t.netContribution === null ? 'unknown' : `${t.netContribution} ${byNiche.currency}`}; settled commission ${t.settledCommission ?? 'unknown'}, operating cost ${t.operatingCost}.`,
    sections: [
      {
        key: 'totals',
        title: 'Market totals',
        kind: 'facts',
        note: t.notes.join(' '),
        items: [
          `Settled commission (statements): ${t.settledCommission ?? 'unknown'} ${byNiche.currency}`,
          `Operating cost: ${t.operatingCost} ${byNiche.currency}`,
          `Net contribution: ${t.netContribution ?? 'unknown'}${t.netContribution === null ? '' : ` ${byNiche.currency}`}`,
        ],
      },
      {
        key: 'by_niche',
        title: 'By niche',
        kind: 'estimates',
        note: 'Platform-attributed metrics; rows never mix windows.',
        table: table(byNiche.rows, false),
      },
      { key: 'by_angle', title: 'By angle', kind: 'estimates', table: table(byAngle.rows, false) },
      {
        key: 'by_product',
        title: 'By product',
        kind: 'estimates',
        table: table(byProduct.rows, true),
      },
      {
        key: 'assumptions',
        title: 'Assumptions',
        kind: 'assumptions',
        items: [
          'Attributed orders and estimated commission come from the platform and may change until statements settle.',
          `A group needs ≥${WINNER_MIN_PUBLICATIONS} posts and ≥${WINNER_MIN_CLICKS} clicks before it is compared.`,
        ],
      },
      {
        key: 'next',
        title: 'Recommended experiments',
        kind: 'recommendations',
        items: recommendations,
      },
    ],
  };
}
