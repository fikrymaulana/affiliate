import type { MarketCode, ProductObservationInput } from '@autopilot/contracts';
import type { Capability, ProviderInfo, ProviderPage } from './types.js';

// Interfaces from docs/INTEGRATION-CONTRACTS.md. Optional methods may be absent; when present but
// not authorized for the market/account they must throw a ProviderError, never return guesses.

// ---- affiliate marketplace -------------------------------------------------------------------

/**
 * A product as observed at a source. Same shape as a product observation, so it can be recorded
 * without translation. Unknown values are omitted, never filled with defaults.
 */
export type ProductCandidate = Omit<ProductObservationInput, 'nicheId'> & {
  observedAt: string;
  /** Free-text category from the source, if any; mapped to a niche by the caller. */
  categoryHint?: string;
};

export interface ProductSearchInput {
  market: MarketCode;
  keywords?: string;
  categoryHint?: string;
  limit: number;
  cursor?: string;
}

export interface ProductLookupInput {
  market: MarketCode;
  externalProductId: string;
}

export interface CommissionTerms {
  market: MarketCode;
  externalProductId: string;
  /** Open collaborations are visible to all creators; targeted ones override them. */
  collaborationType: 'open' | 'targeted' | 'unknown';
  commissionRate?: number;
  commissionFixed?: string;
  currency: string;
  validUntil?: string;
  sourceUrl: string;
  observedAt: string;
}

export interface AffiliateLinkInput {
  market: MarketCode;
  accountId: string;
  externalProductId: string;
  idempotencyKey: string;
}

export interface AffiliateLinkResult {
  url: string;
  externalLinkId?: string;
  trackingCode?: string;
  expiresAt?: string;
}

export interface OrderQuery {
  market: MarketCode;
  accountId: string;
  from: string;
  to: string;
  cursor?: string;
}

export interface ProviderOrder {
  externalOrderId: string;
  orderStatus: 'pending' | 'completed' | 'cancelled' | 'refunded' | 'unknown';
  externalProductId?: string;
  quantity?: number;
  currency: string;
  gmv?: string;
  estimatedCommission?: string;
  settledCommission?: string;
  attributionWindow?: string;
  orderedAt?: string;
  settledAt?: string;
  providerUpdatedAt?: string;
  observedAt: string;
}

export interface AffiliateMarketplaceProvider extends ProviderInfo {
  getCapabilities(market: MarketCode): Promise<Capability[]>;
  searchProducts(input: ProductSearchInput): Promise<ProviderPage<ProductCandidate>>;
  getProduct(input: ProductLookupInput): Promise<ProductCandidate | null>;
  getCommissionTerms?(input: ProductLookupInput): Promise<CommissionTerms | null>;
  createAffiliateLink?(input: AffiliateLinkInput): Promise<AffiliateLinkResult>;
  getOrders?(input: OrderQuery): Promise<ProviderPage<ProviderOrder>>;
}

// ---- publishing ------------------------------------------------------------------------------

export interface CreatorInfo {
  accountId: string;
  displayName?: string;
  /** Visibility options the creator may choose from; the request must use one of them. */
  privacyOptions: string[];
  canComment?: boolean;
  maxVideoDurationSeconds?: number;
}

export interface MediaReference {
  storageKey: string;
  sha256: string;
  sizeBytes: number;
  mimeType: string;
}

export interface DraftUploadInput {
  accountId: string;
  market: MarketCode;
  /** Provider-side de-duplication key; repeating it must not create a second upload. */
  idempotencyKey: string;
  media: MediaReference;
  caption?: string;
}

export interface DirectPublishInput extends DraftUploadInput {
  privacyLevel: string;
  /** Commercial-content disclosure; off by default on the platform, required for affiliate posts. */
  commercialContentDisclosure: boolean;
  allowComments?: boolean;
}

export type PublishOperationStatus =
  'processing' | 'awaiting_creator_action' | 'published' | 'failed';

export interface PublishOperation {
  publishId: string;
  status: PublishOperationStatus;
  providerPostId?: string;
  failureReason?: string;
}

export interface PublishingProvider extends ProviderInfo {
  getCapabilities(accountId: string, market: MarketCode): Promise<Capability[]>;
  getCreatorInfo?(accountId: string): Promise<CreatorInfo>;
  uploadDraft?(input: DraftUploadInput): Promise<PublishOperation>;
  publishDirect?(input: DirectPublishInput): Promise<PublishOperation>;
  /** Looks up an operation by publish ID, or by idempotency key when the ID was never received. */
  getPublishStatus?(input: {
    accountId: string;
    publishId?: string;
    idempotencyKey?: string;
  }): Promise<PublishOperation | null>;
}

