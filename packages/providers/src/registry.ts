import type { MarketCode } from '@autopilot/contracts';
import { withTransaction, type Pool } from '@autopilot/database';
import type { Logger } from '@autopilot/observability';
import { DECLARED_CAPABILITIES } from './declared.js';
import type {
  AffiliateMarketplaceProvider,
  AnalyticsProvider,
  ContentGenerationProvider,
  MediaGenerationProvider,
  PublishingProvider,
} from './interfaces.js';
import { ManualAnalyticsProvider, ManualCatalogProvider } from './manual/manual.js';
import { MockAffiliateProvider } from './mock/affiliate.js';
import { MockAnalyticsProvider } from './mock/analytics.js';
import { MockContentProvider } from './mock/content.js';
import { MockMediaProvider } from './mock/media.js';
import { MockPublishingProvider } from './mock/publishing.js';
import type { CreativeWriter } from '@autopilot/contracts';
import { AnthropicCreativeWriter, type CreativeEffort } from './anthropic/creative.js';
import { MockCreativeWriter } from './mock/creative.js';
import type { Capability, ProviderInfo } from './types.js';

export type CreativeWriterProvider = CreativeWriter &
  ProviderInfo & { getCapabilities(): Promise<Capability[]> };

export interface ProviderRegistry {
  affiliate: AffiliateMarketplaceProvider[];
  publishing: PublishingProvider[];
  analytics: AnalyticsProvider[];
  media: MediaGenerationProvider[];
  content: ContentGenerationProvider[];
  /** Creative Studio writers; the first one is used. */
  creative: CreativeWriterProvider[];
}

export class MockProviderInProductionError extends Error {
  constructor() {
    super('Mock providers must not be enabled when NODE_ENV=production.');
    this.name = 'MockProviderInProductionError';
  }
}

/**
 * The providers this deployment may use. Mock adapters are refused in production so mock data
 * can never satisfy a real gate. Real TikTok adapters are added here only after verification.
 */
export function createProviderRegistry(options: {
  pool: Pool;
  nodeEnv: 'development' | 'test' | 'production';
  mockProviders: boolean;
  seed?: string;
  /** Claude API settings; the Creative Studio has a real writer only when a key is set. */
  anthropic?: { apiKey: string; model?: string | undefined; effort?: CreativeEffort | undefined };
}): ProviderRegistry {
  if (options.mockProviders && options.nodeEnv === 'production')
    throw new MockProviderInProductionError();
  const mocks = options.mockProviders;
  const seed = options.seed ? { seed: options.seed } : {};
  return {
    affiliate: [
      new ManualCatalogProvider(options.pool),
      ...(mocks ? [new MockAffiliateProvider(seed)] : []),
    ],
    publishing: mocks ? [new MockPublishingProvider(seed)] : [],
    analytics: [
      new ManualAnalyticsProvider(options.pool),
      ...(mocks ? [new MockAnalyticsProvider(seed)] : []),
    ],
    media: mocks ? [new MockMediaProvider()] : [],
    content: mocks ? [new MockContentProvider()] : [],
    creative: [
      ...(options.anthropic ? [new AnthropicCreativeWriter(options.anthropic)] : []),
      ...(mocks ? [new MockCreativeWriter()] : []),
    ],
  };
}

interface Row {
  provider: string;
  capability: string;
  status: string;
  market: MarketCode | null;
  accountId: string | null;
  evidenceUrl: string | null;
  notes: string | null;
}

const rowOf = (provider: string, c: Capability): Row => ({
  provider,
  capability: c.name,
  status: c.status,
  market: c.market,
  accountId: c.accountId ?? null,
  evidenceUrl: c.evidenceUrl ?? null,
  notes: c.notes ?? null,
});

export interface SyncResult {
  providers: string[];
  rows: number;
  failed: { provider: string; error: string }[];
}

