import type { MarketCode } from '@autopilot/contracts';
import {
  beginSubmission,
  ingestSnapshot,
  markRejected,
  markUncertain,
  PublishingBlockedError,
  raiseException,
  recordAction,
  recordCommissionStatement,
  recordOrder,
  recordProviderOutcome,
  reconciliationTarget,
  requestExecution,
  type PublishingSettings,
} from '@autopilot/domain';
import { isAppError } from '@autopilot/observability';
import {
  CAPABILITY,
  isProviderError,
  ProviderError,
  type PublishingProvider,
} from '@autopilot/providers';
import type { RunDeps } from './registry.js';
import type { WorkflowContext } from './workflows.js';

export interface PublishingDeps {
  publishing: PublishingSettings;
}

/** Provider errors that prove nothing was posted: safe to stop without reconciling. */
const REJECTED_BEFORE_EFFECT = new Set([
  'unauthorized',
  'scope_not_approved',
  'not_supported',
  'invalid_request',
]);

function publisher(deps: RunDeps, id: string): PublishingProvider {
  const provider = deps.providers.publishing.find((p) => p.id === id);
  if (!provider)
    throw new ProviderError(
      id,
      'not_supported',
      `No publishing adapter named ${id} is configured.`,
    );
  return provider;
}

function publicationId(wf: WorkflowContext): string {
  const id = (wf.run.input as { publicationId?: string }).publicationId;
  if (!id)
    throw new ProviderError('publishing', 'invalid_request', 'The run has no input.publicationId.');
  return id;
}

/**
 * Submits a publication. The gate is evaluated again at submission time. The provider call is
 * made once: errors that prove nothing was posted block or fail the publication; any other error
 * leaves the outcome unknown, so the publication is reconciled instead of retried.
 */
export async function publicationExecute(
  deps: RunDeps & PublishingDeps,
  wf: WorkflowContext,
): Promise<Record<string, unknown>> {
  const id = publicationId(wf);
  const submission = await recordAction(
    deps.pool,
    wf.run.id,
    { name: 'publication.gate', resourceType: 'publication', resourceId: id },
    () => beginSubmission(wf.ctx, id, deps.publishing),
    (s) => ({ allowed: s !== null, mode: s?.mode ?? null }),
  );
  if (!submission) return { publicationId: id, status: 'blocked' };

  const provider = publisher(deps, submission.providerId);
  const base = {
    accountId: submission.accountId,
    market: submission.market,
    idempotencyKey: submission.idempotencyKey,
    media: submission.media,
    caption: submission.caption,
  };
  try {
    const operation = await recordAction(
      deps.pool,
      wf.run.id,
      {
        name: `provider.${submission.mode === 'draft' ? 'upload_draft' : 'publish_direct'}`,
        resourceType: 'publication',
        resourceId: id,
      },
      async () => {
        if (submission.mode === 'draft') {
          if (!provider.uploadDraft)
            throw new ProviderError(
              provider.id,
              'not_supported',
              'Draft upload is not implemented.',
            );
          return provider.uploadDraft(base);
        }
        if (!provider.publishDirect)
          throw new ProviderError(
            provider.id,
            'not_supported',
            'Direct posting is not implemented.',
          );
        return provider.publishDirect({
          ...base,
          privacyLevel: submission.consent?.privacyLevel ?? '',
          commercialContentDisclosure: true,
          ...(submission.consent?.allowComments !== undefined
            ? { allowComments: submission.consent.allowComments }
            : {}),
        });
      },
      (op) => ({ ...op }),
    );
    const status = await recordProviderOutcome(wf.ctx, id, { kind: 'operation', ...operation });
    return { publicationId: id, mode: submission.mode, status, publishId: operation.publishId };
  } catch (error) {
    if (isProviderError(error) && REJECTED_BEFORE_EFFECT.has(error.kind)) {
      await markRejected(wf.ctx, id, error.kind, error.message);
      return {
        publicationId: id,
        status: error.kind === 'invalid_request' ? 'failed' : 'blocked',
        reason: error.kind,
      };
    }
    await markUncertain(wf.ctx, id, error instanceof Error ? error.message : String(error));
    return { publicationId: id, status: 'reconciling' };
  }
}

