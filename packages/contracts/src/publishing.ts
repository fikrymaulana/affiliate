import { z } from 'zod';
import {
  CostCategory,
  MarketCode,
  OrderStatus,
  ProductLinkStatus,
  PublicationStatus,
} from './enums.js';
import {
  CurrencyCode,
  DateOnly,
  DateTime,
  Decimal,
  JsonObject,
  page,
  Rate,
  Uuid,
  Version,
} from './primitives.js';

export const PublicationInput = z.object({
  videoId: Uuid,
  accountId: Uuid,
  affiliateLinkId: Uuid.optional(),
  caption: z.string().max(4000).optional(),
  scheduledAt: DateTime,
});

export const CreatorActionInput = z.object({
  version: Version,
  posted: z.boolean(),
  providerPostId: z.string().max(255).optional(),
  productLinkStatus: z.enum(['not_attached', 'attached_by_creator']),
  note: z.string().optional(),
});

export const Publication = z.object({
  id: Uuid,
  videoId: Uuid,
  accountId: Uuid,
  market: MarketCode,
  affiliateLinkId: Uuid.nullable(),
  provider: z.string(),
  publishMode: z.enum(['draft', 'direct']).nullable(),
  status: PublicationStatus,
  statusReason: z.string().nullable(),
  gateResult: JsonObject,
  productLinkStatus: ProductLinkStatus,
  caption: z.string().nullable(),
  scheduledAt: DateTime.nullable(),
  publishedAt: DateTime.nullable(),
  providerPublishId: z.string().nullable(),
  providerPostId: z.string().nullable(),
  creatorActionConfirmedAt: DateTime.nullable(),
  lastReconciledAt: DateTime.nullable(),
  idempotencyKey: z.string(),
  version: z.number().int(),
  createdAt: DateTime,
});
export type Publication = z.infer<typeof Publication>;
export const PublicationPage = page(Publication);

const Count = z.number().int().min(0);

export const AnalyticsSnapshotInput = z.object({
  publicationId: Uuid,
  provider: z.string().min(1).max(80),
  observedAt: DateTime,
  providerUpdatedAt: DateTime.optional(),
  metricWindow: z.string().min(1).max(80),
  attributionWindow: z.string().max(80).optional(),
  views: Count.optional(),
  likes: Count.optional(),
  comments: Count.optional(),
  shares: Count.optional(),
  watchTimeSeconds: z.number().min(0).optional(),
  completionRate: Rate.optional(),
  productClicks: Count.optional(),
  attributedOrders: Count.optional(),
  currency: CurrencyCode.optional(),
  attributedRevenue: Decimal.optional(),
  estimatedCommission: Decimal.optional(),
  settledCommission: Decimal.optional(),
  rawMetricNames: JsonObject.optional(),
  rawMetrics: JsonObject.optional(),
  sourceRef: z.string().optional(),
});
export type AnalyticsSnapshotInput = z.infer<typeof AnalyticsSnapshotInput>;

// allOf(AnalyticsSnapshotInput, …): metrics a provider did not report are omitted, never null.
export const AnalyticsSnapshot = AnalyticsSnapshotInput.extend({
  id: Uuid,
  market: MarketCode,
  importBatchId: Uuid.nullable().optional(),
});
export type AnalyticsSnapshot = z.infer<typeof AnalyticsSnapshot>;
export const AnalyticsSnapshotPage = page(AnalyticsSnapshot);

export const AffiliateOrder = z.object({
  id: Uuid,
  market: MarketCode,
  accountId: Uuid,
  provider: z.string(),
  externalOrderId: z.string(),
  productId: Uuid.nullable(),
  affiliateLinkId: Uuid.nullable(),
  publicationId: Uuid.nullable(),
  orderStatus: OrderStatus,
  quantity: z.number().int().nullable(),
  currency: CurrencyCode,
  gmv: Decimal.nullable(),
  estimatedCommission: Decimal.nullable(),
  settledCommission: Decimal.nullable(),
  attributionWindow: z.string().nullable(),
  orderedAt: DateTime.nullable(),
  settledAt: DateTime.nullable(),
  observedAt: DateTime,
});
export const AffiliateOrderPage = page(AffiliateOrder);

export const OperatingCostInput = z
  .object({
    market: MarketCode,
    category: CostCategory,
    description: z.string().min(1),
    amount: Decimal,
    currency: CurrencyCode,
    amountMarketCurrency: Decimal.optional(),
    fxRate: z.number().positive().optional(),
    fxSource: z.string().optional(),
    periodStart: DateOnly,
    periodEnd: DateOnly,
    source: z.enum(['manual', 'provider_invoice', 'metered']).default('manual'),
    reference: z.string().optional(),
  })
  .refine((v) => (v.amountMarketCurrency === undefined) === (v.fxRate === undefined), {
    message: 'amountMarketCurrency and fxRate must be provided together',
  })
  .refine((v) => v.periodEnd >= v.periodStart, {
    message: 'periodEnd must not precede periodStart',
  });
export type OperatingCostInput = z.infer<typeof OperatingCostInput>;

export const OperatingCost = z.object({
  id: Uuid,
  market: MarketCode,
  category: CostCategory,
  description: z.string(),
  amount: Decimal,
  currency: CurrencyCode,
  amountMarketCurrency: Decimal.optional(),
  fxRate: z.number().optional(),
  fxSource: z.string().optional(),
  periodStart: DateOnly,
  periodEnd: DateOnly,
  source: z.enum(['manual', 'provider_invoice', 'metered']),
  reference: z.string().optional(),
  createdBy: z.string().nullable(),
  createdAt: DateTime,
});
export const OperatingCostPage = page(OperatingCost);

export const AnalyticsSummary = z.object({
  market: MarketCode,
  currency: CurrencyCode,
  from: DateOnly,
  to: DateOnly,
  groupBy: z.string(),
  rows: z.array(
    z.object({
      key: z.string(),
      label: z.string().optional(),
      attributionWindow: z.string(),
      metricWindow: z.string(),
      sampleSize: z.number().int(),
      views: z.number().int().nullable().optional(),
      productClicks: z.number().int().nullable().optional(),
      attributedOrders: z.number().int().nullable().optional(),
      estimatedCommission: Decimal.nullable().optional(),
      settledCommission: Decimal.nullable().optional(),
      ctr: z.number().nullable().optional(),
      cvr: z.number().nullable().optional(),
      epc: Decimal.nullable().optional(),
      operatingCost: Decimal.nullable().optional(),
      netContribution: z.string().nullable().optional(),
    }),
  ),
  totals: z.object({
    settledCommission: z.string().nullable(),
    operatingCost: Decimal,
    netContribution: z.string().nullable(),
    notes: z.array(z.string()),
  }),
});