// ---- analytics -------------------------------------------------------------------------------

export interface MetricsQuery {
  market: MarketCode;
  accountId: string;
  providerPostIds: string[];
}

export interface ProviderMetricSnapshot {
  providerPostId: string;
  metricWindow: string;
  attributionWindow?: string;
  /** Only metrics the provider actually returned; absent means not available. */
  metrics: Partial<
    Record<
      | 'views'
      | 'likes'
      | 'comments'
      | 'shares'
      | 'watchTimeSeconds'
      | 'completionRate'
      | 'productClicks'
      | 'attributedOrders',
      number
    >
  >;
  money?: {
    currency: string;
    attributedRevenue?: string;
    estimatedCommission?: string;
    settledCommission?: string;
  };
  /** normalized name → provider's own metric name. */
  rawMetricNames: Record<string, string>;
  providerUpdatedAt?: string;
  observedAt: string;
}

export interface StatementQuery {
  market: MarketCode;
  accountId: string;
  from: string;
  to: string;
}

export interface ProviderCommissionStatement {
  externalStatementId?: string;
  periodStart: string;
  periodEnd: string;
  status: 'estimated' | 'pending' | 'settled' | 'paid' | 'unknown';
  currency: string;
  grossCommission?: string;
  adjustments?: string;
  netCommission?: string;
  observedAt: string;
}

export interface AnalyticsProvider extends ProviderInfo {
  getCapabilities(accountId: string, market: MarketCode): Promise<Capability[]>;
  getPublicationMetrics?(input: MetricsQuery): Promise<ProviderPage<ProviderMetricSnapshot>>;
  getAffiliateOrders?(input: OrderQuery): Promise<ProviderPage<ProviderOrder>>;
  getCommissionStatements?(
    input: StatementQuery,
  ): Promise<ProviderPage<ProviderCommissionStatement>>;
}

// ---- media generation ------------------------------------------------------------------------

export interface MediaProvenance {
  provider: string;
  model: string;
  promptHash: string;
  generatedAt: string;
  /** Generated output is never evidence that a product depiction is accurate. */
  rights: 'generated' | 'licensed' | 'owned';
  isSynthetic: true;
}

export interface MediaAsset {
  kind: 'image' | 'voice' | 'video';
  mimeType: string;
  content: Buffer;
  sha256: string;
  durationSeconds?: number;
  width?: number;
  height?: number;
  provenance: MediaProvenance;
}

export interface ImageGenerationInput {
  prompt: string;
  width: number;
  height: number;
}

export interface VoiceGenerationInput {
  text: string;
  language: 'id-ID' | 'en-US';
  voice?: string;
}

export interface VideoGenerationInput {
  prompt: string;
  durationSeconds: number;
  width: number;
  height: number;
}

export interface MediaGenerationProvider extends ProviderInfo {
  getCapabilities(): Promise<Capability[]>;
  generateImage?(input: ImageGenerationInput): Promise<MediaAsset>;
  generateVoice?(input: VoiceGenerationInput): Promise<MediaAsset>;
  generateVideo?(input: VideoGenerationInput): Promise<MediaAsset>;
}

// ---- content generation ----------------------------------------------------------------------

export type Angle = 'problem' | 'before_after' | 'gift' | 'hack' | 'review' | 'other';

export interface ContentGenerationInput {
  market: MarketCode;
  language: 'id-ID' | 'en-US';
  angle: Angle;
  promptVersion: string;
  product: {
    title: string;
    /** Facts with their evidence; the only claims the output may make. */
    facts: { text: string; evidenceRef: string }[];
  };
  targetDurationSeconds: number;
}

export interface GeneratedScene {
  order: number;
  durationSeconds: number;
  visual: string;
  voiceover?: string;
  onScreenText?: string;
}

export interface GeneratedContent {
  hook: string;
  openingVisual: string;
  script: string;
  storyboard: GeneratedScene[];
  voiceoverText: string;
  onScreenText: string[];
  caption: string;
  hashtags: string[];
  cta: string;
  disclosureText: string;
  claimEvidence: { claim: string; evidenceRefs: string[] }[];
  provider: string;
  modelVersion: string;
  promptHash: string;
  usage?: { inputTokens: number; outputTokens: number; costEstimate?: string; currency?: string };
}

export interface ContentGenerationProvider extends ProviderInfo {
  getCapabilities(): Promise<Capability[]>;
  generatePackage(input: ContentGenerationInput): Promise<GeneratedContent>;
}
