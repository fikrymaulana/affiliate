# Product Requirements Document — Affiliate Autopilot

Version: 1.0  
Status: Build specification  
Product type: autonomous affiliate operations platform  
Primary operator: Meta Muse  
Markets: Indonesia and United States

## 1. Product vision

Affiliate Autopilot is a persistent operating system for discovering affiliate opportunities, evaluating products, generating localized short-form video campaigns, preparing and publishing content through authorized interfaces, measuring attributed outcomes, and improving future decisions.

The product optimizes for attributable affiliate commission and sustainable net contribution—not views alone.

## 2. Goals

1. Discover eligible products across multiple niches in both target markets.
2. Rank products using transparent, evidence-backed scoring.
3. Generate localized creative concepts, scripts, storyboards, captions and video assets.
4. Plan and schedule a consistent campaign.
5. Publish only through authorized, supported platform interfaces.
6. Ingest performance and affiliate attribution data where available.
7. Learn from campaign results and improve future selection.
8. Let Muse coordinate business operations and communicate exceptions.

## 3. Non-goals for v1

- Becoming an affiliate marketplace or seller platform.
- Guaranteeing access to TikTok Shop affiliate APIs.
- Circumventing creator eligibility, regional restrictions, app audits or API scopes.
- Unofficial TikTok scraping, session-cookie automation or anti-bot evasion.
- Automatically purchasing samples or placing orders.
- Fabricating first-person product reviews or product testing.
- Generating deceptive product demonstrations.
- Optimizing solely for vanity metrics.
- Supporting every social platform in the first release.

## 4. Users and roles

- Owner: configures markets, accounts, limits, policy and operating mode.
- Operator (Muse): plans, researches, delegates tasks, reviews results and reports.
- System workers: execute deterministic jobs and integrations.
- Reviewer: optional human role for content or exception review.

Use role-based access control in the API. The owner retains authority over account connections, budgets, publishing permissions and risk limits.

## 5. Markets and localization

### Indonesia
- Market code: `ID`
- Currency: `IDR`
- Locale: `id-ID`
- Content language: Bahasa Indonesia
- Time zone default: `Asia/Jakarta` (configurable per account)

### United States
- Market code: `US`
- Currency: `USD`
- Locale: `en-US`
- Content language: English
- Time zone: configurable per creator account; never assume one US time zone.

Products, campaigns, creator accounts, links, publications and financial records must reference a market. Never translate one market's product offer, price, commission or affiliate link into the other market.

## 6. Niche discovery

Initial candidate niches:
- Home and kitchen
- Gadgets and technology
- Beauty and personal care
- Parenting and kids
- Fitness and wellness
- Travel and lifestyle

Niche discovery is open-ended. The system may propose additional niches but must record why they are relevant and whether policy restrictions apply.

## 7. Product discovery and scoring

Each product observation stores:
- source and source URL
- source product identifier where available
- market and currency
- title, seller and product URL
- price and commission terms
- availability and eligibility evidence
- rating/review data only when legitimately available
- observed timestamp and freshness status

Initial scoring weights (configurable):
- Demand / momentum: 25
- Commission potential: 20
- Demonstration potential: 20
- Price / purchase friction: 15
- Competition: 10
- Seller reliability / availability: 10

Score = weighted normalized component scores, 0–100. Missing values must be marked unknown and reduce confidence; never silently impute favorable scores. Persist component scores, rationale, evidence references, scoring-model version and confidence.

Product scoring is a prioritization heuristic, not a prediction of sales or earnings.

## 8. Content production

For selected products generate five angle families:
1. Problem
2. Before / after (only when evidence and depiction are truthful)
3. Gift
4. Hack / use case
5. Review / product facts

Each content package contains:
- market and language
- product and affiliate link reference
- angle, hook and opening visual
- script and target duration
- scene-by-scene storyboard
- voice-over text
- on-screen text
- caption and hashtags
- CTA
- disclosure text
- source claims and evidence references
- media rights / provenance
- AI-generation disclosure assessment
- compliance result and reasons

Default video target: vertical 9:16, 1080x1920, MP4/H.264, configurable duration. Do not hardcode TikTok media limits; validate against current official specifications at implementation time.

## 9. Content integrity and compliance

- Never claim the creator personally used or tested a product unless that fact is explicitly provided and verified.
- Never invent reviews, testimonials, ratings, sales, scarcity, discounts or product features.
- Do not make unsupported health, financial, safety or performance claims.
- Use licensed, owned, or otherwise authorized media.
- Disclose affiliate/commercial relationships according to current market/platform rules.
- Apply AI-generated-content labeling when required.
- Preserve source references for factual claims.
- Maintain market-specific policy rules with version and effective date.
- If policy status is uncertain, block publication and create an exception.

## 10. Campaign planning

Initial operating target: two videos/day total, one per market/day, only when accounts and content supply are ready. This is a target, not a guarantee or a platform recommendation.

The planner may adjust cadence based on:
- account-specific audience activity
- content performance
- account publishing limits
- creator eligibility
- production capacity
- platform rate limits and current rules

