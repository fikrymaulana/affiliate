import type { MarketCode } from '@autopilot/contracts';
import type {
  AnalyticsProvider,
  MetricsQuery,
  OrderQuery,
  ProviderCommissionStatement,
  ProviderMetricSnapshot,
  ProviderOrder,
  StatementQuery,
} from '../interfaces.js';
import {
  CAPABILITY,
  MARKET_CURRENCY,
  requireCapability,
  type Capability,
  type ProviderPage,
} from '../types.js';
import { MockAffiliateProvider, mockOrders } from './affiliate.js';
import { capabilities, Faults, hashInt, MOCK_ID, money, type MockOptions } from './support.js';

/**
 * Deterministic analytics. Metrics are derived from the post ID so repeated reads agree.
 * Clicks never exceed views and orders never exceed clicks.
 */
export class MockAnalyticsProvider implements AnalyticsProvider {
  readonly id = MOCK_ID;
  readonly ingestion = 'pull' as const;
  private readonly seed: string;
  private readonly now: () => Date;
  private readonly faults: Faults;
  private readonly overrides: MockOptions['capabilityOverrides'];
  private readonly catalogSource: MockAffiliateProvider;

  constructor(options: MockOptions = {}) {
    this.seed = options.seed ?? 'mock';
    this.now = options.now ?? (() => new Date());
    this.faults = new Faults(options.faults);
    this.overrides = options.capabilityOverrides;
    this.catalogSource = new MockAffiliateProvider({ seed: this.seed, now: this.now });
  }

  getCapabilities(accountId: string, market: MarketCode): Promise<Capability[]> {
    this.faults.before('getCapabilities');
    return Promise.resolve(
      capabilities(
        [CAPABILITY.videoMetrics, CAPABILITY.orders, CAPABILITY.commissionStatements],
        market,
        this.now(),
        this.overrides,
        accountId,
      ),
    );
  }

  async getPublicationMetrics(input: MetricsQuery): Promise<ProviderPage<ProviderMetricSnapshot>> {
    this.faults.before('getPublicationMetrics');
    requireCapability(
      this.id,
      await this.getCapabilities(input.accountId, input.market),
      CAPABILITY.videoMetrics,
    );
    const observedAt = this.now().toISOString();
    const items = input.providerPostIds.map((postId): ProviderMetricSnapshot => {
      const h = hashInt(`${this.seed}:${postId}`);
      const views = 200 + (h % 20_000);
      const productClicks = Math.floor(views * (((h >>> 8) % 40) / 1000));
      const attributedOrders = Math.floor(productClicks * (((h >>> 16) % 80) / 1000));
      const commission = attributedOrders * (input.market === 'ID' ? 12_000 : 1.5);
      return {
        providerPostId: postId,
        metricWindow: 'lifetime',
        attributionWindow: 'mock-7d-click',
        metrics: {
          views,
          likes: Math.floor(views * 0.06),
          comments: Math.floor(views * 0.004),
          shares: Math.floor(views * 0.002),
          productClicks,
          attributedOrders,
        },
        money: {
          currency: MARKET_CURRENCY[input.market],
          estimatedCommission: money(commission, input.market),
        },
        rawMetricNames: {
          views: 'mock_views',
          productClicks: 'mock_product_clicks',
          attributedOrders: 'mock_orders',
        },
        observedAt,
      };
    });
    return { items, nextCursor: null };
  }

  async getAffiliateOrders(input: OrderQuery): Promise<ProviderPage<ProviderOrder>> {
    this.faults.before('getAffiliateOrders');
    requireCapability(
      this.id,
      await this.getCapabilities(input.accountId, input.market),
      CAPABILITY.orders,
    );
    const catalog = (await this.catalogSource.searchProducts({ market: input.market, limit: 100 }))
      .items;
    return { items: mockOrders(this.seed, catalog, input, this.now()), nextCursor: null };
  }

  async getCommissionStatements(
    input: StatementQuery,
  ): Promise<ProviderPage<ProviderCommissionStatement>> {
    this.faults.before('getCommissionStatements');
    requireCapability(
      this.id,
      await this.getCapabilities(input.accountId, input.market),
      CAPABILITY.commissionStatements,
    );
    const items: ProviderCommissionStatement[] = [];
    const end = new Date(input.to);
    for (let month = new Date(`${input.from.slice(0, 7)}-01T00:00:00Z`); month <= end;) {
      const next = new Date(Date.UTC(month.getUTCFullYear(), month.getUTCMonth() + 1, 1));
      const periodEnd = new Date(next.getTime() - 86_400_000).toISOString().slice(0, 10);
      const gross =
        (hashInt(`${this.seed}:${input.accountId}:${periodEnd}`) % 500) *
        (input.market === 'ID' ? 1_000 : 0.1);
      const closed = next.getTime() <= this.now().getTime();
      items.push({
        externalStatementId: `mock-stmt-${input.accountId.slice(0, 8)}-${periodEnd.slice(0, 7)}`,
        periodStart: month.toISOString().slice(0, 10),
        periodEnd,
        status: closed ? 'settled' : 'estimated',
        currency: MARKET_CURRENCY[input.market],
        grossCommission: money(gross, input.market),
        netCommission: money(gross, input.market),
        observedAt: this.now().toISOString(),
      });
      month = next;
    }
    return { items, nextCursor: null };
  }
}
