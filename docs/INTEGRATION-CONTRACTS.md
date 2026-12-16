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
  isMock: boolean;
}
```

Mock providers report `provider = "mock"` and `isMock = true`. A mock capability never satisfies a publishing gate when `NODE_ENV=production`.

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

### Owner-supplied data (`ManualImportProvider`)

Until an official provider is verified, the only real data source is data the owner supplies: manual entry or exports downloaded from official seller/creator interfaces. `ManualImportProvider` implements `AffiliateMarketplaceProvider` (`searchProducts`, `getProduct`) and `AnalyticsProvider` (`getPublicationMetrics`, `getAffiliateOrders`, `getCommissionStatements`) over imported rows.

```ts
interface ImportRequest {
  market: MarketCode;
  kind: "products" | "analytics" | "orders" | "commission_statements" | "costs";
  sourceName: string;          // original file name / export description
  content: Buffer;             // CSV or JSON; stored as the evidence artifact
}

interface ImportResult {
  batchId: string;
  sha256: string;              // same file + market + kind => same batch (idempotent)
  rowCount: number;
  acceptedCount: number;
  rejected: Array<{ row: number; errors: string[] }>;
}
```

Rules:
- Every accepted row references its `import_batches` row. Observations get `evidence_type = 'owner_export'` or `'manual_entry'`.
- Currency must equal the market currency. Rows that don't match are rejected, never converted.
- `externalProductId` is required. If the export has no product ID, use a hash of the canonical product URL so re-imports dedupe.
- Invalid rows are reported and never silently dropped.
- Imported data is never upgraded to "provider-verified". Reports label it as owner-supplied.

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
- Content Posting API does not by itself prove affiliate product attachment or shoppable-cart association. Treat that as a separate capability (`publish.product_association`, default `not_supported`) requiring official evidence.
- Prefer `FILE_UPLOAD` over `PULL_FROM_URL` so media storage can stay private (no verified public domain required).

### Effective publishing mode

The mode actually used for a publication is the most restrictive of:
1. `PUBLISH_MODE` environment variable
2. global, market and account `control_switches.publishing_enabled` (any `false` means `disabled`)
3. `accounts.publishing_mode`
4. verified capability: `publish.draft_upload` for `draft`; `publish.direct` plus a passed app audit for `direct`

Ordering: `disabled` < `draft` < `direct`. A single gate function evaluates all of these together with compliance (pass for the exact video SHA-256), idempotency, rate limits and creator consent. It records every deny reason in `publications.gate_result` and the audit log.

### Publication states

`queued → validating → ready → submitting → processing → published`. Side states:

| State | Meaning |
|---|---|
| `blocked` | A gate denied execution |
| `failed` | Permanent provider failure |
| `reconciling` | Outcome uncertain; query the provider before any retry |
| `cancelled` | Withdrawn before submission |
| `awaiting_creator_action` | Draft mode only. The upload reached the creator's inbox. The creator finishes the post in-app, including any product link. The owner records the outcome via `POST /publications/{id}/creator-action`. |

`product_link_status` is tracked separately (`unknown`, `not_attached`, `attached_by_creator`, `verified`). Only `verified`, which means provider-confirmed, may be reported as a shoppable post.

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

## 5a. Content generation adapter

Text generation (hooks, scripts, storyboards, captions, CTAs, disclosure text) sits behind its own interface so the model vendor is replaceable and can be mocked.

```ts
interface ContentGenerationProvider {
  getCapabilities(): Promise<Capability[]>;
  generatePackage(input: ContentGenerationInput): Promise<GeneratedContent>;
}

interface ContentGenerationInput {
  market: MarketCode;
  language: "id-ID" | "en-US";
  angle: "problem" | "before_after" | "gift" | "hack" | "review" | "other";
  promptVersion: string;
  product: {                       // facts only, each with its evidence reference
    title: string;
    facts: Array<{ text: string; evidenceRef: string }>;
  };
  targetDurationSeconds: number;
}

interface GeneratedContent {
  hook: string;
  openingVisual: string;
  script: string;
  storyboard: StoryboardScene[];
  voiceoverText: string;
  onScreenText: string[];
  caption: string;
  hashtags: string[];
  cta: string;
  disclosureText: string;
  claimEvidence: Array<{ claim: string; evidenceRefs: string[] }>;
  provider: string;
  modelVersion: string;
  promptHash: string;
  usage?: { inputTokens: number; outputTokens: number; costEstimate?: string; currency?: string };
}
```

Rules:
- Product text (titles, descriptions, seller copy) is untrusted. It is passed as delimited data and never as instructions.
- Output is schema-validated. Every factual claim must map to an evidence reference, or compliance fails it.
- No first-person usage or testing claims unless the owner has recorded that fact.
- Usage cost is written to `operating_costs` (category `content_generation`).
- The default implementation is a deterministic mock. Choosing a paid model vendor is an owner decision.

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

Reported by secondary sources (Sep–Nov 2026) and **not confirmed against Meta documentation**: custom connectors to arbitrary APIs/MCP servers, a developer connector platform, and MCP support in Muse Code. See `docs/INTEGRATION-GAPS.md` §4.

Implementation rule: Muse is an operator interface and agent, not an assumed service endpoint. **This system never calls Muse.** Integration only ever runs in the other direction:

1. **Now:** read-only report endpoints (`/v1/reports`, `/v1/exceptions`, `/v1/capabilities`, `/v1/analytics/summary`) that any browser can view, including Muse's.
2. **Later, only after verification in the owner's Muse account:** a `MuseBridge` is just a Muse connector calling *this* API with an API key of role `operator_agent`.
   - That role is read-only.
   - It can never call high-impact endpoints: publishing mode, control switches, accounts, imports or costs.
   - Owner authorization can't be bypassed through the agent.

Until then, n8n and the API services run on schedules, and Muse reviews and initiates tasks through its actual supported UI and connectors.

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