Each scheduled item has a unique idempotency key and a market/account timezone.

## 11. Publishing modes

Support explicit modes:
- `disabled`: no publishing actions.
- `draft`: prepare a draft or upload through an authorized API where supported.
- `direct`: direct publishing only when the app, scope, account authorization and audit requirements are satisfied.

The system must default to `disabled` until the owner configures an eligible account and explicitly enables a mode. `direct` mode must not be inferred from a request for full automation.

A platform may require creator-facing settings, consent or UI steps. Implement those requirements exactly. If an API cannot attach an affiliate product or shopping anchor, do not claim that the post is shoppable. Block or route to a supported owner workflow.

## 12. Analytics

Collect only metrics available through authorized APIs or account exports:
- views, likes, comments, shares
- watch time / completion where available
- product clicks
- attributed orders
- GMV / attributed revenue
- estimated and settled commission
- refunds / cancellations where available

Metric definitions and attribution windows must be recorded. Keep raw snapshots immutable and calculate derived metrics separately.

Definitions:
- CTR = clicks / views, when views > 0
- CVR = orders / clicks, when clicks > 0
- EPC = attributed commission / clicks, when clicks > 0
- Net contribution = settled commission - attributable operating costs

Do not compare metrics with different attribution windows or incompatible definitions.

## 13. Autonomy and controls

Routine research, scoring, drafting, rendering and analytics may run automatically within configured quotas.

High-impact actions require explicit authorization:
- enabling direct publishing
- changing account permissions
- changing budget/spend limits
- purchasing samples or services
- changing affiliate account identity
- bypassing a compliance block (not permitted)
- deleting business/audit data

The owner can pause all jobs or disable a market/account immediately.

## 14. Functional requirements

### FR-01 Market configuration
Create, update and disable markets and creator accounts. Validate currency/locale/time zone combinations.

### FR-02 Product ingestion
Import product records from approved provider adapters. Store source evidence and freshness.

### FR-03 Niche management
Manage niche taxonomy and discovery candidates.

### FR-04 Product scoring
Score products using a versioned weighted model and expose component rationale.

### FR-05 Campaign planning
Create campaigns and select products per market.

### FR-06 Content generation
Generate localized content packages and preserve prompts/model metadata.

### FR-07 Asset production
Store media metadata and object-storage keys. Rendering must be asynchronous.

### FR-08 Compliance
Run claim, disclosure, rights and policy checks. Block unsafe or unsupported content.

### FR-09 Publishing
Create scheduled publications and execute only with authorized provider adapters.

### FR-10 Analytics
Import snapshots, preserve raw data, compute derived metrics.

### FR-11 Agent operations
Record agent runs, actions, tool calls, status, errors and trace IDs.

### FR-12 Auditability
Record who/what initiated sensitive actions and the resulting platform response.

### FR-13 Notifications
Notify owner about failures, account restrictions, stale credentials, exceptional costs and blocked publication.

## 15. Non-functional requirements

- TypeScript strict mode.
- API validation at every boundary.
- PostgreSQL transactions for state changes.
- Redis/BullMQ for asynchronous jobs.
- Idempotent workers and retry policies.
- Structured JSON logs with correlation IDs.
- Secret redaction in logs.
- UTC timestamps in storage; timezone-aware scheduling.
- Encrypted transport and secret storage.
- Backups and tested restore procedure.
- Rate limiting and provider-specific throttling.
- Observability for queue depth, failure rate and job latency.
- Accessibility and responsive dashboard.
- No sensitive credentials in Muse instructions, prompts or database plaintext.

## 16. Success metrics

Operational:
- successful product ingestion rate
- evidence freshness
- content generation pass rate
- render success rate
- publishing success rate
- duplicate publication count (target zero)
- analytics ingestion coverage

Business:
- attributed clicks
- attributed orders
- settled affiliate commission
- EPC and CVR with compatible definitions
- net contribution by market and niche

## 17. MVP acceptance criteria

1. Both markets can be configured independently.
2. Products can be ingested from a mock adapter and at least one verified real provider, if access is granted.
3. Product scores are reproducible and evidence-backed.
4. Content packages are localized and stored.
5. A video can be rendered from authorized test assets.
6. Compliance failures block publication.
7. A publication can be simulated end-to-end without platform credentials.
8. Real publishing is disabled by default.
9. Analytics snapshots can be ingested and reconciled.
10. Muse instructions accurately describe supported tools and do not assume a Muse API.
11. All sensitive operations are audited.
12. A fresh developer can run infrastructure and tests using the README.

## 18. Open questions to resolve during Phase 0

- Does the owner's creator account qualify in each target market?
- Which official TikTok Shop Affiliate API app category and scopes are available?
- Is the account permitted to use creator-side affiliate endpoints?
- Is Content Posting API access approved for the application?
- Is Direct Post audited, or is draft upload the only supported mode?
- Can the chosen interface associate the affiliate product with the video?
- Which authorized analytics endpoints expose product clicks and commission?
- Which video/voice providers and media licenses are acceptable?
- What is the initial monthly operating budget?