/**
 * Establishes what happened to a submitted publication. When the provider confirms that nothing
 * exists for the publication's idempotency key, it is resubmitted through the gate.
 */
export async function publicationReconcile(
  deps: RunDeps & PublishingDeps,
  wf: WorkflowContext,
): Promise<Record<string, unknown>> {
  const id = publicationId(wf);
  const target = await reconciliationTarget(deps.pool, id);
  if (!['submitting', 'processing', 'reconciling'].includes(target.status)) {
    return { publicationId: id, status: target.status, skipped: 'not in flight' };
  }
  const provider = publisher(deps, target.providerId);
  if (!provider.getPublishStatus)
    throw new ProviderError(provider.id, 'not_supported', 'Status lookup is not implemented.');
  const getStatus = provider.getPublishStatus.bind(provider);
  const operation = await recordAction(
    deps.pool,
    wf.run.id,
    { name: 'provider.publish_status', resourceType: 'publication', resourceId: id },
    () =>
      getStatus({
        accountId: target.accountId,
        idempotencyKey: target.idempotencyKey,
        ...(target.publishId ? { publishId: target.publishId } : {}),
      }),
    (op) => ({ found: op !== null, status: op?.status ?? null }),
  );

  if (operation) {
    const status = await recordProviderOutcome(wf.ctx, id, { kind: 'operation', ...operation });
    return { publicationId: id, status };
  }
  if (target.publishId) {
    // We hold a publish id the provider no longer knows: never resubmit on a guess.
    await raiseException(deps.pool, {
      marketId: wf.run.marketId,
      severity: 'critical',
      category: 'publication_uncertain',
      title: 'The provider does not recognise a publish id it returned; manual check needed',
      details: { publishId: target.publishId },
      resourceType: 'publication',
      resourceId: id,
    });
    return { publicationId: id, status: target.status, anomaly: 'publish id unknown to provider' };
  }
  await recordProviderOutcome(wf.ctx, id, { kind: 'not_found' });
  try {
    const resubmit = await requestExecution(wf.ctx, id, deps.publishing);
    return { publicationId: id, status: 'ready', resubmitted: resubmit.runId };
  } catch (error) {
    if (error instanceof PublishingBlockedError) return { publicationId: id, status: 'blocked' };
    throw error;
  }
}

/** Has the latest stored observation of this record already got these values? */
async function unchanged(
  deps: RunDeps,
  sql: string,
  params: unknown[],
  current: Record<string, string | number | null | undefined>,
): Promise<boolean> {
  const { rows } = await deps.pool.query<Record<string, string | number | null>>(sql, params);
  const last = rows[0];
  return (
    last !== undefined &&
    Object.entries(current).every(([key, value]) => String(last[key] ?? '') === String(value ?? ''))
  );
}

/**
 * WF-05: pulls metrics, orders and commission statements for every account in the market from
 * the pull analytics providers that support them. Push providers (owner imports) are skipped.
 * Orders and statements are recorded only when they changed since the last observation.
 */
