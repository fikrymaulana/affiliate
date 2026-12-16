import type { MarketCode, PublishMode } from '@autopilot/contracts';
import {
  getEffectiveSwitches,
  withTransaction,
  type PoolClient,
  type Queryable,
} from '@autopilot/database';
import { AppError } from '@autopilot/observability';
import { recordAudit } from './audit.js';
import { evaluateGate, SUBMITTABLE, type GateResult } from './gate.js';
import { raiseException, startRun } from './operations.js';
import { conflict, notFound, type DomainContext } from './shared.js';

export interface PublishingSettings {
  production: boolean;
  environmentMode: PublishMode;
  dailyCap: number;
  /** The publishing adapter for a platform, or null if none is configured. */
  resolveProvider(platform: string): { id: string; isMock: boolean } | null;
}

interface PublicationRow {
  id: string;
  status: string;
  market_id: string;
  market: MarketCode;
  account_id: string;
  video_id: string;
  provider: string;
  provider_publish_id: string | null;
  submitted_at: Date | null;
  creator_consent: unknown;
  idempotency_key: string;
  caption: string | null;
  publishing_mode: PublishMode;
  authorization_status: string;
  token_secret_ref: string | null;
  platform: string;
  render_status: string;
  sha256: string | null;
  storage_key: string | null;
  size_bytes: string | null;
  mime_type: string | null;
  content_id: string;
  content_caption: string | null;
  hashtags: string[];
  disclosure_text: string | null;
  ai_disclosure: { required?: boolean } | null;
}

async function loadPublication(db: Queryable, id: string, lock: boolean): Promise<PublicationRow> {
  const { rows } = await db.query<PublicationRow>(
    `SELECT pub.id, pub.status, pub.market_id, m.code AS market, pub.account_id, pub.video_id, pub.provider,
            pub.provider_publish_id, pub.submitted_at, pub.creator_consent, pub.idempotency_key, pub.caption,
            a.publishing_mode, a.authorization_status, a.token_secret_ref, a.platform,
            v.render_status, v.sha256, v.storage_key, v.size_bytes, v.mime_type,
            ci.id AS content_id, ci.caption AS content_caption, ci.hashtags, ci.disclosure_text, ci.ai_disclosure
       FROM publications pub
       JOIN markets m ON m.id = pub.market_id
       JOIN accounts a ON a.id = pub.account_id
       JOIN videos v ON v.id = pub.video_id
       JOIN content_ideas ci ON ci.id = v.content_idea_id
      WHERE pub.id = $1 ${lock ? 'FOR UPDATE OF pub' : ''}`,
    [id],
  );
  if (!rows[0]) throw notFound('Publication');
  return rows[0];
}

