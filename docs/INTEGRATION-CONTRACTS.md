# Integration Contracts

This document defines provider boundaries. Implement adapters, not provider-specific assumptions in domain logic.

## 1. Provider capability model

Every provider adapter must expose capability discovery and return explicit unsupported/unauthorized states.

```ts
type CapabilityStatus =
  | "available"
  | "requires_authorization"
  | "requires_approval"
  | "not_supported"
  | "unknown";

interface Capability {
  name: string;
  status: CapabilityStatus;
  market: "ID" | "US";
  evidenceUrl?: string;
  checkedAt: string;
  notes?: string;
}
```

## 2. Affiliate marketplace adapter

```ts
interface AffiliateMarketplaceProvider {
  getCapabilities(market: MarketCode): Promise<Capability[]>;
  searchProducts(input: ProductSearchInput): Promise<ProviderPage<ProductCandidate>>;
  getProduct(input: ProductLookupInput): Promise<ProductCandidate | null>;
  getCommissionTerms?(input: ProductLookupInput): Promise<CommissionTerms | null>;
  createAffiliateLink?(input: AffiliateLinkInput): Promise<AffiliateLinkResult>;
  getOrders?(input: OrderQuery): Promise<ProviderPage<AffiliateOrder>>;
  getShowcaseProducts?(input: ShowcaseQuery): Promise<ProviderPage<ShowcaseProduct>>;
}
```

Rules:
- Methods marked optional must not be assumed available.
- Each provider result includes source URL, provider ID, observed time and raw evidence reference.
- Do not fabricate commission or sales indicators.
- Treat unavailable data as `null` plus an explicit reason.
- Store provider-specific raw payload in a restricted evidence store, after removing secrets/PII.

### TikTok Shop Affiliate API boundary

Official Affiliate APIs exist for seller, creator affiliate and partner workflows. The app category, scopes, market and creator authorization determine access. Product collaboration may be required before some creator showcase operations. The integration must confirm the actual creator-side capability and market availability in the developer/partner console before coding a live adapter.

Do not assume a general public endpoint exists for arbitrary cross-market product discovery by any creator. Build a mock adapter first. Add real endpoints only from the official API reference and approved app scopes.

Reference: https://partner.tiktokshop.com/docv2/page/affiliate-integration

## 3. Content publishing adapter

```ts
type PublishMode = "disabled" | "draft" | "direct";

interface PublishingProvider {
  getCapabilities(accountId: string): Promise<Capability[]>;
  getCreatorInfo?(accountId: string): Promise<CreatorInfo>;
  uploadDraft?(input: DraftUploadInput): Promise<PublishOperation>;
  publishDirect?(input: DirectPublishInput): Promise<PublishOperation>;
  getPublishStatus?(publishId: string): Promise<PublishStatus>;
}
```

TikTok Content Posting API:
- Direct Post uses `video.publish`.
- Draft upload uses `video.upload`.
- User authorization and approved scopes are required.
- Direct Post requires creator-info retrieval and creator-facing privacy/interaction settings as documented.
- App audit is required to remove private-only restrictions on unaudited direct posts.
- Daily posting caps, pending draft limits, verified media URL domains and media requirements apply.
- An upload-to-draft is not equivalent to published content.
- Content Posting API does not by itself prove affiliate product attachment or shoppable-cart association. Treat that as a separate capability requiring official evidence.

References:
- https://developers.tiktok.com/docs/en/content-posting-api-overview
- https://developers.tiktok.com/docs/en/content-posting-api-get-started
- https://developers.tiktok.com/docs/en/content-posting-api-get-started-upload-content

## 4. Analytics adapter

```ts
interface AnalyticsProvider {
  getCapabilities(accountId: string): Promise<Capability[]>;
  getPublicationMetrics?(input: MetricsQuery): Promise<ProviderPage<MetricSnapshot>>;
  getAffiliateOrders?(input: OrderQuery): Promise<ProviderPage<AffiliateOrder>>;
  getCommissionStatements?(input: StatementQuery): Promise<ProviderPage<CommissionStatement>>;
}
```

Use only metrics returned by authorized endpoints or owner-provided exports. Persist:
- provider metric name
- normalized metric name
- attribution window
- currency
- observed timestamp
- provider update timestamp
- source payload reference

Do not infer attributed sales from views or clicks.

## 5. Media generation adapters

```ts
interface MediaGenerationProvider {
  getCapabilities(): Promise<Capability[]>;
  generateImage?(input: ImageGenerationInput): Promise<MediaAsset>;
  generateVoice?(input: VoiceGenerationInput): Promise<MediaAsset>;
  generateVideo?(input: VideoGenerationInput): Promise<MediaAsset>;
}
```

Every asset must record provider, model/version, prompt hash, generation time, rights/provenance and content hash. A media provider's generated output does not establish that product depiction is accurate.

## 6. Muse boundary

Verified from Meta's public product information:
- Muse can browse using a browser in its environment.
- Muse can use supported connected apps/connectors.
- Muse can perform multi-step tasks and background work.
- Muse uses user-controlled permissions and may request confirmation for important actions.

Not established by the reviewed public documentation:
- a public general-purpose API to invoke Muse from n8n
- a guaranteed inbound webhook or outbound webhook contract
- a guaranteed MCP server or tool protocol
- guaranteed TikTok Shop connectors
- permission to automate any action on TikTok Shop

Implementation rule: Muse is an operator interface and agent. It is not an assumed service endpoint. If a supported connector/API becomes available, implement it behind a separately tested `MuseBridge` adapter. Until then, n8n/API services operate on schedules and Muse reviews/initiates tasks through its actual supported UI/connectors.

Reference: https://ai.meta.com/muse

## 7. Error model

```json
{
  "provider": "tiktok",
  "code": "SCOPE_NOT_APPROVED",
  "message": "The requested capability is not authorized.",
  "retryable": false,
  "actionRequired": "Request the required scope in the developer console.",
  "correlationId": "uuid"
}
```

Never retry non-retryable authorization, policy or eligibility failures automatically.