/**
 * Rebuilds `provider_capabilities` from the registry and the declared (unverified) integrations.
 * A provider whose capability check fails keeps its previous rows; providers no longer configured
 * (e.g. mocks after they were disabled) lose theirs.
 */
export async function syncCapabilities(
  pool: Pool,
  registry: ProviderRegistry,
  logger?: Logger,
): Promise<SyncResult> {
  const markets: MarketCode[] = ['ID', 'US'];
  const { rows: accounts } = await pool.query<{ id: string; market: MarketCode }>(
    `SELECT a.id, m.code AS market FROM accounts a JOIN markets m ON m.id = a.market_id`,
  );

  const byProvider = new Map<string, Map<string, Row>>();
  const failed = new Set<string>();
  const errors: SyncResult['failed'] = [];
  const collect = async (provider: string, load: () => Promise<Capability[]>) => {
    if (failed.has(provider)) return;
    try {
      const rows = byProvider.get(provider) ?? new Map<string, Row>();
      for (const capability of await load()) {
        const row = rowOf(provider, capability);
        rows.set(`${row.capability}|${row.market ?? ''}|${row.accountId ?? ''}`, row);
      }
      byProvider.set(provider, rows);
    } catch (error) {
      failed.add(provider);
      byProvider.delete(provider);
      errors.push({ provider, error: error instanceof Error ? error.message : String(error) });
      logger?.warn(
        { provider, err: error },
        'capability check failed; keeping previous capabilities',
      );
    }
  };

  for (const p of registry.affiliate)
    for (const market of markets) await collect(p.id, () => p.getCapabilities(market));
  for (const p of [...registry.publishing, ...registry.analytics]) {
    for (const account of accounts)
      await collect(p.id, () => p.getCapabilities(account.id, account.market));
  }
  for (const p of [...registry.media, ...registry.content, ...registry.creative])
    await collect(p.id, () => p.getCapabilities());

  const declared = new Map<string, Map<string, Row>>();
  for (const d of DECLARED_CAPABILITIES) {
    const rows = declared.get(d.provider) ?? new Map<string, Row>();
    for (const market of d.markets) {
      rows.set(`${d.name}|${market ?? ''}|`, {
        provider: d.provider,
        capability: d.name,
        status: d.status,
        market,
        accountId: null,
        evidenceUrl: d.evidenceUrl,
        notes: d.notes,
      });
    }
    declared.set(d.provider, rows);
  }
  for (const [provider, rows] of declared) byProvider.set(provider, rows);

  const registered = [...new Set([...byProvider.keys(), ...failed])];
  let total = 0;
  await withTransaction(pool, async (tx) => {
    await tx.query('DELETE FROM provider_capabilities WHERE NOT (provider = ANY($1))', [
      registered,
    ]);
    for (const [provider, rows] of byProvider) {
      await tx.query('DELETE FROM provider_capabilities WHERE provider = $1', [provider]);
      for (const row of rows.values()) {
        await tx.query(
          `INSERT INTO provider_capabilities (provider, market_id, account_id, capability, status, evidence_url, notes)
           VALUES ($1, (SELECT id FROM markets WHERE code = $2), $3, $4, $5, $6, $7)`,
          [
            row.provider,
            row.market,
            row.accountId,
            row.capability,
            row.status,
            row.evidenceUrl,
            row.notes,
          ],
        );
        total += 1;
      }
    }
  });
  return { providers: [...byProvider.keys()].sort(), rows: total, failed: errors };
}

/**
 * Which publishing adapter serves a platform: a real adapter registered for it, otherwise (outside
 * production only) the mock, so publications can be simulated end to end.
 */
export function publishingResolver(registry: ProviderRegistry, production: boolean) {
  return (platform: string): { id: string; isMock: boolean } | null => {
    const real = registry.publishing.find((p) => p.id === platform);
    if (real) return { id: real.id, isMock: false };
    const mock = production ? undefined : registry.publishing.find((p) => p.id === 'mock');
    return mock ? { id: mock.id, isMock: true } : null;
  };
}