/** Gathers every gate input for a publication from current state, then evaluates the gate. */
export async function evaluatePublication(
  db: Queryable,
  publication: PublicationRow,
  settings: PublishingSettings,
): Promise<GateResult> {
  const provider = settings.resolveProvider(publication.platform);
  const switches = await getEffectiveSwitches(db, {
    marketId: publication.market_id,
    accountId: publication.account_id,
  });
  const { rows: caps } = await db.query<{ capability: string; status: string }>(
    `SELECT capability, status FROM provider_capabilities WHERE provider = $1 AND account_id = $2`,
    [provider?.id ?? '', publication.account_id],
  );
  const statusOf = (name: string) =>
    (caps.find((c) => c.capability === name)?.status ?? null) as GateResultCapability;
  const { rows: checks } = await db.query<{ result: 'pass' | 'fail' | 'review' }>(
    `SELECT result FROM compliance_checks WHERE content_idea_id = $1 AND video_sha256 = $2
      ORDER BY checked_at DESC, id DESC LIMIT 1`,
    [publication.content_id, publication.sha256 ?? ''],
  );
  const { rows: volume } = await db.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM publications
      WHERE account_id = $1 AND submitted_at > now() - interval '24 hours' AND id <> $2`,
    [publication.account_id, publication.id],
  );
  return evaluateGate({
    production: settings.production,
    environmentMode: settings.environmentMode,
    publishingSwitchOn: switches.publishingEnabled,
    publication: {
      status: publication.status,
      providerPublishId: publication.provider_publish_id,
      submittedAt: publication.submitted_at?.toISOString() ?? null,
      creatorConsent: publication.creator_consent,
    },
    account: {
      publishingMode: publication.publishing_mode,
      authorizationStatus: publication.authorization_status,
      hasCredentials: publication.token_secret_ref !== null,
    },
    provider,
    capabilities: {
      draftUpload: statusOf('publish.draft_upload'),
      directPost: statusOf('publish.direct'),
    },
    video: { rendered: publication.render_status === 'rendered', sha256: publication.sha256 },
    compliance: { result: checks[0]?.result ?? null },
    content: {
      aiLabelRequired: publication.ai_disclosure?.required === true,
      hasDisclosure: Boolean(publication.disclosure_text?.trim()),
    },
    rateLimit: { submittedLast24h: volume[0]?.n ?? 0, dailyCap: settings.dailyCap },
  });
}
type GateResultCapability = Parameters<typeof evaluateGate>[0]['capabilities']['draftUpload'];

const gateRecord = (gate: GateResult) => ({ ...gate, evaluatedAt: new Date().toISOString() });

async function block(
  tx: PoolClient,
  ctx: DomainContext,
  publication: PublicationRow,
  gate: GateResult,
): Promise<void> {
  await tx.query(
    `UPDATE publications SET status = 'blocked', gate_result = $2, status_reason = $3 WHERE id = $1`,
    [
      publication.id,
      gateRecord(gate),
      gate.reasons.map((r) => `${r.gate}: ${r.detail}`).join(' | '),
    ],
  );
  await recordAudit(tx, ctx, {
    action: 'publication.blocked',
    resourceType: 'publication',
    resourceId: publication.id,
    marketId: publication.market_id,
    details: { reasons: gate.reasons, effectiveMode: gate.effectiveMode },
  });
  await raiseException(tx, {
    marketId: publication.market_id,
    accountId: publication.account_id,
    severity: 'warning',
    category: 'publication_blocked',
    title: `Publication blocked: ${gate.reasons[0]?.detail ?? 'gate denied'}`,
    details: { reasons: gate.reasons },
    resourceType: 'publication',
    resourceId: publication.id,
  });
}

export class PublishingBlockedError extends AppError {
  constructor(gate: GateResult) {
    super('PUBLISHING_BLOCKED', 'One or more publishing gates deny execution.', {
      statusCode: 403,
      details: { evaluatedAt: new Date().toISOString() },
      extensions: { effectiveMode: gate.effectiveMode, reasons: gate.reasons },
    });
  }
}

/**
 * Requests execution of a publication. The gate is evaluated now: a denial blocks the publication
 * (with every reason recorded and audited) and throws PublishingBlockedError; otherwise the
 * publication becomes `ready` and a `publication-execute` run is queued.
 */
export async function requestExecution(
  ctx: DomainContext,
  publicationId: string,
  settings: PublishingSettings,
) {
  const result = await withTransaction(ctx.pool, async (tx) => {
    const publication = await loadPublication(tx, publicationId, true);
    if (!SUBMITTABLE.has(publication.status)) {
      throw conflict(
        'PUBLICATION_NOT_SUBMITTABLE',
        `A ${publication.status} publication cannot be executed again.`,
      );
    }
    const gate = await evaluatePublication(tx, publication, settings);
    if (!gate.allowed) {
      await block(tx, ctx, publication, gate);
      return { gate, run: null };
    }
    await tx.query(
      `UPDATE publications SET status = 'ready', gate_result = $2, status_reason = NULL WHERE id = $1`,
      [publication.id, gateRecord(gate)],
    );
    const run = await startRun(
      { ...ctx, pool: tx },
      {
        workflow: 'publication-execute',
        market: publication.market,
        input: { publicationId: publication.id },
      },
    );
    await recordAudit(tx, ctx, {
      action: 'publication.execution_requested',
      resourceType: 'publication',
      resourceId: publication.id,
      marketId: publication.market_id,
      details: { effectiveMode: gate.effectiveMode, notes: gate.notes, runId: run.id },
    });
    return { gate, run };
  });
  if (!result.run) throw new PublishingBlockedError(result.gate);
  return {
    jobId: result.run.jobId ?? result.run.id,
    status: 'queued' as const,
    runId: result.run.id,
  };
}

export interface Submission {
  publicationId: string;
  accountId: string;
  market: MarketCode;
  mode: 'draft' | 'direct';
  idempotencyKey: string;
  providerId: string;
  media: { storageKey: string; sha256: string; sizeBytes: number; mimeType: string };
  caption: string;
  /** Creator-confirmed settings for direct posts (privacy level, comments). */
  consent: { privacyLevel?: string; allowComments?: boolean } | null;
}

/**
 * Re-evaluates the gate at submission time (state may have changed since the request) and, if it
 * still allows, marks the publication `submitting` with the mode used. Returns null when blocked.
 */
export async function beginSubmission(
  ctx: DomainContext,
  publicationId: string,
  settings: PublishingSettings,
): Promise<Submission | null> {
  return withTransaction(ctx.pool, async (tx) => {
    const publication = await loadPublication(tx, publicationId, true);
    const gate = await evaluatePublication(tx, publication, settings);
    const provider = settings.resolveProvider(publication.platform);
    if (!gate.allowed || !provider || gate.effectiveMode === 'disabled') {
      if (SUBMITTABLE.has(publication.status)) await block(tx, ctx, publication, gate);
      return null;
    }
    await tx.query(
      `UPDATE publications
          SET status = 'submitting', publish_mode = $2, provider = $3, submitted_at = now(),
              submit_attempts = submit_attempts + 1, gate_result = $4, status_reason = NULL
        WHERE id = $1`,
      [publication.id, gate.effectiveMode, provider.id, gateRecord(gate)],
    );
    await recordAudit(tx, ctx, {
      action: 'publication.submitting',
      resourceType: 'publication',
      resourceId: publication.id,
      marketId: publication.market_id,
      details: { mode: gate.effectiveMode, provider: provider.id, notes: gate.notes },
    });
    const caption =
      publication.caption ??
      [publication.content_caption ?? '', ...publication.hashtags].join(' ').trim();
    return {
      publicationId: publication.id,
      accountId: publication.account_id,
      market: publication.market,
      mode: gate.effectiveMode,
      idempotencyKey: publication.idempotency_key,
      providerId: provider.id,
      media: {
        storageKey: publication.storage_key ?? '',
        sha256: publication.sha256 ?? '',
        sizeBytes: Number(publication.size_bytes ?? 0),
        mimeType: publication.mime_type ?? 'video/mp4',
      },
      caption,
      consent: (publication.creator_consent as Submission['consent']) ?? null,
    };
  });
}

export type ProviderOutcome =
  | {
      kind: 'operation';
      publishId: string;
      status: 'processing' | 'awaiting_creator_action' | 'published' | 'failed';
      providerPostId?: string;
      failureReason?: string;
    }
  | { kind: 'not_found' };

const STATUS_FOR: Record<
  'processing' | 'awaiting_creator_action' | 'published' | 'failed',
  string
> = {
  processing: 'processing',
  awaiting_creator_action: 'awaiting_creator_action',
  published: 'published',
  failed: 'failed',
};

/** Records what the provider reports for a submission or status check. */
export async function recordProviderOutcome(
  ctx: DomainContext,
  publicationId: string,
  outcome: ProviderOutcome,
): Promise<string> {
  return withTransaction(ctx.pool, async (tx) => {
    const publication = await loadPublication(tx, publicationId, true);
    if (outcome.kind === 'not_found') {
      // The provider confirms no post exists for this publication: it is safe to submit again.
      await tx.query(
        `UPDATE publications SET status = 'ready', submitted_at = NULL, provider_publish_id = NULL,
                last_reconciled_at = now(), status_reason = 'provider confirmed nothing was published'
          WHERE id = $1`,
        [publicationId],
      );
      await recordAudit(tx, ctx, {
        action: 'publication.reconciled_not_found',
        resourceType: 'publication',
        resourceId: publicationId,
        marketId: publication.market_id,
      });
      return 'ready';
    }
    const status = STATUS_FOR[outcome.status];
    await tx.query(
      `UPDATE publications
          SET status = $2, provider_publish_id = $3, provider_post_id = COALESCE($4, provider_post_id),
              published_at = CASE WHEN $7 THEN COALESCE(published_at, now()) ELSE published_at END,
              provider_response = $5, last_reconciled_at = now(), status_reason = $6
        WHERE id = $1`,
      [
        publicationId,
        status,
        outcome.publishId,
        outcome.providerPostId ?? null,
        { ...outcome },
        outcome.failureReason ?? null,
        status === 'published',
      ],
    );
    if (status !== publication.status) {
      await recordAudit(tx, ctx, {
        action: `publication.${status}`,
        resourceType: 'publication',
        resourceId: publicationId,
        marketId: publication.market_id,
        details: { publishId: outcome.publishId, providerPostId: outcome.providerPostId ?? null },
      });
    }
    if (status === 'failed') {
      await raiseException(tx, {
        marketId: publication.market_id,
        accountId: publication.account_id,
        severity: 'warning',
        category: 'publication_failed',
        title: `Publication failed at the provider: ${outcome.failureReason ?? 'no reason given'}`,
        resourceType: 'publication',
        resourceId: publicationId,
      });
    }
    return status;
  });
}

/**
 * A submission whose outcome is unknown (timeout, connection loss after sending). It is never
 * retried directly: reconciliation must establish what happened first.
 */
export async function markUncertain(
  ctx: DomainContext,
  publicationId: string,
  reason: string,
): Promise<void> {
  await withTransaction(ctx.pool, async (tx) => {
    const publication = await loadPublication(tx, publicationId, true);
    await tx.query(
      `UPDATE publications SET status = 'reconciling', status_reason = $2 WHERE id = $1`,
      [publicationId, reason],
    );
    await recordAudit(tx, ctx, {
      action: 'publication.uncertain',
      resourceType: 'publication',
      resourceId: publicationId,
      marketId: publication.market_id,
      details: { reason },
    });
    await raiseException(tx, {
      marketId: publication.market_id,
      accountId: publication.account_id,
      severity: 'warning',
      category: 'publication_uncertain',
      title: 'Publication result uncertain; reconciling before any retry',
      details: { reason },
      resourceType: 'publication',
      resourceId: publicationId,
    });
  });
}

/** The provider refused the submission before acting on it (authorization, scope, input). */
export async function markRejected(
  ctx: DomainContext,
  publicationId: string,
  kind: string,
  reason: string,
): Promise<void> {
  await withTransaction(ctx.pool, async (tx) => {
    const publication = await loadPublication(tx, publicationId, true);
    const status = kind === 'invalid_request' ? 'failed' : 'blocked';
    await tx.query(
      `UPDATE publications SET status = $2, status_reason = $3, submitted_at = NULL WHERE id = $1`,
      [publicationId, status, `${kind}: ${reason}`],
    );
    await recordAudit(tx, ctx, {
      action: `publication.${status}`,
      resourceType: 'publication',
      resourceId: publicationId,
      marketId: publication.market_id,
      details: { kind, reason },
    });
    await raiseException(tx, {
      marketId: publication.market_id,
      accountId: publication.account_id,
      severity: kind === 'invalid_request' ? 'warning' : 'critical',
      category: 'publication_rejected',
      title: `The provider rejected the publication (${kind})`,
      details: { reason },
      resourceType: 'publication',
      resourceId: publicationId,
    });
  });
}

/** For reconciliation: what to ask the provider. */
export async function reconciliationTarget(db: Queryable, publicationId: string) {
  const publication = await loadPublication(db, publicationId, false);
  return {
    status: publication.status,
    accountId: publication.account_id,
    providerId: publication.provider,
    platform: publication.platform,
    publishId: publication.provider_publish_id,
    idempotencyKey: publication.idempotency_key,
  };
}

/**
 * The owner confirms what happened to a draft in the TikTok app. A product link the creator added
 * is recorded as `attached_by_creator`, never `verified`: only a provider can verify it.
 */
export async function confirmCreatorAction(
  ctx: DomainContext,
  publicationId: string,
  input: {
    version: number;
    posted: boolean;
    providerPostId?: string | undefined;
    productLinkStatus: 'not_attached' | 'attached_by_creator';
    note?: string | undefined;
  },
) {
  return withTransaction(ctx.pool, async (tx) => {
    const { rows } = await tx.query<{ status: string; version: number; market_id: string }>(
      'SELECT status, version, market_id FROM publications WHERE id = $1 FOR UPDATE',
      [publicationId],
    );
    const publication = rows[0];
    if (!publication) throw notFound('Publication');
    if (publication.version !== input.version) {
      throw conflict(
        'VERSION_CONFLICT',
        'Publication was modified by someone else; reload and retry.',
        {
          currentVersion: publication.version,
        },
      );
    }
    if (publication.status !== 'awaiting_creator_action') {
      throw conflict(
        'NOT_AWAITING_CREATOR',
        `Only a draft awaiting the creator can be confirmed; this one is ${publication.status}.`,
      );
    }
    if (input.posted) {
      await tx.query(
        `UPDATE publications
            SET status = 'published', published_at = now(), provider_post_id = COALESCE($2, provider_post_id),
                product_link_status = $3, creator_action_confirmed_at = now(), creator_action_confirmed_by = $4,
                status_reason = $5
          WHERE id = $1`,
        [
          publicationId,
          input.providerPostId ?? null,
          input.productLinkStatus,
          ctx.actor.name,
          input.note ?? null,
        ],
      );
    } else {
      await tx.query(
        `UPDATE publications
            SET status = 'cancelled', product_link_status = $2, creator_action_confirmed_at = now(),
                creator_action_confirmed_by = $3, status_reason = COALESCE($4, 'the creator did not post the draft')
          WHERE id = $1`,
        [publicationId, input.productLinkStatus, ctx.actor.name, input.note ?? null],
      );
    }
    await recordAudit(tx, ctx, {
      action: input.posted ? 'publication.creator_posted' : 'publication.creator_discarded',
      resourceType: 'publication',
      resourceId: publicationId,
      marketId: publication.market_id,
      details: {
        productLinkStatus: input.productLinkStatus,
        providerPostId: input.providerPostId ?? null,
        note: input.note,
      },
    });
  });
}

/** Queued publications due now, oldest first. */
export async function duePublications(db: Queryable, limit = 20): Promise<string[]> {
  const { rows } = await db.query<{ id: string }>(
    `SELECT id FROM publications WHERE status = 'queued' AND scheduled_at <= now() ORDER BY scheduled_at, id LIMIT $1`,
    [limit],
  );
  return rows.map((r) => r.id);
}

/** In-flight publications not checked recently and without a reconcile run already queued. */
export async function publicationsToReconcile(
  db: Queryable,
  olderThanSeconds = 60,
  limit = 20,
): Promise<{ id: string; market: MarketCode }[]> {
  const { rows } = await db.query<{ id: string; market: MarketCode }>(
    `SELECT pub.id, m.code AS market FROM publications pub JOIN markets m ON m.id = pub.market_id
      WHERE pub.status IN ('submitting', 'processing', 'reconciling')
        AND (pub.last_reconciled_at IS NULL OR pub.last_reconciled_at < now() - make_interval(secs => $1))
        AND NOT EXISTS (SELECT 1 FROM agent_runs r WHERE r.input->>'publicationId' = pub.id::text
                         AND r.status IN ('queued', 'running'))
      ORDER BY pub.last_reconciled_at NULLS FIRST, pub.id LIMIT $2`,
    [olderThanSeconds, limit],
  );
  return rows;
}

/** Queues a reconciliation of an in-flight publication (the owner can force one). */
export async function requestReconcile(ctx: DomainContext, publicationId: string) {
  const target = await reconciliationTarget(ctx.pool, publicationId);
  if (!['submitting', 'processing', 'reconciling'].includes(target.status)) {
    throw conflict(
      'NOT_IN_FLIGHT',
      `Only a submitted publication can be reconciled; this one is ${target.status}.`,
    );
  }
  const { rows } = await ctx.pool.query<{ market: MarketCode }>(
    'SELECT m.code AS market FROM publications p JOIN markets m ON m.id = p.market_id WHERE p.id = $1',
    [publicationId],
  );
  const run = await startRun(ctx, {
    workflow: 'publication-reconcile',
    market: rows[0]?.market ?? 'ID',
    input: { publicationId },
  });
  return { jobId: run.jobId ?? run.id, status: 'queued' as const, runId: run.id };
}

/** How long a publication may sit in a state before the monitor raises it (WF-04). */
export const STUCK_AFTER = {
  overdueQueuedMinutes: 30,
  inFlightMinutes: 60,
  awaitingCreatorHours: 24,
} as const;

const STUCK_RULES = [
  {
    category: 'publication_overdue',
    severity: 'warning',
    title:
      'Publication is overdue: the scheduler has not picked it up (jobs paused or worker down?)',
    where: `p.status = 'queued' AND p.scheduled_at < now() - make_interval(mins => ${STUCK_AFTER.overdueQueuedMinutes})`,
  },
  {
    category: 'publication_stuck',
    severity: 'critical',
    title: 'Publication has been in flight for over an hour without a final provider status',
    where: `p.status IN ('submitting', 'processing', 'reconciling') AND p.submitted_at < now() - make_interval(mins => ${STUCK_AFTER.inFlightMinutes})`,
  },
  {
    category: 'creator_action_pending',
    severity: 'warning',
    title: 'A draft has waited over a day for the creator to finish it in the TikTok app',
    where: `p.status = 'awaiting_creator_action' AND p.submitted_at < now() - make_interval(hours => ${STUCK_AFTER.awaitingCreatorHours})`,
  },
] as const;

/**
 * WF-04 backend half: raises one exception per stuck publication and rule in a market, unless an
 * unresolved one already exists. n8n only relays new exceptions; it never acts on publications.
 */
export async function monitorPublications(ctx: DomainContext, market: MarketCode) {
  const raised: Record<string, number> = {};
  await withTransaction(ctx.pool, async (tx) => {
    for (const rule of STUCK_RULES) {
      const { rows } = await tx.query<{
        id: string;
        market_id: string;
        account_id: string;
        status: string;
        status_reason: string | null;
      }>(
        `SELECT p.id, p.market_id, p.account_id, p.status, p.status_reason
           FROM publications p JOIN markets m ON m.id = p.market_id
          WHERE m.code = $1 AND ${rule.where}
            AND NOT EXISTS (SELECT 1 FROM exceptions e WHERE e.resource_type = 'publication' AND e.resource_id = p.id
                             AND e.category = $2 AND e.status <> 'resolved')
          ORDER BY p.id`,
        [market, rule.category],
      );
      for (const p of rows) {
        await raiseException(tx, {
          marketId: p.market_id,
          accountId: p.account_id,
          severity: rule.severity,
          category: rule.category,
          title: rule.title,
          details: { status: p.status, statusReason: p.status_reason },
          resourceType: 'publication',
          resourceId: p.id,
          ...(ctx.traceId ? { traceId: ctx.traceId } : {}),
        });
      }
      raised[rule.category] = rows.length;
    }
  });
  return { market, raised };
}
