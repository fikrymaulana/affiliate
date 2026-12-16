# Project Audit — Affiliate Autopilot

Audit date: 2026-12-16
Scope: every tracked file at commit `d4e0f6d` (README, `docs/`, `claude-code/`, `database/`, `openapi/`, `n8n/`, `muse/`, `infra/`, `checklists/`, `.env.example`, `package.json`).
Status: **audit only. No application code has been written.**

Companion documents:
- `docs/INTEGRATION-GAPS.md`: external dependencies, what is verified, TikTok / TikTok Shop / Muse limitations.
- `docs/IMPLEMENTATION-ROADMAP.md`: proposed build sequence.

Severity scale used below:
- **Blocker**: stops a phase from meeting its own acceptance criteria.
- **High**: causes wrong behaviour or data, or a safety gate that can't be enforced.
- **Medium**: an inconsistency that will cause drift or rework.
- **Low**: cosmetic, or a clarification.

---

## 1. Summary

The package is coherent, and it is cautious in the right places. Mock-first adapters, publishing disabled by default, a capability model with explicit `unknown` / `not_supported`, immutable snapshots, idempotency and an audit trail are all sound. Nothing in it relies on unofficial TikTok automation.

The main problems are gaps and drift between documents, not a wrong architecture:

1. **The spec has no data source that works without TikTok access.** Scraping is banned, the official APIs are unverified, and you've told me no TikTok accounts at this stage. The only lawful source left is owner-provided data (manual entry and CSV/export import). That needs to become a first-class adapter (§6, A-1).
2. **No content-generation (LLM) provider is defined.** The content worker generates scripts, but `INTEGRATION-CONTRACTS.md` only defines a *media* provider (A-2).
3. **The OpenAPI contract covers about 40% of the functional requirements.** Accounts, niches, capabilities, scores, assets, compliance results, reports, job status, audit and the kill switch have no endpoints (§4).
4. **The schema can't enforce several rules the PRD calls non-negotiable:** cross-market isolation, estimated vs settled commission at the API, net contribution (there is no cost data), and the publication state machine (§3).
5. **The local infrastructure doesn't start as documented** (§5, I-1 to I-3).
6. **The Muse boundary in the spec is now out of date in one direction.** Public coverage from September to November 2026 describes Muse *connectors*, including custom ones. That makes an inbound "Muse calls our API" path plausible, but I couldn't confirm it against Meta's own docs. The spec's rule (no fictitious Muse API; `MuseBridge` optional and disabled) still holds. See `INTEGRATION-GAPS.md` §4.

None of these needs a change to the agreed architecture. Proposed changes are listed separately in §7 for your approval. None has been applied.

---

## 2. Requirements understanding

| Area | What the spec requires | Where |
|---|---|---|
| Markets | ID (IDR, id-ID, Bahasa Indonesia) and US (USD, en-US). Every product, campaign, account, link, publication and financial record is market-scoped. Nothing is translated across markets. | PRD §5 |
| Discovery | Multi-niche (6 seed niches, open-ended). Each observation carries source, URL, timestamp and freshness. | PRD §6–7 |
| Scoring | Weighted 25/20/20/15/10/10, 0–100. Unknowns lower confidence and are never imputed favourably. Versioned and reproducible. | PRD §7 |
| Content | 5 angle families. Full package (script, storyboard, VO, captions, CTA, disclosure, claim evidence, provenance, AI-label assessment, compliance result). 9:16, 1080×1920, H.264. | PRD §8 |
| Compliance | Blocks unsupported claims, missing disclosure, unverified rights, restricted products, invalid market/account pairing, and uncertain policy. Cannot be bypassed. | PRD §9, Phase 5 |
| Cadence | Target 1 video/market/day, adjustable. | PRD §10 |
| Publishing | `disabled` (default), `draft`, `direct`. `direct` is never inferred. No claim that a post is shoppable without evidence. | PRD §11 |
| Analytics | Only authorized or exported metrics. Raw data immutable. CTR/CVR/EPC only with non-zero denominators. Net contribution = settled commission minus costs. | PRD §12 |
| Controls | High-impact actions need owner authorization. Global pause plus per-market and per-account disable. | PRD §13 |
| Operator | Muse reviews and directs through its real UI/connectors. It is not a backend dependency. | ARCH §2, CONTRACTS §6 |
| MVP | 12 acceptance criteria. #7 (simulated end-to-end publication without credentials) and #8 (real publishing disabled) are achievable now. #2 ("at least one verified real provider, if access is granted") is conditional. | PRD §17 |

