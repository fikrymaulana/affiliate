import { z } from 'zod';
import {
  Availability,
  EligibilityStatus,
  ImportKind,
  MarketCode,
  ProductLifecycleStatus,
} from './enums.js';
import {
  CurrencyCode,
  DateTime,
  Decimal,
  JsonObject,
  NullableScore,
  page,
  Rate,
  ScoreValue,
  Uuid,
} from './primitives.js';

export const ImportBatch = z.object({
  id: Uuid,
  market: MarketCode,
  provider: z.string(),
  kind: ImportKind,
  sourceName: z.string(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  rowCount: z.number().int().min(0),
  acceptedCount: z.number().int().min(0),
  rejectedCount: z.number().int().min(0),
  report: z
    .object({
      rejected: z
        .array(z.object({ row: z.number().int().min(1), errors: z.array(z.string()) }))
        .optional(),
    })
    .optional(),
  createdBy: z.string().nullable(),
  createdAt: DateTime,
});
export const ImportBatchPage = page(ImportBatch);

export const ProductObservationInput = z.object({
  market: MarketCode,
  provider: z.string().min(1).max(80),
  externalProductId: z.string().min(1).max(255),
  nicheId: Uuid.optional(),
  title: z.string().min(1),
  description: z.string().optional(),
  sellerName: z.string().optional(),
  productUrl: z.url().optional(),
  imageUrl: z.url().optional(),
  currency: CurrencyCode,
  price: Decimal.optional(),
  commissionRate: Rate.optional(),
  commissionFixed: Decimal.optional(),
  availability: Availability.optional(),
  rating: z.number().min(0).max(5).optional(),
  reviewCount: z.number().int().min(0).optional(),
  salesIndicator: z.string().optional(),
  sourceUrl: z.url(),
  evidenceType: z.string().min(1).max(60),
  observedAt: DateTime.optional(),
  evidence: JsonObject.optional(),
});
export type ProductObservationInput = z.infer<typeof ProductObservationInput>;

export const ProductObservation = z.object({
  id: Uuid,
  productId: Uuid,
  currency: CurrencyCode,
  price: Decimal.nullable(),
  commissionRate: z.number().min(0).max(1).nullable(),
  commissionFixed: Decimal.nullable(),
  rating: z.number().nullable(),
  reviewCount: z.number().int().nullable(),
  salesIndicator: z.string().nullable(),
  availability: Availability.nullable(),
  sourceUrl: z.string(),
  evidenceType: z.string(),
  importBatchId: Uuid.nullable(),
  observedAt: DateTime,
});
export type ProductObservation = z.infer<typeof ProductObservation>;
export const ProductObservationPage = page(ProductObservation);

export const ScoreComponents = z.object({
  demand: NullableScore,
  commission: NullableScore,
  demonstration: NullableScore,
  price: NullableScore,
  competition: NullableScore,
  seller: NullableScore,
});

export const ProductScore = z.object({
  id: Uuid,
  productId: Uuid,
  market: MarketCode,
  campaignId: Uuid.nullable(),
  modelVersion: z.string(),
  components: ScoreComponents,
  totalScore: ScoreValue,
  confidence: ScoreValue,
  rationale: z.string(),
  evidenceRefs: z.array(Uuid),
  scoredAt: DateTime,
});
export type ProductScore = z.infer<typeof ProductScore>;
export const ProductScorePage = page(ProductScore);

export const Product = z.object({
  id: Uuid,
  market: MarketCode,
  nicheId: Uuid.nullable(),
  provider: z.string(),
  externalProductId: z.string(),
  title: z.string(),
  description: z.string().nullable(),
  sellerName: z.string().nullable(),
  productUrl: z.string().nullable(),
  imageUrl: z.string().nullable(),
  currency: CurrencyCode,
  currentPrice: Decimal.nullable(),
  commissionRate: z.number().min(0).max(1).nullable(),
  commissionFixed: Decimal.nullable(),
  availability: Availability,
  eligibilityStatus: EligibilityStatus,
  lifecycleStatus: ProductLifecycleStatus,
  firstSeenAt: DateTime,
  lastSeenAt: DateTime,
  lastVerifiedAt: DateTime.nullable(),
  isFresh: z.boolean(),
  latestObservation: ProductObservation.nullable(),
  latestScore: ProductScore.nullable(),
  version: z.number().int(),
});
export type Product = z.infer<typeof Product>;
export const ProductPage = page(Product);

export const ScoringModel = z.object({
  version: z.string(),
  description: z.string().nullable(),
  weights: z.object({
    demand: z.number(),
    commission: z.number(),
    demonstration: z.number(),
    price: z.number(),
    competition: z.number(),
    seller: z.number(),
  }),
  normalization: JsonObject,
  isActive: z.boolean(),
  createdAt: DateTime,
});
export const ScoringModelPage = page(ScoringModel);
