import { afterAll, describe, expect, it } from 'vitest';
import { createTestDatabase, type TestDatabase } from '@autopilot/database/testing';
import {
  ingestSnapshot,
  recordCommissionStatement,
  recordObservation,
  recordOrder,
  SYSTEM_ACTOR,
  type DomainContext,
} from '@autopilot/domain';
import {
  CAPABILITY,
  createProviderRegistry,
  ManualAnalyticsProvider,
  ManualCatalogProvider,
  MockAffiliateProvider,
  syncCapabilities,
  type ProviderRegistry,
} from '../src/index.js';
import { affiliateProviderContract, analyticsProviderContract } from '../src/testing/index.js';

const catalog = { freshnessHours: 72 };
let shared: Promise<{ db: TestDatabase; accountId: string }> | undefined;

/** One migrated database with owner-imported data, created on first use. */
function fixture() {
  shared ??= (async () => {
    const db = await createTestDatabase({ migrate: true });
    const ctx: DomainContext = { pool: db.pool, actor: SYSTEM_ACTOR };
    for (const market of ['ID', 'US'] as const) {
      for (let i = 0; i < 7; i += 1) {
        await recordObservation(ctx, catalog, {
          market,
          provider: 'manual',
          externalProductId: `exp-${market}-${i}`,
          title: `Imported item ${i}`,
          currency: market === 'ID' ? 'IDR' : 'USD',
          price: market === 'ID' ? '125000.00' : '19.99',
          sourceUrl: `https://seller.example.test/${market}/${i}`,
          evidenceType: 'owner_export',
          observedAt: `2026-12-0${1 + (i % 9)}T00:00:00Z`,
        });
      }
    }
    // A US account with one published post and imported analytics, orders and a statement.
    const { rows } = await db.pool.query<{ id: string }>(
      `INSERT INTO accounts (market_id, timezone) SELECT id, 'America/Chicago' FROM markets WHERE code = 'US' RETURNING id`,
    );
    const accountId = (rows[0] as { id: string }).id;
    const { rows: pub } = await db.pool.query<{ id: string }>(
      `WITH p AS (SELECT id, market_id FROM products WHERE external_product_id = 'exp-US-0'),
            c AS (INSERT INTO content_ideas (product_id, market_id, angle, language, hook, script)
                  SELECT id, market_id, 'review', 'en-US', 'h', 's' FROM p RETURNING id, market_id),
            v AS (INSERT INTO videos (content_idea_id, market_id, render_status, storage_key, sha256)
                  SELECT id, market_id, 'rendered', 'v.mp4', repeat('b', 64) FROM c RETURNING id, market_id)
       INSERT INTO publications (video_id, account_id, market_id, provider, status, publish_mode, provider_post_id, idempotency_key)
       SELECT v.id, $1, v.market_id, 'tiktok', 'published', 'draft', 'post-us-1', 'pub-manual-1' FROM v RETURNING id`,
      [accountId],
    );
    const publicationId = (pub[0] as { id: string }).id;
    await ingestSnapshot(ctx, {
      publicationId,
      provider: 'manual',
      metricWindow: 'lifetime',
      observedAt: '2026-12-10T00:00:00Z',
      views: 900,
      productClicks: 40,
      attributedOrders: 3,
      currency: 'USD',
      estimatedCommission: '4.50',
    });
    await recordOrder(ctx, 'US', {
      accountId,
      provider: 'manual',
      externalOrderId: 'ord-1',
      orderStatus: 'completed',
      currency: 'USD',
      gmv: '19.99',
      settledCommission: '1.50',
      orderedAt: '2026-11-20T10:00:00Z',
      observedAt: '2026-12-10T00:00:00Z',
    });
    await recordCommissionStatement(ctx, 'US', {
      accountId,
      provider: 'manual',
      periodStart: '2026-11-01',
      periodEnd: '2026-11-30',
      status: 'settled',
      currency: 'USD',
      netCommission: '1.50',
      observedAt: '2026-12-10T00:00:00Z',
    });
    return { db, accountId };
  })();
  return shared;
}

afterAll(async () => {
  if (shared) await (await shared).db.drop();
});

affiliateProviderContract('manual imports', async () => ({
  provider: new ManualCatalogProvider((await fixture()).db.pool),
}));