**Interpretation for this stage** (from your instructions): MVP is met with mock providers plus owner-supplied data. A real TikTok provider is a later, gated milestone, not an MVP blocker. I read PRD §17 #2's "if access is granted" clause as allowing this.

---

## 3. Database schema review

Migrations reviewed: `001_initial_schema.sql`, `002_operations_analytics.sql`, `003_publication_account_fk.sql`.

### 3.1 Defects

| ID | Sev | Finding | Fix (migration 004, Phase 2) |
|---|---|---|---|
| D-1 | High | **Cross-market integrity is not enforced.** `affiliate_links` can join a US product to an ID account. `publications` can pair a video (→ content_idea → ID market) with a US account. `content_ideas.market_id` can differ from `products.market_id`. The PRD makes this non-negotiable. | Composite FKs, e.g. `UNIQUE(id, market_id)` on parents and `(product_id, market_id)` FKs on children, or deferred constraint triggers where the path is indirect (publication → video → content_idea). |
| D-2 | High | **Nullable columns inside UNIQUE constraints defeat dedupe.** `products(market_id, provider, external_product_id)`, `affiliate_links(account_id, provider, external_link_id)`, `analytics_snapshots(…, metric_window, …)` and `provider_capabilities(provider, market_id, account_id, capability)` all treat NULLs as distinct, so duplicates get through. `provider_capabilities` is the worst case: global capabilities (both NULL) can never conflict. | PostgreSQL 16 supports `UNIQUE NULLS NOT DISTINCT`. Use it, or make the column NOT NULL with a sentinel. |
| D-3 | High | **No estimated vs settled commission at the API.** The DB has `estimated_commission` and `settled_commission`, but OpenAPI `AnalyticsInput` has a single `commission`. The checklist requires them distinguished. | Split the API field (see O-6). |
| D-4 | High | **No affiliate order / commission-statement storage.** WF-05 step 4 says to "reconcile affiliate order/commission reports separately". `AnalyticsProvider.getAffiliateOrders` / `getCommissionStatements` exist, but analytics rows hang off `publication_id NOT NULL`. Orders are usually attributed to a product or link, not a video. | Add `affiliate_orders` and `commission_statements` (market, currency, attribution window, order status incl. refund/cancel, link/product refs, raw payload). |
| D-5 | High | **Net contribution can't be computed.** It's a primary business metric (PRD §12, §16), but there is no cost table. | Add `operating_costs` (market, category, amount, currency, period, source: LLM/media/render/storage/manual). |
| D-6 | High | **Publication state machine not encoded.** `publications.status` is free text. Phase 6 defines `queued → validating → ready → submitting → processing → published` plus failure/blocked/reconciliation. Draft mode has no terminal state that means "uploaded to inbox, not published", and the PRD says that distinction must not be lost. | CHECK constraint with the full state set, including `awaiting_creator_action` for drafts. Add a `publish_mode` column recording the mode actually used. |
| D-7 | Medium | Migration 003 adds an FK that 001 already declares (`publications.account_id … REFERENCES accounts(id)`), producing a duplicate constraint. `database/README.md` says the FK was *intentionally deferred* to 003, which contradicts 001. | Drop 003's duplicate in 004 or leave it harmless. Fix the README. Don't edit applied migrations. |
| D-8 | Medium | Two sources of truth for capabilities: `accounts.capability_snapshot JSONB` and the `provider_capabilities` table. | Treat `provider_capabilities` as canonical. Drop the snapshot or document it as a derived cache. |
| D-9 | Medium | `provider_capabilities.status` has no CHECK against the five `CapabilityStatus` values. `accounts.authorization_status`, `content_ideas.status` / `compliance_status`, `videos.render_status` and `products.lifecycle_status` / `availability` / `eligibility_status` are also unconstrained. | CHECK constraints or lookup enums. |
| D-10 | Medium | **Scoring isn't reproducible from the DB.** `product_scores.model_version` is stored but the weights and normalization for that version aren't. | Add a `scoring_models` table (version, weights JSONB, normalization params, created_at). FK from `product_scores`. |
| D-11 | Medium | No `campaign_products` link. FR-05 says "select products per market", but there's nowhere to record which products a campaign chose and why. | Add `campaign_products(campaign_id, product_id, product_score_id, rationale, status)`. |
| D-12 | Medium | `content_ideas` is missing PRD §8 fields: target duration, opening visual, on-screen text, AI-generation disclosure assessment, affiliate link reference. | Add columns (or a typed `package` JSONB validated by Zod). |
| D-13 | Medium | `videos` has no `sha256` or provenance, but Phase 5 acceptance says *all* assets carry provenance and a content hash. `compliance_checks` attaches only to `content_ideas`, not the rendered video, so a re-render could bypass a check. | Add `sha256` and provenance to `videos`. Bind the compliance check to `(content_idea_id, video_id)`. |
| D-14 | Medium | `compliance_checks.policy_version` is a string, not an FK to `compliance_policies`. | FK to `compliance_policies.id`. |
| D-15 | Medium | `analytics_snapshots` lacks the fields `INTEGRATION-CONTRACTS.md` §4 requires: normalized vs provider metric name (partly in `raw_metric_names`), separate attribution window, provider update timestamp, source payload reference. | Add `attribution_window`, `provider_updated_at`, `source_ref`. |
| D-16 | Medium | No tables for users/roles (RBAC in PRD §4), exceptions/notifications (FR-13, WF-03 "exception queue"), reports (WF-01 step 5, WF-06), or a global/market/account pause (PRD §13). | Add `users`, `api_clients` (n8n, Muse connector), `exceptions`, `reports`, `control_switches`. |
| D-17 | Low | No `updated_at` triggers and no `version` column, despite ARCHITECTURE §5 calling for optimistic concurrency. | Trigger function plus `version INT` on editable entities. |
| D-18 | Low | `product_observations` has no `currency`. The price inherits it from the product, which is fine until a product's currency changes. | Add `currency CHAR(3) NOT NULL` with a CHECK against the market. |
| D-19 | Low | Seed data lives inside schema migration 001. `America/New_York` as the US market default is acceptable only because `accounts.timezone` is NOT NULL, which matches the PRD's "never assume one US time zone". | Keep it. Phase 2 must validate account timezone on creation. |
| D-20 | Low | `niches` isn't market-scoped and has no field for "why relevant / policy restrictions" (PRD §6). | Add `rationale`, `proposed_by`, and an optional per-market status table. |
| D-21 | Low | `accounts` has no `UNIQUE(platform, external_account_id)`, no granted-scopes column and no app-audit-state column. These are all inputs to the publishing gate. | Add `granted_scopes TEXT[]` and `audit_status`, or keep them in `provider_capabilities` (preferred, per D-8). |

