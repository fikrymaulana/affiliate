import type { z } from 'zod';
import type {
  AgentRun,
  AgentRunInput,
  ErrorBody,
  ExceptionUpdate,
  MarketCode,
} from '@autopilot/contracts';
import {
  getEffectiveSwitches,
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
import { enqueueEvent } from './outbox.js';
import {
  conflict,
  findMarket,
  forbidden,
  invalid,
  iso,
  isoRequired,
  notFound,
  type DomainContext,
} from './shared.js';

// ---- agent runs ----------------------------------------------------------------------------

interface RunRow extends KeysetRow {
  agent_name: string;
  workflow_name: AgentRun['workflow'];
  market: MarketCode | null;
  status: AgentRun['status'];
  trigger_type: AgentRun['triggerType'];
  trace_id: string;
  job_id: string | null;
  input: Record<string, unknown>;
  output: Record<string, unknown>;
  error: ErrorBody | null;
  created_at: Date;
  started_at: Date | null;
  completed_at: Date | null;
}

const toRun = (r: RunRow): AgentRun => ({
  id: r.id,
  agentName: r.agent_name,
  workflow: r.workflow_name,
  market: r.market,
  status: r.status,
  triggerType: r.trigger_type,
  traceId: r.trace_id,
  jobId: r.job_id,
  error: r.error,
  createdAt: isoRequired(r.created_at),
  startedAt: iso(r.started_at),
  completedAt: iso(r.completed_at),
});

const RUN_KEYSET = { sort: 'r.created_at', sortType: 'timestamptz', id: 'r.id' } as const;
const RUN_SELECT = `SELECT r.*, m.code AS market, ${sortKey(RUN_KEYSET)} FROM agent_runs r LEFT JOIN markets m ON m.id = r.market_id`;

/**
 * Workflows a worker can execute, and the phase that adds the others. Starting one that has not
 * shipped is refused instead of queueing a run nothing will pick up.
 */
export const WORKFLOW_AVAILABILITY: Record<AgentRun['workflow'], true | string> = {
  'product-discovery': true,
  'product-scoring': true,
  'campaign-planning': true,
  'content-generation': true,
  'content-render': true,
  'compliance-check': true,
  'content-production': true,
  'publication-execute': true,
  'publication-reconcile': true,
  'publication-monitor': true,
  'analytics-ingestion': true,
  'optimization-report': true,
  'report-generation': true,
  'creative-generation': true,
};

/** Queue event that asks a worker to execute an agent run. */
export const AGENT_RUN_REQUESTED = 'agent_run.requested';

export async function listRuns(
  db: Queryable,
  query: {
    market?: MarketCode | undefined;
    workflow?: AgentRun['workflow'] | undefined;
    status?: AgentRun['status'] | undefined;
  },
  page: PageRequest,
): Promise<Page<AgentRun>> {
  const filter = new SqlFilter()
    .whereIf(query.market, 'm.code = ?')
    .whereIf(query.workflow, 'r.workflow_name = ?')
    .whereIf(query.status, 'r.status = ?');
  const tail = keyset(filter, page, RUN_KEYSET);
  const { rows } = await db.query<RunRow>(`${RUN_SELECT} ${filter.toSql()} ${tail}`, filter.params);
  return toPage(rows, page, toRun);
}

export async function getRun(db: Queryable, id: string) {
  const { rows } = await db.query<RunRow>(`${RUN_SELECT} WHERE r.id = $1`, [id]);
  const row = rows[0];
  if (!row) throw notFound('Agent run');
  const { rows: actions } = await db.query<{
    id: string;
    action_name: string;
    resource_type: string | null;
    resource_id: string | null;
    status: 'started' | 'succeeded' | 'failed' | 'skipped';
    started_at: Date;
    completed_at: Date | null;
  }>('SELECT * FROM agent_actions WHERE agent_run_id = $1 ORDER BY started_at, id', [id]);
  return {
    ...toRun(row),
    input: row.input,
    output: row.output,
    actions: actions.map((a) => ({
      id: a.id,
      actionName: a.action_name,
      resourceType: a.resource_type,
      resourceId: a.resource_id,
      status: a.status,
      startedAt: isoRequired(a.started_at),
      completedAt: iso(a.completed_at),
    })),
  };
}

/**
 * Creates a queued run and, in the same transaction, the outbox event that hands it to a worker.
 * Refused while jobs are paused for the market.
 */
/**
 * Workflows that act on one resource are started only through their endpoint, which validates
 * the resource and records the request (the publishing gate, report rows, approval checks).
 */
export const ENDPOINT_ONLY: Partial<Record<AgentRun['workflow'], string>> = {
  'product-scoring': 'POST /products/{productId}/score',
  'campaign-planning': 'POST /campaigns/{campaignId}/plan',
  'content-render': 'POST /content/{contentId}/render',
  'compliance-check': 'POST /content/{contentId}/compliance',
  'publication-execute': 'POST /publications/{publicationId}/execute',
  'publication-reconcile': 'POST /publications/{publicationId}/reconcile',
  'report-generation': 'POST /reports',
  'optimization-report': 'POST /reports',
  'creative-generation': 'POST /creative/projects/{projectId}/generate',
};

/** `POST /agent/runs`: starts a market-level workflow on request. */
export async function requestRun(ctx: DomainContext, input: z.infer<typeof AgentRunInput>) {
  const endpoint = ENDPOINT_ONLY[input.workflow];
  if (endpoint) {
    throw conflict('WORKFLOW_HAS_ENDPOINT', `Start ${input.workflow} with ${endpoint}.`, {
      endpoint,
    });
  }
  return startRun(ctx, input);
}

export async function startRun(
  ctx: DomainContext,
  input: z.infer<typeof AgentRunInput>,
): Promise<AgentRun> {
  return withTransaction(ctx.pool, async (tx) => {
    const availability = WORKFLOW_AVAILABILITY[input.workflow];
    if (availability !== true) {
      throw conflict(
        'WORKFLOW_NOT_AVAILABLE',
        `Workflow ${input.workflow} is not available yet (${availability}).`,
      );
    }
    const market = await findMarket(tx, input.market);
    if (!market.isActive) throw conflict('MARKET_INACTIVE', `Market ${market.code} is not active.`);
    const switches = await getEffectiveSwitches(tx, { marketId: market.id });
    if (!switches.jobsEnabled) {
      throw forbidden(
        'JOBS_PAUSED',
        `Jobs are paused for market ${market.code} by a control switch.`,
      );
    }
    const { rows } = await tx.query<{ id: string; trace_id: string }>(
      `INSERT INTO agent_runs (agent_name, workflow_name, market_id, trigger_type, input, created_by)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING id, trace_id`,
      [
        ctx.actor.name,
        input.workflow,
        market.id,
        ctx.actor.type === 'automation' ? 'scheduled' : 'manual',
        input.input,
        ctx.actor.name,
      ],
    );
    const run = rows[0] as { id: string; trace_id: string };
    const eventId = await enqueueEvent(tx, {
      aggregateType: 'agent_run',
      aggregateId: run.id,
      eventType: AGENT_RUN_REQUESTED,
      payload: {
        runId: run.id,
        workflow: input.workflow,
        marketId: market.id,
        traceId: run.trace_id,
      },
    });
    await tx.query('UPDATE agent_runs SET job_id = $2 WHERE id = $1', [run.id, eventId]);
    await recordAudit(tx, ctx, {
      action: 'agent_run.started',
      resourceType: 'agent_run',
      resourceId: run.id,
      marketId: market.id,
      details: { workflow: input.workflow },
    });
    const { rows: created } = await tx.query<RunRow>(`${RUN_SELECT} WHERE r.id = $1`, [run.id]);
    return toRun(created[0] as RunRow);
  });
}

// ---- reports (read) ------------------------------------------------------------------------

interface ReportRow extends KeysetRow {
  market: MarketCode | null;
  report_type:
    'daily_discovery' | 'daily_operations' | 'weekly_campaign' | 'weekly_optimization' | 'custom';
  period_start: string | null;
  period_end: string | null;
  window_start: Date | null;
  window_end: Date | null;
  status: 'queued' | 'generating' | 'ready' | 'failed';
  summary: string | null;
  content: Record<string, unknown>;
  agent_run_id: string | null;
  created_at: Date;
  completed_at: Date | null;
}

const toReport = (r: ReportRow) => ({
  id: r.id,
  type: r.report_type,
  market: r.market,
  periodStart: r.period_start,
  periodEnd: r.period_end,
  windowStart: iso(r.window_start),
  windowEnd: iso(r.window_end),
  status: r.status,
  summary: r.summary,
  content: r.content,
  runId: r.agent_run_id,
  createdAt: isoRequired(r.created_at),
  completedAt: iso(r.completed_at),
});

const REPORT_KEYSET = { sort: 'r.created_at', sortType: 'timestamptz', id: 'r.id' } as const;
const REPORT_SELECT = `SELECT r.*, m.code AS market, ${sortKey(REPORT_KEYSET)} FROM reports r LEFT JOIN markets m ON m.id = r.market_id`;

export async function listReports(
  db: Queryable,
  query: { market?: MarketCode | undefined; type?: ReportRow['report_type'] | undefined },
  page: PageRequest,
) {
  const filter = new SqlFilter()
    .whereIf(query.market, 'm.code = ?')
    .whereIf(query.type, 'r.report_type = ?');
  const tail = keyset(filter, page, REPORT_KEYSET);
  const { rows } = await db.query<ReportRow>(
    `${REPORT_SELECT} ${filter.toSql()} ${tail}`,
    filter.params,
  );
  return toPage(rows, page, toReport);
}

export async function getReport(db: Queryable, id: string) {
  const { rows } = await db.query<ReportRow>(`${REPORT_SELECT} WHERE r.id = $1`, [id]);
  if (!rows[0]) throw notFound('Report');
  return toReport(rows[0]);
}

// ---- exceptions ----------------------------------------------------------------------------

interface ExceptionRow extends KeysetRow {
  market: MarketCode | null;
  account_id: string | null;
  severity: 'info' | 'warning' | 'critical';
  category: string;
  title: string;
  details: Record<string, unknown>;
  resource_type: string | null;
  resource_id: string | null;
  status: 'open' | 'acknowledged' | 'resolved';
  trace_id: string | null;
  created_at: Date;
  acknowledged_at: Date | null;
  resolved_at: Date | null;
  resolved_by: string | null;
}

const toException = (r: ExceptionRow) => ({
  id: r.id,
  market: r.market,
  accountId: r.account_id,
  severity: r.severity,
  category: r.category,
  title: r.title,
  details: r.details,
  resourceType: r.resource_type,
  resourceId: r.resource_id,
  status: r.status,
  traceId: r.trace_id,
  createdAt: isoRequired(r.created_at),
  acknowledgedAt: iso(r.acknowledged_at),
  resolvedAt: iso(r.resolved_at),
  resolvedBy: r.resolved_by,
});

const EXCEPTION_KEYSET = { sort: 'e.created_at', sortType: 'timestamptz', id: 'e.id' } as const;
const EXCEPTION_SELECT = `SELECT e.*, m.code AS market, ${sortKey(EXCEPTION_KEYSET)} FROM exceptions e LEFT JOIN markets m ON m.id = e.market_id`;

export async function listExceptions(
  db: Queryable,
  query: {
    market?: MarketCode | undefined;
    status?: ExceptionRow['status'] | undefined;
    severity?: ExceptionRow['severity'] | undefined;
    createdAfter?: string | undefined;
  },
  page: PageRequest,
) {
  const filter = new SqlFilter()
    .whereIf(query.market, 'm.code = ?')
    .whereIf(query.status, 'e.status = ?')
    .whereIf(query.severity, 'e.severity = ?')
    // At the millisecond precision the API reports, so a returned createdAt works as a watermark.
    .whereIf(query.createdAfter, "date_trunc('milliseconds', e.created_at) > ?::timestamptz");
  const tail = keyset(filter, page, EXCEPTION_KEYSET);
  const { rows } = await db.query<ExceptionRow>(
    `${EXCEPTION_SELECT} ${filter.toSql()} ${tail}`,
    filter.params,
  );
  return toPage(rows, page, toException);
}

export interface NewException {
  marketId?: string | null;
  accountId?: string | null;
  severity: ExceptionRow['severity'];
  category: string;
  title: string;
  details?: Record<string, unknown>;
  resourceType?: string;
  resourceId?: string;
  traceId?: string;
}

/**
 * An automation (n8n) workflow failed outside the API: recorded as an `automation_failure`
 * exception so the owner sees it in reports, with the n8n execution for correlation.
 */
export async function recordAutomationFailure(
  ctx: DomainContext,
  input: {
    market?: MarketCode | undefined;
    severity: ExceptionRow['severity'];
    workflow: string;
    title: string;
    executionId?: string | undefined;
    executionUrl?: string | undefined;
    runId?: string | undefined;
    details?: Record<string, unknown> | undefined;
  },
) {
  return withTransaction(ctx.pool, async (tx) => {
    const market = input.market ? await findMarket(tx, input.market) : null;
    const id = await raiseException(tx, {
      marketId: market?.id ?? null,
      severity: input.severity,
      category: 'automation_failure',
      title: input.title,
      details: {
        ...input.details,
        workflow: input.workflow,
        executionId: input.executionId ?? null,
        executionUrl: input.executionUrl ?? null,
      },
      ...(input.runId ? { resourceType: 'agent_run', resourceId: input.runId } : {}),
      ...(ctx.traceId ? { traceId: ctx.traceId } : {}),
    });
    await recordAudit(tx, ctx, {
      action: 'automation.failed',
      resourceType: 'exception',
      resourceId: id,
      ...(market ? { marketId: market.id } : {}),
      details: { workflow: input.workflow, executionId: input.executionId ?? null },
    });
    const { rows } = await tx.query<ExceptionRow>(`${EXCEPTION_SELECT} WHERE e.id = $1`, [id]);
    return toException(rows[0] as ExceptionRow);
  });
}

/** Raises an exception for owner attention (workers use this from later phases). */
export async function raiseException(db: Queryable, exception: NewException): Promise<string> {
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO exceptions (market_id, account_id, severity, category, title, details, resource_type, resource_id, trace_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
    [
      exception.marketId ?? null,
      exception.accountId ?? null,
      exception.severity,
      exception.category,
      exception.title,
      exception.details ?? {},
      exception.resourceType ?? null,
      exception.resourceId ?? null,
      exception.traceId ?? null,
    ],
  );
  return (rows[0] as { id: string }).id;
}

const EXCEPTION_ORDER = { open: 0, acknowledged: 1, resolved: 2 } as const;

/** Moves an exception forward (open → acknowledged → resolved); it never reopens. */
export async function updateException(
  ctx: DomainContext,
  id: string,
  input: z.infer<typeof ExceptionUpdate>,
) {
  return withTransaction(ctx.pool, async (tx) => {
    const { rows: current } = await tx.query<ExceptionRow>(
      `${EXCEPTION_SELECT} WHERE e.id = $1 FOR UPDATE OF e`,
      [id],
    );
    const row = current[0];
    if (!row) throw notFound('Exception');
    if (EXCEPTION_ORDER[input.status] < EXCEPTION_ORDER[row.status]) {
      throw conflict(
        'INVALID_TRANSITION',
        `A ${row.status} exception cannot become ${input.status}.`,
      );
    }
    await tx.query(
      `UPDATE exceptions
          SET status = $2,
              acknowledged_at = COALESCE(acknowledged_at, now()),
              resolved_at = CASE WHEN $3 THEN COALESCE(resolved_at, now()) END,
              resolved_by = CASE WHEN $3 THEN $4 END,
              resolution_note = COALESCE($5, resolution_note)
        WHERE id = $1`,
      [id, input.status, input.status === 'resolved', ctx.actor.name, input.note ?? null],
    );
    await recordAudit(tx, ctx, {
      action: `exception.${input.status}`,
      resourceType: 'exception',
      resourceId: id,
      details: { note: input.note },
    });
    const { rows } = await tx.query<ExceptionRow>(`${EXCEPTION_SELECT} WHERE e.id = $1`, [id]);
    return toException(rows[0] as ExceptionRow);
  });
}

// ---- audit log (read) ----------------------------------------------------------------------

interface AuditRow extends KeysetRow {
  actor_type: 'owner' | 'reviewer' | 'automation' | 'operator_agent' | 'system' | 'provider';
  actor_id: string | null;
  action: string;
  resource_type: string;
  resource_id: string | null;
  market: MarketCode | null;
  trace_id: string | null;
  details: Record<string, unknown>;
  created_at: Date;
}

const AUDIT_KEYSET = { sort: 'a.created_at', sortType: 'timestamptz', id: 'a.id' } as const;

export async function listAuditLogs(
  db: Queryable,
  query: {
    resourceType?: string | undefined;
    resourceId?: string | undefined;
    since?: string | undefined;
  },
  page: PageRequest,
) {
  const filter = new SqlFilter()
    .whereIf(query.resourceType, 'a.resource_type = ?')
    .whereIf(query.resourceId, 'a.resource_id = ?')
    .whereIf(query.since, 'a.created_at >= ?::timestamptz');
  const tail = keyset(filter, page, AUDIT_KEYSET);
  const { rows } = await db.query<AuditRow>(
    `SELECT a.*, m.code AS market, ${sortKey(AUDIT_KEYSET)} FROM audit_logs a LEFT JOIN markets m ON m.id = a.market_id
      ${filter.toSql()} ${tail}`,
    filter.params,
  );
  return toPage(rows, page, (r) => ({
    id: r.id,
    actorType: r.actor_type,
    actorId: r.actor_id,
    action: r.action,
    resourceType: r.resource_type,
    resourceId: r.resource_id,
    market: r.market,
    traceId: r.trace_id,
    details: r.details,
    createdAt: isoRequired(r.created_at),
  }));
}

/** Queues scoring of one product; the score is computed by a worker. */
export async function requestProductScoring(
  ctx: DomainContext,
  productId: string,
  options: { modelVersion?: string | undefined; campaignId?: string | undefined },
) {
  const { rows } = await (ctx.pool as Queryable).query<{ market: MarketCode }>(
    'SELECT m.code AS market FROM products p JOIN markets m ON m.id = p.market_id WHERE p.id = $1',
    [productId],
  );
  if (!rows[0]) throw notFound('Product');
  const run = await startRun(ctx, {
    workflow: 'product-scoring',
    market: rows[0].market,
    input: { productIds: [productId], ...options },
  });
  return { jobId: run.jobId ?? run.id, status: 'queued' as const, runId: run.id };
}

/** Queues campaign planning; the proposals are written by a worker. */
export async function requestCampaignPlan(
  ctx: DomainContext,
  campaignId: string,
  options: Record<string, unknown>,
) {
  const { rows } = await (ctx.pool as Queryable).query<{ market: MarketCode }>(
    'SELECT m.code AS market FROM campaigns c JOIN markets m ON m.id = c.market_id WHERE c.id = $1',
    [campaignId],
  );
  if (!rows[0]) throw notFound('Campaign');
  const run = await startRun(ctx, {
    workflow: 'campaign-planning',
    market: rows[0].market,
    input: { campaignId, options },
  });
  return { jobId: run.jobId ?? run.id, status: 'queued' as const, runId: run.id };
}

async function contentForRun(ctx: DomainContext, contentId: string) {
  const { rows } = await (ctx.pool as Queryable).query<{ market: MarketCode; status: string }>(
    'SELECT m.code AS market, ci.status FROM content_ideas ci JOIN markets m ON m.id = ci.market_id WHERE ci.id = $1',
    [contentId],
  );
  if (!rows[0]) throw notFound('Content');
  return rows[0];
}

/** Queues rendering (then a compliance check) of approved content. */
export async function requestContentRender(
  ctx: DomainContext,
  contentId: string,
  options: { clipAssetId?: string | undefined } = {},
) {
  const content = await contentForRun(ctx, contentId);
  if (options.clipAssetId) await assertClipForContent(ctx.pool, contentId, options.clipAssetId);
  if (content.status !== 'approved' && content.status !== 'in_production') {
    throw conflict(
      'CONTENT_NOT_APPROVED',
      `Only approved content is rendered; this package is ${content.status}.`,
    );
  }
  const run = await startRun(ctx, {
    workflow: 'content-render',
    market: content.market,
    input: { contentId, ...(options.clipAssetId ? { clipAssetId: options.clipAssetId } : {}) },
  });
  return { jobId: run.jobId ?? run.id, status: 'queued' as const, runId: run.id };
}

/** Queues a compliance check of a package, optionally including one of its rendered videos. */
export async function requestComplianceCheck(
  ctx: DomainContext,
  contentId: string,
  videoId?: string,
) {
  const content = await contentForRun(ctx, contentId);
  const run = await startRun(ctx, {
    workflow: 'compliance-check',
    market: content.market,
    input: { contentId, ...(videoId ? { videoId } : {}) },
  });
  return { jobId: run.jobId ?? run.id, status: 'queued' as const, runId: run.id };
}

/**
 * A clip uploaded to the Creative Studio project that produced this package may stand in for the
 * rendered video. It must be a video and marked as a generated clip.
 */
export async function assertClipForContent(db: Queryable, contentId: string, assetId: string) {
  const { rows } = await db.query<{ kind: string; mime_type: string }>(
    `SELECT a.kind, a.mime_type FROM creative_assets a
       JOIN creative_projects p ON p.id = a.project_id
      WHERE a.id = $1 AND p.content_id = $2 AND a.removed_at IS NULL`,
    [assetId, contentId],
  );
  const asset = rows[0];
  if (!asset)
    throw invalid(
      'UNKNOWN_CLIP',
      'That clip does not belong to the project this package came from.',
    );
  if (asset.kind !== 'generated_clip' || !asset.mime_type.startsWith('video/'))
    throw invalid('NOT_A_CLIP', 'Only a file marked as a generated clip can be used as the video.');
}
