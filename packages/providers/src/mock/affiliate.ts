import type { MarketCode } from '@autopilot/contracts';
import { ProviderError } from '../errors.js';
import type {
  AffiliateLinkInput,
  AffiliateLinkResult,
  AffiliateMarketplaceProvider,
  CommissionTerms,
  OrderQuery,
  ProductCandidate,
  ProductLookupInput,
  ProductSearchInput,
  ProviderOrder,
} from '../interfaces.js';
import {
  CAPABILITY,
  MARKET_CURRENCY,
  requireCapability,
  type Capability,
  type ProviderPage,
} from '../types.js';
import {
  capabilities,
  Faults,
  hashInt,
  MOCK_ID,
  MOCK_ORIGIN,
  money,
  seededRandom,
  sha256,
  type MockOptions,
} from './support.js';

const ADJECTIVES = [
  'Portable',
  'Foldable',
  'Rechargeable',
  'Compact',
  'Silicone',
  'Magnetic',
  'Wireless',
  'Stainless',
];
const NOUNS: Record<string, string[]> = {
  'Home and Kitchen': ['Blender', 'Spice Rack', 'Food Container', 'Knife Sharpener', 'Dish Rack'],
  'Gadgets and Technology': [
    'Phone Stand',
    'Cable Organizer',
    'Desk Lamp',
    'Power Bank',
    'Webcam Cover',
  ],
  'Beauty and Personal Care': ['Hair Clip Set', 'Makeup Brush Cleaner', 'Mirror', 'Nail Kit'],
  'Parenting and Kids': ['Snack Cup', 'Bath Toy Set', 'Drawing Board', 'Bottle Brush'],
  'Fitness and Wellness': ['Resistance Band', 'Water Bottle', 'Yoga Strap', 'Massage Ball'],
  'Travel and Lifestyle': ['Packing Cube', 'Neck Pillow', 'Luggage Tag', 'Toiletry Bag'],
};
const CATEGORIES = Object.keys(NOUNS);

const AFFILIATE_CAPABILITIES = [
  CAPABILITY.productSearch,
  CAPABILITY.commissionTerms,
  CAPABILITY.createLink,
  CAPABILITY.orders,
];

interface MockProduct extends ProductCandidate {
  collaborationType: 'open' | 'targeted';
}

/**
 * Deterministic affiliate marketplace. The catalog is generated from the seed, so the same seed
 * always yields the same products. About a fifth of products have no commission data and some
 * have no rating, so callers exercise their handling of unknown values.
 */
export class MockAffiliateProvider implements AffiliateMarketplaceProvider {
  readonly id = MOCK_ID;
  readonly ingestion = 'pull' as const;
  private readonly seed: string;
  private readonly now: () => Date;
  private readonly faults: Faults;
  private readonly catalogSize: number;
  private readonly overrides: MockOptions['capabilityOverrides'];
  private readonly catalogs = new Map<MarketCode, MockProduct[]>();

  constructor(options: MockOptions & { catalogSize?: number } = {}) {
    this.seed = options.seed ?? 'mock';
    this.now = options.now ?? (() => new Date());
    this.faults = new Faults(options.faults);
    this.catalogSize = options.catalogSize ?? 40;
    this.overrides = options.capabilityOverrides;
  }

  getCapabilities(market: MarketCode): Promise<Capability[]> {
    this.faults.before('getCapabilities');
    return Promise.resolve(
      capabilities(AFFILIATE_CAPABILITIES, market, this.now(), this.overrides),
    );
  }

  private async require(
    market: MarketCode,
    name: (typeof AFFILIATE_CAPABILITIES)[number],
  ): Promise<void> {
    requireCapability(this.id, await this.getCapabilities(market), name);
  }

  private catalog(market: MarketCode): MockProduct[] {
    let items = this.catalogs.get(market);
    if (items) return items;
    const random = seededRandom(`${this.seed}:${market}`);
    const observedAt = this.now().toISOString();
    items = Array.from({ length: this.catalogSize }, (_, i): MockProduct => {
      const category = CATEGORIES[Math.floor(random() * CATEGORIES.length)] as string;
      const nouns = NOUNS[category] as string[];
      const title = `${ADJECTIVES[Math.floor(random() * ADJECTIVES.length)]} ${nouns[Math.floor(random() * nouns.length)]}`;
      const externalProductId = `mock-${market.toLowerCase()}-${String(i).padStart(4, '0')}`;
      const usd = 5 + random() * 95;
      const hasCommission = random() > 0.2;
      const hasRating = random() > 0.3;
      return {
        market,
        provider: MOCK_ID,
        externalProductId,
        title,
        sellerName: `Mock Seller ${1 + Math.floor(random() * 12)}`,
        productUrl: `${MOCK_ORIGIN}/${market.toLowerCase()}/products/${externalProductId}`,
        currency: MARKET_CURRENCY[market],
        price: money(market === 'ID' ? usd * 16_000 : usd, market),
        ...(hasCommission
          ? { commissionRate: Math.round((0.02 + random() * 0.23) * 100) / 100 }
          : {}),
        availability: random() > 0.1 ? 'available' : 'limited',
        ...(hasRating
          ? {
              rating: Math.round((3 + random() * 2) * 10) / 10,
              reviewCount: Math.floor(random() * 5_000),
            }
          : {}),
        sourceUrl: `${MOCK_ORIGIN}/${market.toLowerCase()}/products/${externalProductId}`,
        evidenceType: 'mock',
        observedAt,
        categoryHint: category,
        evidence: { mock: true, seed: this.seed },
        collaborationType: random() > 0.8 ? 'targeted' : 'open',
      };
    });
    this.catalogs.set(market, items);
    return items;
  }