### 3.2 What's good and should be kept
- UUIDs, `TIMESTAMPTZ`, and `NUMERIC` for money.
- An append-only `product_observations` table, separate from the `products` head row.
- `publications.idempotency_key UNIQUE` plus a partial unique index on `provider_post_id`.
- `idempotency_records` with a request hash, and `outbox_events` with an unpublished partial index.
- `token_secret_ref` rather than storing the token itself.

---

## 4. API contract review (`openapi/openapi.yaml`)

### 4.1 Defects

| ID | Sev | Finding |
|---|---|---|
| O-1 | Blocker | **Coverage gaps against the FRs and phase acceptance criteria.** No endpoints exist for: accounts (FR-01) and market update/disable; niches (FR-03); the capability matrix (a Phase 3 acceptance item); score retrieval and ranking (FR-04); campaign get/update/activate/product selection; content get/update/approve; videos and assets (FR-07); compliance results (FR-08); affiliate links; analytics reads and derived metrics; reports; audit logs (FR-12); exceptions (FR-13); **job/run status** (every 202 returns a `jobId` that can't be polled, yet WF-01 step 3 polls); **pause / kill switch** (PRD §13); publishing-mode change (a high-impact action that needs auditing). |
| O-2 | High | **Inconsistent idempotency.** README/n8n say *all writes* send `Idempotency-Key`. Only `POST /products`, `/publications` and `/analytics/snapshots` declare it. `POST /publications` takes the key as a header *and* as a required body field `idempotencyKey`, so the two can disagree. |
| O-3 | High | **OpenAPI 3.0 syntax in a 3.1 document.** `nullable: true` (`Product.lastVerifiedAt`, `ProductPage.nextCursor`) is invalid in 3.1. Strict validators either ignore it or reject the document. In 3.1 it should be `type: [string, "null"]`. |
| O-4 | Medium | No 400/401/403/429/5xx responses on most operations. The `Error` schema lacks `retryable`, `actionRequired` and `provider`, which the error model in INTEGRATION-CONTRACTS §7 defines. |
| O-5 | Medium | **API ↔ DB naming drift:** `price` vs `current_price`; `clicks` / `orders` / `revenue` vs `product_clicks` / `attributed_orders` / `attributed_revenue`; `workflow` vs `workflow_name`. `commissionRate` units are undefined (is 15% stored as `0.15` or `15`?). `NUMERIC(9,6)` suggests a fraction, so the API should say so. |
| O-6 | Medium | `AnalyticsInput` lacks likes/comments/shares/watch time/completion, and estimated vs settled commission (D-3). There's also no `attributionWindow` separate from `metricWindow`. |
| O-7 | Medium | `ProductInput` maps poorly to the two-table model. `sourceUrl`, `price`, `commissionRate` and `evidence` belong to an *observation*, not the product head. The response `Product` (allOf input) implies the latest observation is merged in. The contract should state that explicitly. |
| O-8 | Medium | Free-string `status` query parameters and response fields with no enums. Clients can't validate them. |
| O-9 | Low | Response schemas don't mark `id` as required. `Market.name` isn't required, but it is NOT NULL in the DB. |
| O-10 | Low | `ContentInput.angle` enum adds `other` beyond the PRD's five families. The label `review` should be documented as "review / product facts" so nobody reads it as permission for a first-person review. |
| O-11 | Low | `POST /agent/runs` lets any caller start any `workflow: string`. It needs an enum or allow-list, plus RBAC. |
| O-12 | Info | The security scheme is `bearerAuth`, with nothing on who issues tokens, what roles exist, or how n8n/Muse authenticate. Decision needed (see the Roadmap, open decision Q2). |

### 4.2 Recommendation
Revise the contract to `1.1.0` during Phase 0/1 before generating Zod schemas from it. Phase 1's prompt already says "document and resolve inconsistencies explicitly". This audit is that documentation.

---

## 5. Infrastructure & workflow review

| ID | Sev | Finding |
|---|---|---|
| I-1 | Blocker | **`docker compose up -d` from the repo root fails.** The compose file is `infra/compose.yaml`, and there is no root compose file. |
| I-2 | Blocker | **`.env` isn't loaded.** Compose resolves `.env` relative to the compose file's project directory (`infra/`), but the README copies it to the root. The required `${POSTGRES_PASSWORD:?…}` therefore aborts. Fix with `docker compose -f infra/compose.yaml --env-file .env up -d`, a root `compose.yaml` that `include:`s infra, or a pnpm script. |
| I-3 | High | **The Redis healthcheck always fails.** It runs `redis-cli -a "$${REDIS_PASSWORD}"` *inside* the container, but `REDIS_PASSWORD` is only interpolated into `command:` and never set in the container `environment:`. The check authenticates with an empty password, gets `NOAUTH`, and the container shows as unhealthy. |
| I-4 | High | **n8n shares the application database** (`DB_POSTGRESDB_DATABASE=affiliate_autopilot`, public schema). n8n creates and migrates its own tables alongside ours. This mixes two migration ledgers and works against "n8n must not become a second source of truth". Use a separate `n8n` database, created via a Postgres init script. |
| I-5 | Medium | `n8nio/n8n:latest` is unpinned, so builds aren't reproducible. Pin a version. |
| I-6 | Medium | No object storage service, but Phase 5 (rendering) needs one. ARCHITECTURE says MinIO "may be added" later. It will be needed by Phase 5. |
| I-7 | Medium | `DATABASE_URL` / `REDIS_URL` in `.env.example` duplicate the password, so the two copies drift. Build the URLs in config code from components, or document it clearly. |
| W-1 | High | **WF-01 schedule contradicts its spec.** The spec says 06:00 *in each market's timezone*. The JSON uses one cron `0 6 * * *` under `GENERIC_TIMEZONE=Asia/Jakarta`, which fires once for both markets, at 18:00/19:00 previous day in New York. Use one trigger per market branch with a per-node timezone, or let the API compute due markets. |
| W-2 | Medium | WF-01 sends no `Idempotency-Key` and no auth credential, and its body (`input.markets`) differs from the OpenAPI `market` field. Steps 2–6 (enqueue, poll, fetch, report, notify) have no endpoints (O-1). |
| W-3 | Medium | WF-04 queries `status=queued` but has no "due" filter (`scheduled_at <= now`), and the API has none either. The JSON stops after fetching and never calls `/execute`. That is acceptable as a disabled stub, but it isn't the spec. |
| W-4 | Low | WF-02, 03, 05 and 06 exist only as prose. That's fine, they're Phase 7 work. |
| W-5 | Info | **Scheduling ownership is ambiguous.** WF-04 polls every 5 minutes from n8n, while ARCHITECTURE also lists a BullMQ `publication-scheduler` worker. Recommendation: BullMQ repeatable jobs own time-critical execution, and n8n only triggers, reports and notifies (see §7, C-6). |

---

## 6. Cross-document contradictions & missing requirements

### 6.1 Contradictions

| ID | Between | Contradiction | Proposed resolution |
|---|---|---|---|
| X-1 | `PUBLISH_MODE` env vs `accounts.publishing_mode` | Precedence is undefined. | Effective mode = the *most restrictive* of the global env, the account setting and verified capability. (C-5) |
| X-2 | PRD "Muse is primary operator" vs ARCH "not a backend dependency, no API" | Without any interface, the "operator" depends on the owner manually relaying reports. | Keep the boundary. Add a read-mostly operator report surface that Muse can browse, plus an optional future connector. (C-4) |
| X-3 | `database/README.md` vs migration 001 | Whether the publication→account FK was deferred (D-7). | Fix the README. |
| X-4 | README "all writes send Idempotency-Key" vs OpenAPI | O-2. | Require it on every non-GET. |
| X-5 | PRD scoring "demand/momentum 25%" vs data available without TikTok APIs | No lawful automated demand signal exists at this stage, so demand will be `unknown` for most products. | Expected and allowed (it lowers confidence). Document that MVP scores will be low-confidence by design. |
| X-6 | `muse/CONTENT-PRODUCTION.md` "15–30 s script" vs PRD "configurable duration" | Minor. | Treat 15–30 s as the default config. |
| X-7 | `checklists` "Webhook signatures validated" vs no webhook endpoints in the contract | Premature. | Mark N/A until a provider webhook is verified. |

### 6.2 Missing requirements (not specified anywhere)

| ID | Missing | Why it matters | Proposed |
|---|---|---|---|
| A-1 | **Owner-supplied data adapter** (manual entry + CSV/export import for products and analytics). | It's the only lawful product and metrics source until TikTok access is verified. The Muse product-research playbook already says to "request owner-provided export". | `ManualImportProvider` implementing `AffiliateMarketplaceProvider` and `AnalyticsProvider`. Each import is stored as evidence with `evidence_type='owner_export'`. |
| A-2 | **Text/LLM generation provider contract.** | Scripts, hooks and captions need a model. No interface, provider, cost or prompt-injection handling is specified. | `ContentGenerationProvider` interface in INTEGRATION-CONTRACTS. Mock first. The real provider is an owner decision (paid service, so ask before adding). |
| A-3 | **AuthN/RBAC design.** | PRD §4 roles plus the bearer scheme are all we have. Which IdP, how tokens are issued, and how n8n and a future Muse connector get scoped credentials are all unspecified. | Phase 1: static hashed API keys per client (owner, n8n, reviewer) with roles. Human login deferred. |
| A-4 | **Dashboard / UI.** | The NFRs require an "accessible and responsive dashboard", and Muse's operating model is "review reports through browser", but no phase or app builds a UI. | Owner decision: (a) server-rendered read-only report pages in the API (smallest), or (b) a separate `apps/web`. I recommend (a) for MVP. |
| A-5 | **Notification channel.** | FR-13 and every workflow end in "notify owner", with no channel named. | Owner decision (email / Telegram / Slack / WhatsApp). Implement via n8n. |
| A-6 | **Cost / budget tracking.** | Net contribution and "exceptional costs" alerts (FR-13). | D-5 plus a per-market monthly budget config. |
| A-7 | **Restricted-product taxonomy.** | Compliance must block "restricted products", but no list or source per market is defined. | Seed `compliance_policies` with an owner-reviewed list per market, with source URL and effective date. |
| A-8 | **Disclosure rules per market.** | The FTC Endorsement Guides apply in the US. ID disclosure obligations aren't researched. TikTok requires a commercial-content disclosure toggle. | Policy research task. Until done, compliance returns `review` for ID, which blocks publication. That's correct per PRD §9. |
| A-9 | **Data retention & PII.** | Affiliate order data may contain buyer PII. Raw evidence is stored "after removing secrets/PII", but no redaction rules exist. | Define a redaction allow-list per provider payload before any real provider. |
| A-10 | **Media rights source.** | Where test/stock assets come from, and under what licence. | Phase 5 uses only generated test patterns or owner-owned assets. |
| A-11 | **Object-storage publicity.** | TikTok's `PULL_FROM_URL` needs a verified domain. Private storage plus `FILE_UPLOAD` is the alternative. | Design the publisher to support `FILE_UPLOAD` so storage can stay private. |
| A-12 | **Time-zone source per US account.** | PRD forbids assuming a zone. | Required field at account creation. Scheduler uses the account timezone, not the market's. |

---

## 7. Architectural changes (approved by owner 2026-12-16; documented in Phase 0)

None of these replaces a component of the agreed architecture (modular monolith API + BullMQ workers + PostgreSQL + Redis + n8n + Muse as operator + provider adapters). Each one adds to or clarifies it.

| ID | Change | Rationale | Impact if rejected |
|---|---|---|---|
| C-1 | Add `ManualImportProvider` (A-1). | Only lawful real data source without TikTok access. | MVP runs on mock data only. Muse and the owner can't work with real products. |
| C-2 | Add `ContentGenerationProvider` interface (A-2), mock by default. | Content worker has no contract. | Phase 5 invents one ad hoc. |
| C-3 | Separate `n8n` database (I-4). | Keeps one migration ledger and one source of truth. | n8n tables mixed into the app DB. |
| C-4 | **Operator surface**: read-only report endpoints/pages (`/v1/reports/*`, `/v1/capabilities`, `/v1/exceptions`) that a browser-based Muse can read. A future optional `MuseBridge` is a scoped API client, possibly MCP, that *Muse calls into*. We never call Muse. Stays disabled until verified. | Makes the "Muse is operator" model work without assuming any Muse API. Matches the direction of Muse's connector model if that's confirmed. | Owner manually copies reports into Muse. |
| C-5 | Effective publish mode = min(global env, market switch, account setting, verified capability) (X-1). | One deterministic gate. | Ambiguous precedence, possible unsafe publish. |
| C-6 | BullMQ repeatable jobs own time-critical scheduling and execution. n8n triggers, reports and notifies, and its WF-04 becomes a monitor rather than the executor (W-5). | Avoids double scheduling. Keeps the business state machine in the API (which ARCH already requires). | Two schedulers race on the same publications. |
| C-7 | Publication state `awaiting_creator_action` for draft mode (D-6). | Draft upload ≠ published, and anchors are added by the creator in-app (see INTEGRATION-GAPS). | Draft mode can't be represented truthfully. |
| C-8 | Migration `004` (and later) for the D-series fixes. Never edit 001–003. | They're the baseline. 003 suggests they may already be applied somewhere. | — |

---

## 8. Verified vs assumed

Summary below. Full detail with sources is in `INTEGRATION-GAPS.md`.

| Statement in spec | Status |
|---|---|
| TikTok Content Posting API has Direct Post (`video.publish`) and Upload/draft (`video.upload`). | **Verified** (official docs) |
| Unaudited clients can post only to private accounts, with a cap on users per 24 h. | **Verified** (official docs) |
| Direct Post requires a `creator_info` query and creator-facing privacy/interaction settings. | **Verified** (official docs) |
| Content Posting API can attach a TikTok Shop product / affiliate anchor. | **Not supported by any evidence found.** The spec correctly refuses to assume it. |
| TikTok Shop has affiliate APIs (product search for open collaborations, promotion links, orders). | **Verified to exist** (official TikTok developer blog). Access is gated and market availability is unconfirmed. |
| Creator affiliate APIs available in Indonesia. | **Unverified.** ID runs as TikTok Shop by Tokopedia, with a separate partner portal migration. |
| Muse has browser, connected apps and background tasks. | **Verified** at product level (Meta pages cited in spec) |
| Muse exposes a callable API/webhook. | **Not established.** Spec is correct. |
| Muse supports custom connectors / MCP. | **Reported by secondary sources (Sep–Nov 2026), not confirmed against Meta docs.** New since the spec was written. |

---

## 9. Review checklist for the owner

Please confirm or decide:
1. Approve, modify or reject C-1 … C-8.
2. Open decisions Q1–Q7 in `IMPLEMENTATION-ROADMAP.md` §4 (LLM provider, auth, dashboard, notification channel, object storage, budget, docs location).
3. Whether I may revise `openapi.yaml` to 1.1.0 and fix the infra defects (I-1 to I-5) in Phase 0. These are spec/infra edits, not application code.
