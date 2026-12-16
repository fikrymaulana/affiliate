import type { MarketCode } from '@autopilot/contracts';
import { getEffectiveSwitches, type Pool } from '@autopilot/database';
import {
  planCampaign,
  recordAction,
  recordObservation,
  scoreProducts,
  type ClaimedRun,
  type DomainContext,
} from '@autopilot/domain';
import type { Logger } from '@autopilot/observability';
import {
  CAPABILITY,
  callWithRetry,
  CircuitBreaker,
  type AffiliateMarketplaceProvider,
  type ProviderRegistry,
} from '@autopilot/providers';

export interface WorkflowDeps {
  pool: Pool;
  providers: ProviderRegistry;
  logger: Logger;
  /** Upper bound of products fetched per provider per discovery run. */
  discoveryLimit: number;
  breakers: Map<string, CircuitBreaker>;
}

export type WorkflowContext = { run: ClaimedRun; market: MarketCode; ctx: DomainContext };

function breakerFor(deps: WorkflowDeps, provider: string): CircuitBreaker {
  let breaker = deps.breakers.get(provider);
  if (!breaker) {
    breaker = new CircuitBreaker({ provider });
    deps.breakers.set(provider, breaker);
  }
  return breaker;
}

/** Calls a provider with retries for transient failures, behind its circuit breaker. */
function call<T>(deps: WorkflowDeps, provider: string, fn: () => Promise<T>): Promise<T> {
  return breakerFor(deps, provider).run(() =>
    callWithRetry(fn, {
      onRetry: (error, attempt, delayMs) =>
        deps.logger.warn(
          { provider, kind: error.kind, attempt, delayMs },
          'retrying provider call',
        ),
    }),
  );
}

interface ProviderOutcome {
  provider: string;
  status: string;
  fetched: number;
}

async function discoverFrom(
  deps: WorkflowDeps,
  { run, market, ctx }: WorkflowContext,
  provider: AffiliateMarketplaceProvider,
  nicheByName: Map<string, string>,
  productIds: Set<string>,
): Promise<ProviderOutcome & { stoppedByControlSwitch?: true }> {
  const capabilities = await call(deps, provider.id, () => provider.getCapabilities(market));
  const search = capabilities.find((c) => c.name === CAPABILITY.productSearch);
  if (search?.status !== 'available') {
    return {
      provider: provider.id,
      status: `skipped: product search ${search?.status ?? 'not declared'}`,
      fetched: 0,
    };
  }
  let fetched = 0;
  let cursor: string | undefined;
  do {
    // Honour a kill switch flipped while the run is in progress.
    if (
      !(
        await getEffectiveSwitches(deps.pool, {
          ...(run.marketId ? { marketId: run.marketId } : {}),
        })
      ).jobsEnabled
    ) {
      return {
        provider: provider.id,
        status: 'stopped: jobs paused',
        fetched,
        stoppedByControlSwitch: true,
      };
    }
    const limit = Math.min(50, deps.discoveryLimit - fetched);
    const page = await call(deps, provider.id, () =>
      provider.searchProducts({ market, limit, ...(cursor ? { cursor } : {}) }),
    );
    for (const { categoryHint, ...candidate } of page.items) {
      const nicheId = categoryHint ? nicheByName.get(categoryHint.toLowerCase()) : undefined;
      const product = await recordObservation(ctx, {
        ...candidate,
        ...(nicheId ? { nicheId } : {}),
      });
      productIds.add(product.id);
    }
    fetched += page.items.length;
    cursor = page.nextCursor ?? undefined;
  } while (cursor && fetched < deps.discoveryLimit);
  return { provider: provider.id, status: 'completed', fetched };
}

/**
 * Pulls candidates from every pull provider whose product search is available for the market,
 * records them as observations, and scores what it found. Push providers (owner imports) are
 * skipped: their rows are already recorded, and re-ingesting them would fake fresh evidence.
 */
export async function productDiscovery(
  deps: WorkflowDeps,
  wf: WorkflowContext,
): Promise<Record<string, unknown>> {
  const { rows: niches } = await deps.pool.query<{ id: string; name: string }>(
    `SELECT id, name FROM niches WHERE status = 'active'`,
  );
  const nicheByName = new Map(niches.map((n) => [n.name.toLowerCase(), n.id]));
  const productIds = new Set<string>();
  const providers: ProviderOutcome[] = [];
  for (const provider of deps.providers.affiliate.filter((p) => p.ingestion === 'pull')) {
    const outcome = await recordAction(
      deps.pool,
      wf.run.id,
      {
        name: 'provider.discover',
        resourceType: 'provider',
        input: { provider: provider.id, market: wf.market },
      },
      () => discoverFrom(deps, wf, provider, nicheByName, productIds),
      (result) => ({ ...result }),
    );
    providers.push(outcome);
    if ('stoppedByControlSwitch' in outcome) break;
  }
  const scoring = productIds.size
    ? await recordAction(
        deps.pool,
        wf.run.id,
        { name: 'products.score', input: { products: productIds.size } },
        () => scoreProducts(wf.ctx, { productIds: [...productIds], market: wf.market }),
        (result) => ({ scored: result.scored }),
      )
    : { scored: 0 };
  return {
    market: wf.market,
    providers,
    productsRecorded: productIds.size,
    scored: scoring.scored,
  };
}

export async function productScoring(
  deps: WorkflowDeps,
  wf: WorkflowContext,
): Promise<Record<string, unknown>> {
  const input = wf.run.input as {
    productIds?: string[];
    modelVersion?: string;
    campaignId?: string;
  };
  const result = await recordAction(
    deps.pool,
    wf.run.id,
    { name: 'products.score', input },
    () =>
      scoreProducts(wf.ctx, {
        ...(input.productIds?.length ? { productIds: input.productIds } : { market: wf.market }),
        ...(input.modelVersion ? { modelVersion: input.modelVersion } : {}),
        ...(input.campaignId ? { campaignId: input.campaignId } : {}),
      }),
    (r) => ({ scored: r.scored }),
  );
  return { market: wf.market, scored: result.scored, scoreIds: result.scoreIds };
}

export async function campaignPlanning(
  deps: WorkflowDeps,
  wf: WorkflowContext,
): Promise<Record<string, unknown>> {
  const input = wf.run.input as { campaignId?: string; options?: Record<string, unknown> };
  if (!input.campaignId) throw new Error('campaign-planning requires input.campaignId');
  const campaignId = input.campaignId;
  const result = await recordAction(
    deps.pool,
    wf.run.id,
    {
      name: 'campaign.plan',
      resourceType: 'campaign',
      resourceId: campaignId,
      input: input.options ?? {},
    },
    () => planCampaign(wf.ctx, campaignId, input.options ?? {}),
    (r) => ({ considered: r.considered, proposed: r.proposed.length }),
  );
  return { ...result };
}

export const WORKFLOWS: Record<
  string,
  (deps: WorkflowDeps, wf: WorkflowContext) => Promise<Record<string, unknown>>
> = {
  'product-discovery': productDiscovery,
  'product-scoring': productScoring,
  'campaign-planning': campaignPlanning,
};