describe('manual analytics', async () => {
  const { db, accountId } = await fixture();
  analyticsProviderContract(
    'manual imports',
    () => Promise.resolve({ provider: new ManualAnalyticsProvider(db.pool) }),
    {
      accountId,
      market: 'US',
      providerPostIds: ['post-us-1'],
      from: '2026-11-01',
      to: '2026-12-15',
    },
  );

  it('returns imported values as recorded, without inventing missing ones', async () => {
    const provider = new ManualAnalyticsProvider(db.pool);
    const { items } = await provider.getPublicationMetrics({
      market: 'US',
      accountId,
      providerPostIds: ['post-us-1'],
    });
    expect(items[0]?.metrics).toEqual({ views: 900, productClicks: 40, attributedOrders: 3 });
    expect(items[0]?.money).toEqual({ currency: 'USD', estimatedCommission: '4.50' });
    const orders = await provider.getAffiliateOrders({
      market: 'US',
      accountId,
      from: '2026-11-01',
      to: '2026-11-30',
    });
    expect(orders.items).toEqual([
      expect.objectContaining({
        externalOrderId: 'ord-1',
        settledCommission: '1.50',
        gmv: '19.99',
      }),
    ]);
    expect(orders.items[0]).not.toHaveProperty('estimatedCommission');
  });

  it('is a push provider, so discovery will not re-ingest it', () => {
    expect(new ManualCatalogProvider(db.pool).ingestion).toBe('push');
  });
});

describe('capability sync', () => {
  const capabilityRows = async (db: TestDatabase) =>
    (
      await db.pool.query<{
        provider: string;
        capability: string;
        status: string;
        market: string | null;
      }>(
        `SELECT c.provider, c.capability, c.status, m.code AS market
           FROM provider_capabilities c LEFT JOIN markets m ON m.id = c.market_id
          ORDER BY 1, 2, 4`,
      )
    ).rows;

  it('writes registered and declared capabilities, and removes providers no longer registered', async () => {
    const { db } = await fixture();
    const withMocks = createProviderRegistry({
      pool: db.pool,
      nodeEnv: 'test',
      mockProviders: true,
    });
    const result = await syncCapabilities(db.pool, withMocks);
    expect(result.failed).toEqual([]);
    expect(result.providers).toEqual(['manual', 'meta_muse', 'mock', 'tiktok', 'tiktok_shop']);

    const rows = await capabilityRows(db);
    expect(rows).toContainEqual({
      provider: 'tiktok',
      capability: CAPABILITY.productAssociation,
      status: 'not_supported',
      market: 'ID',
    });
    expect(rows).toContainEqual({
      provider: 'tiktok',
      capability: CAPABILITY.directPost,
      status: 'requires_approval',
      market: 'US',
    });
    expect(rows).toContainEqual({
      provider: 'manual',
      capability: CAPABILITY.manualProducts,
      status: 'available',
      market: 'ID',
    });
    expect(
      rows.filter((r) => r.provider === 'tiktok_shop').every((r) => r.status === 'unknown'),
    ).toBe(true);

    await syncCapabilities(
      db.pool,
      createProviderRegistry({ pool: db.pool, nodeEnv: 'test', mockProviders: false }),
    );
    expect((await capabilityRows(db)).some((r) => r.provider === 'mock')).toBe(false);
  });

  it('keeps the last known capabilities of a provider whose check fails', async () => {
    const { db } = await fixture();
    const healthy = createProviderRegistry({ pool: db.pool, nodeEnv: 'test', mockProviders: true });
    await syncCapabilities(db.pool, healthy);
    const before = (await capabilityRows(db)).filter((r) => r.provider === 'mock');

    const failing: ProviderRegistry = {
      ...healthy,
      affiliate: [
        new ManualCatalogProvider(db.pool),
        new MockAffiliateProvider({ faults: { getCapabilities: { kind: 'transient' } } }),
      ],
    };
    const result = await syncCapabilities(db.pool, failing);
    expect(result.failed).toEqual([
      { provider: 'mock', error: 'mock fault injected in getCapabilities: transient' },
    ]);
    expect((await capabilityRows(db)).filter((r) => r.provider === 'mock')).toEqual(before);
  });
});