  private static strip({
    collaborationType: _ignored,
    ...candidate
  }: MockProduct): ProductCandidate {
    return candidate;
  }

  async searchProducts(input: ProductSearchInput): Promise<ProviderPage<ProductCandidate>> {
    this.faults.before('searchProducts');
    await this.require(input.market, CAPABILITY.productSearch);
    const keywords = input.keywords?.toLowerCase();
    const matches = this.catalog(input.market).filter(
      (p) =>
        (!keywords || p.title.toLowerCase().includes(keywords)) &&
        (!input.categoryHint || p.categoryHint === input.categoryHint),
    );
    const offset = input.cursor ? Number.parseInt(input.cursor, 10) : 0;
    if (!Number.isInteger(offset) || offset < 0) {
      throw new ProviderError(this.id, 'invalid_request', 'invalid cursor');
    }
    const items = matches
      .slice(offset, offset + input.limit)
      .map((p) => MockAffiliateProvider.strip(p));
    const next = offset + input.limit;
    return { items, nextCursor: next < matches.length ? String(next) : null };
  }

  async getProduct(input: ProductLookupInput): Promise<ProductCandidate | null> {
    this.faults.before('getProduct');
    await this.require(input.market, CAPABILITY.productSearch);
    const found = this.catalog(input.market).find(
      (p) => p.externalProductId === input.externalProductId,
    );
    return found ? MockAffiliateProvider.strip(found) : null;
  }

  async getCommissionTerms(input: ProductLookupInput): Promise<CommissionTerms | null> {
    this.faults.before('getCommissionTerms');
    await this.require(input.market, CAPABILITY.commissionTerms);
    const product = this.catalog(input.market).find(
      (p) => p.externalProductId === input.externalProductId,
    );
    if (!product || product.commissionRate === undefined) return null;
    return {
      market: input.market,
      externalProductId: product.externalProductId,
      collaborationType: product.collaborationType,
      commissionRate: product.commissionRate,
      currency: product.currency,
      sourceUrl: product.sourceUrl,
      observedAt: this.now().toISOString(),
    };
  }

  async createAffiliateLink(input: AffiliateLinkInput): Promise<AffiliateLinkResult> {
    this.faults.before('createAffiliateLink');
    await this.require(input.market, CAPABILITY.createLink);
    if (!this.catalog(input.market).some((p) => p.externalProductId === input.externalProductId)) {
      throw new ProviderError(
        this.id,
        'invalid_request',
        `unknown product ${input.externalProductId}`,
      );
    }
    const token = sha256(`${this.seed}:${input.accountId}:${input.externalProductId}`).slice(0, 16);
    return {
      url: `${MOCK_ORIGIN}/${input.market.toLowerCase()}/l/${token}`,
      externalLinkId: `mock-link-${token}`,
      trackingCode: `mock-${token.slice(0, 8)}`,
    };
  }

  async getOrders(input: OrderQuery): Promise<ProviderPage<ProviderOrder>> {
    this.faults.before('getOrders');
    await this.require(input.market, CAPABILITY.orders);
    return {
      items: mockOrders(this.seed, this.catalog(input.market), input, this.now()),
      nextCursor: null,
    };
  }
}

/** Deterministic orders: 0–2 per day per account, attributed to catalog products. */
export function mockOrders(
  seed: string,
  catalog: ProductCandidate[],
  query: OrderQuery,
  now: Date,
): ProviderOrder[] {
  const orders: ProviderOrder[] = [];
  const end = new Date(query.to);
  for (let day = new Date(query.from); day <= end; day = new Date(day.getTime() + 86_400_000)) {
    const date = day.toISOString().slice(0, 10);
    const count = hashInt(`${seed}:${query.accountId}:${date}`) % 3;
    for (let n = 0; n < count; n += 1) {
      const key = `${seed}:${query.accountId}:${date}:${n}`;
      const product = catalog[hashInt(key) % catalog.length];
      if (!product?.price) continue;
      const gmv = Number(product.price);
      const rate = product.commissionRate ?? 0.05;
      const settled = day.getTime() < now.getTime() - 14 * 86_400_000;
      orders.push({
        externalOrderId: `mock-order-${sha256(key).slice(0, 12)}`,
        orderStatus: settled ? 'completed' : 'pending',
        externalProductId: product.externalProductId,
        quantity: 1,
        currency: product.currency,
        gmv: money(gmv, query.market),
        estimatedCommission: money(gmv * rate, query.market),
        ...(settled
          ? {
              settledCommission: money(gmv * rate, query.market),
              settledAt: `${date}T12:00:00.000Z`,
            }
          : {}),
        attributionWindow: 'mock-7d-click',
        orderedAt: `${date}T08:00:00.000Z`,
        observedAt: now.toISOString(),
      });
    }
  }
  return orders;
}