export async function analyticsIngestion(
  deps: RunDeps,
  wf: WorkflowContext,
): Promise<Record<string, unknown>> {
  const market: MarketCode = wf.market;
  const { rows: accounts } = await deps.pool.query<{ id: string }>(
    `SELECT a.id FROM accounts a JOIN markets m ON m.id = a.market_id WHERE m.code = $1 ORDER BY a.id`,
    [market],
  );
  const to = new Date();
  const from = new Date(to.getTime() - 30 * 86_400_000);
  const summary = {
    snapshots: 0,
    orders: 0,
    ordersUnchanged: 0,
    statements: 0,
    skipped: [] as string[],
  };

  for (const provider of deps.providers.analytics.filter((p) => p.ingestion === 'pull')) {
    for (const { id: accountId } of accounts) {
      const caps = await provider.getCapabilities(accountId, market);
      const available = (name: string) => caps.find((c) => c.name === name)?.status === 'available';

      if (provider.getPublicationMetrics && available(CAPABILITY.videoMetrics)) {
        const { rows: posts } = await deps.pool.query<{ id: string; provider_post_id: string }>(
          `SELECT id, provider_post_id FROM publications
            WHERE account_id = $1 AND status = 'published' AND provider_post_id IS NOT NULL`,
          [accountId],
        );
        if (posts.length) {
          const byPost = new Map(posts.map((p) => [p.provider_post_id, p.id]));
          const { items } = await provider.getPublicationMetrics({
            market,
            accountId,
            providerPostIds: [...byPost.keys()],
          });
          for (const snapshot of items) {
            const publicationId = byPost.get(snapshot.providerPostId);
            if (!publicationId) continue;
            await ingestSnapshot(wf.ctx, {
              publicationId,
              provider: provider.id,
              observedAt: snapshot.observedAt,
              metricWindow: snapshot.metricWindow,
              rawMetricNames: snapshot.rawMetricNames,
              ...snapshot.metrics,
              ...(snapshot.attributionWindow
                ? { attributionWindow: snapshot.attributionWindow }
                : {}),
              ...(snapshot.providerUpdatedAt
                ? { providerUpdatedAt: snapshot.providerUpdatedAt }
                : {}),
              ...(snapshot.money ?? {}),
            });
            summary.snapshots += 1;
          }
        }
      } else {
        summary.skipped.push(`${provider.id}:${accountId}:metrics`);
      }

      if (provider.getAffiliateOrders && available(CAPABILITY.orders)) {
        const { items } = await provider.getAffiliateOrders({
          market,
          accountId,
          from: from.toISOString(),
          to: to.toISOString(),
        });
        for (const order of items) {
          const same = await unchanged(
            deps,
            `SELECT order_status, settled_commission, estimated_commission FROM affiliate_orders
              WHERE account_id = $1 AND provider = $2 AND external_order_id = $3 ORDER BY observed_at DESC LIMIT 1`,
            [accountId, provider.id, order.externalOrderId],
            {
              order_status: order.orderStatus,
              settled_commission: order.settledCommission,
              estimated_commission: order.estimatedCommission,
            },
          );
          if (same) {
            summary.ordersUnchanged += 1;
            continue;
          }
          const { rows: product } = await deps.pool.query<{ id: string }>(
            `SELECT p.id FROM products p JOIN markets m ON m.id = p.market_id
              WHERE m.code = $1 AND p.external_product_id = $2 LIMIT 1`,
            [market, order.externalProductId ?? ''],
          );
          await recordOrder(wf.ctx, market, {
            ...order,
            accountId,
            provider: provider.id,
            ...(product[0] ? { productId: product[0].id } : {}),
          });
          summary.orders += 1;
        }
      }

      if (provider.getCommissionStatements && available(CAPABILITY.commissionStatements)) {
        const { items } = await provider.getCommissionStatements({
          market,
          accountId,
          from: new Date(to.getTime() - 92 * 86_400_000).toISOString().slice(0, 10),
          to: to.toISOString().slice(0, 10),
        });
        for (const statement of items) {
          const same = await unchanged(
            deps,
            `SELECT status, net_commission FROM commission_statements
              WHERE account_id = $1 AND provider = $2 AND period_start = $3 AND period_end = $4
              ORDER BY observed_at DESC LIMIT 1`,
            [accountId, provider.id, statement.periodStart, statement.periodEnd],
            { status: statement.status, net_commission: statement.netCommission },
          );
          if (same) continue;
          await recordCommissionStatement(wf.ctx, market, {
            ...statement,
            accountId,
            provider: provider.id,
          });
          summary.statements += 1;
        }
      }
    }
  }
  return { market, ...summary };
}

export function isBlocked(error: unknown): boolean {
  return (
    error instanceof PublishingBlockedError ||
    (isAppError(error) && error.code === 'PUBLICATION_NOT_SUBMITTABLE')
  );
}
