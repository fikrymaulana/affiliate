# Implementation Roadmap

Date: 2026-12-16
Depends on: `docs/PROJECT-AUDIT.md` (finding IDs D-, O-, I-, W-, X-, A-, C-) and `docs/INTEGRATION-GAPS.md`.

## 1. Principles for sequencing

1. **No external accounts on the critical path.** Every phase finishes and is testable with mocks, owner-supplied data, and local infrastructure only.
2. **Keep the existing phase prompts.** `claude-code/01`–`08` remain the backbone. This roadmap adds a Phase 0, folds the audit fixes into the phase where they belong, and states exit criteria.
3. **The safety gates come before the things they gate.** Compliance and the publish-mode gate exist before any publisher adapter, even a mock one, can be called.
4. **Vertical slice early.** By the end of Phase 4 one product can flow from import to a scored shortlist. By the end of Phase 6 it can flow all the way to a simulated publication and a reconciled analytics snapshot. That's MVP criterion #7.
5. **The real-integration track runs in parallel and is owner-driven.** It never blocks the build. It only unlocks optional live adapters later.

## 2. Phases

### Phase 0: Spec reconciliation (no application code)
Owner approved C-1 … C-8 on 2026-12-16. Container runtime: **Podman** (`podman compose`; Docker Compose also works).

**Status (2026-12-16): done except one open item.**
- [x] I-1 / I-2: `compose.yaml` moved to repo root, so `.env` loads. `podman compose config` resolves.
- [x] I-3: Redis healthcheck authenticates via `REDISCLI_AUTH`. Container reports healthy.
- [x] I-4: separate `n8n` database via `infra/postgres/init/`. Verified created on first start.
- [x] I-5: n8n pinned to `2.49.9` (npm `stable` tag; image tag confirmed on Docker Hub, amd64+arm64). Images fully qualified for Podman.
- [ ] **n8n container start not yet verified.** Docker Hub returned `toomanyrequests` for anonymous pulls. Run `podman login docker.io`, then `podman compose up -d`.
- [x] OpenAPI 1.1.0 passes Redocly CLI 2.94.0 (recommended rules; tag-description/license/localhost warnings skipped). All 23 enums match the 004 CHECK constraints (checked mechanically).
- [x] Migration 004 applies on top of 001–003, both to an empty DB and to a populated DB (backfill path). 21 negative constraint tests are rejected with the expected SQLSTATE. Not yet applied to the application database; the Phase 1 runner does that.
- [x] `INTEGRATION-CONTRACTS.md`: ManualImportProvider (C-1), ContentGenerationProvider (C-2), effective publish mode (C-5), publication states incl. `awaiting_creator_action` (C-7), Muse direction (C-4).
- [x] `ARCHITECTURE.md`: separate n8n DB (C-3), BullMQ owns publication scheduling (C-6), operator report surface (C-4).
- [x] `database/README.md` (X-3), `n8n/README.md` (WF-04 → monitor, per-market triggers), `verification-record.md`, checklist X-7.
- Deferred by design: W-1/W-2/W-3 (the WF-01/WF-04 JSON exports are rebuilt in Phase 7); I-6 MinIO (Phase 5); I-7 URL duplication in `.env` (Phase 1 config builds URLs from components).

Original scope:
- Fix the infrastructure so the documented quick start works:
  - I-1 / I-2: compose path and env file
  - I-3: Redis healthcheck
  - I-4: separate n8n database
  - I-5: pin the n8n version
- Revise `openapi.yaml` to 1.1.0:
  - O-1 endpoint coverage: at minimum jobs/runs status, accounts, niches, capabilities, scores, controls/pause, reports, exceptions
  - O-2 idempotency on all writes, header only
  - O-3 3.1 nullability
  - O-4 error model
  - O-5 / O-6 field alignment and the commission split
- Write migration `004` (design only here; applied in Phase 2) covering D-1 … D-21.
- Update `INTEGRATION-CONTRACTS.md`:
  - add `ContentGenerationProvider` (C-2) and `ManualImportProvider` (C-1)
  - add the effective publish-mode rule (C-5)
  - add the `awaiting_creator_action` state (C-7)
- Fix `database/README.md` (X-3).
- Add rows to `verification-record.md` for the Muse connector reports (V-Secondary).

**Exit:**
- `podman compose up -d` brings Postgres, Redis and n8n up healthy from a fresh clone, using README commands only.
- The OpenAPI document validates with a 3.1 validator (e.g. Redocly CLI).
- The owner has signed off on the decisions in §4.

### Phase 1: Foundation (`claude-code/01`)
As specified, plus:
- pnpm workspace layout from ARCHITECTURE §8.
- A migration runner over the existing SQL files. Don't rewrite 001–003. Use one tool. I recommend `node-pg-migrate` in SQL-file mode, so the existing files run unchanged.
- Zod schemas generated from, or hand-written and contract-tested against, OpenAPI 1.1.
- Auth (A-3): hashed API keys per client with roles `owner`, `reviewer`, `automation` (n8n), plus a reserved `operator-agent` role that isn't issued yet.
- The global kill switch is read at startup and on every job dequeue. It isn't functional yet, but the hook exists.

**Exit:**
- `pnpm install && pnpm lint && pnpm typecheck && pnpm test` all pass.
- `/v1/health` checks DB and Redis.
- Migrations 001–003 apply to an empty DB.
- A log-redaction test proves `Authorization`, tokens and `*_SECRET*` values never appear in logs.

**Status (2026-12-16): done.**
- [x] pnpm 12 workspace with packages `config`, `contracts`, `database`, `observability`, `queue` and apps `api`, `worker`. TypeScript 6.0 strict, plus `exactOptionalPropertyTypes` and `noUncheckedIndexedAccess`.
- [x] Supply-chain settings in `pnpm-workspace.yaml`:
  - `minimumReleaseAge` of 14 days. Every dependency is pinned to an exact version.
  - Dependency install scripts denied (`allowBuilds`).
- [x] **Deviation from the recommendation above: a small in-repo migration runner instead of `node-pg-migrate`.**
  - Why: the existing files carry their own `BEGIN;`/`COMMIT;`, which would end node-pg-migrate's per-migration transaction early and leave the ledger write outside it.
  - What it does: the runner strips the outer wrapper so file and ledger row commit together. It also adds SHA-256 tamper detection and an advisory lock. See `database/README.md`.
- [x] Migrations 001–004 apply to an empty database, both through `pnpm db:migrate` and from the container image.
- [x] `GET /v1/health` checks Postgres and Redis and returns 503 `degraded` on failure.
- [x] Request IDs: a caller's `x-request-id` is accepted only if log-safe, then echoed back and logged as `correlationId`.
- [x] Every error leaves in the OpenAPI `Error` shape. Unexpected errors are reported as `INTERNAL_ERROR` without internals.
- [x] Auth (A-3): `Bearer aak_<prefix>_<secret>` keys, stored as SHA-256 (256-bit random secrets, so no slow hash is needed).
  - Roles are checked per route.
  - Deny-by-default: a route without `public` or `roles` fails startup.
  - `pnpm apikey` CLI. `operator_agent` keys can't be issued yet.
- [x] Kill-switch hook: `guardProcessor` / `createGuardedWorker` defer jobs while `control_switches` disables their scope. Verified against real BullMQ and Redis.
- [x] Zod enums for every OpenAPI enum, plus `Error`/`Health`/`JobAccepted`. A contract test fails if they drift from `openapi.yaml`.
- [x] Secret redaction: unit tests cover headers and nested keys. Integration tests confirm the real API key and the Postgres/Redis passwords never reach the logs.
- [x] Root `Dockerfile` with `api` and `worker` targets. Non-root runtime, production dependencies only. Built and run with Podman.
- [x] `pnpm check` (format, lint, typecheck, 89 unit tests) and `pnpm test:integration` (15 tests on Postgres and Redis) pass.
- Deferred to Phase 2: Fastify-level request/response schema validation for domain routes. That's where `fastify-type-provider-zod` (and its `@fastify/swagger` peer) gets decided.

### Phase 2: Domain & database (`claude-code/02`)
- Migration 004 (audit D-series) is written and applied by Phase 1's runner. Phase 2 builds on it and adds 005+ as needed.
- Repositories and services for every table, with a cross-market guard in the service layer *and* DB constraints.
- Idempotency middleware backed by `idempotency_records`. Same key with a different body returns `409`.
- Outbox relay worker (DB → BullMQ).
- Seed: markets, niches, `scoring_models` v1 (25/20/20/15/10/10), baseline compliance policies with status `review` for anything unresearched.

**Exit:**
- Integration tests on real Postgres (Testcontainers or the compose DB) cover:
  - CRUD and pagination
  - each D-1 cross-market rejection
  - each D-2 duplicate rejection
  - idempotent replay

**Status (2026-12-16): done.**
- [x] New `packages/domain`: data access plus business rules per aggregate, reused by the worker in later phases.
- [x] 45 API operations implemented. The remaining 13 belong to later phases:
  - imports → Phase 3
  - score, plan and job status → Phase 4
  - render and compliance run → Phase 5
  - execute, reconcile, creator-action and analytics summary → Phase 6
  - report generation → Phase 7

  A test fails if a spec operation is neither implemented nor on that list.
- [x] Every route's roles equal the operation's `x-roles`, enforced by test. `operator_agent` has no write route.
- [x] Every response in the integration suite is validated against `openapi.yaml` with Ajv (JSON Schema 2020-12), including the status code.
  - That caught two spec gaps, fixed in **OpenAPI 1.1.1**: 41 operations were missing their `400`, and `PATCH /exceptions/{id}` was missing its `409`.
- [x] Idempotency on every write:
  - keys scoped per API client and route, with a canonical body hash
  - 2xx/4xx stored for 24 h and replayed with `idempotent-replayed: true`
  - a different body under the same key → 409
  - a 5xx releases the key
  - an abandoned claim can be retaken after 5 minutes
- [x] Cross-market guard in the service layer (clear 400 codes) *and* in DB composite FKs, which map to `INVALID_REFERENCE`. Currency checked in the service and by the DB trigger.
- [x] Keyset pagination. Cursors keep microsecond precision; a millisecond `Date` cursor would skip rows.
- [x] Append-only observations. The product head only takes the newest facts, so backfilled older evidence doesn't overwrite them.
- [x] State machines: campaign (activation needs a selected, eligible product), content (compliance-relevant edits reset compliance and approval), publication (cancel only before submission), exception (forward only).
- [x] Optimistic concurrency (`version`) on accounts, campaigns, content and control switches.
- [x] Audit row written in the same transaction for every sensitive change.
- [x] Transactional outbox plus relay in the worker. The event ID is the BullMQ job ID, so redelivery after a crash doesn't duplicate jobs. Failures back off exponentially.
- [x] Migration 005 (outbox retries, run job ID, pagination indexes).
- [x] 190 unit and 78 integration tests pass. An end-to-end smoke test of the built API and worker passed against a throwaway database.
- Deferred to Phase 5: seeding compliance policies, because the rule format is defined by the rules engine.

### Phase 3: Provider adapter framework (`claude-code/03`)
- Interfaces: Affiliate, Publishing, Analytics, Media, **ContentGeneration**.
- Mocks are deterministic, seeded, and declare `provider="mock"`. They can be configured to return each failure class: unauthorized, unsupported, rate-limited, transient, uncertain.
- **`ManualImportProvider`**: CSV/JSON import for products and analytics snapshots.
  - Validated per market and currency.
  - Each import stored as an evidence artifact.
  - Rows that fail validation are reported, never silently dropped.
- Capability registry writing to `provider_capabilities`. `GET /v1/capabilities` returns the stage-1 matrix from INTEGRATION-GAPS §6.
- Token-storage abstraction (`SecretRef`) with a local encrypted-file or env implementation. No TikTok token code yet.
- No TikTok or Muse client code.

**Exit:**
- One contract-test suite runs against every implementation of each interface. A real adapter added later must pass the same suite.
- Production-mode guard rejects mock providers.

**Status (2026-12-16): done.**
- [x] `packages/providers`: the five interfaces from INTEGRATION-CONTRACTS, a shared capability vocabulary (`CAPABILITY`), and a `ProviderError` with failure classes.
  - Retryable: `transient`, `rate_limited`.
  - Never retried: `unauthorized`, `scope_not_approved`, `not_supported`, `invalid_request`, and `uncertain`, which must be reconciled instead.
- [x] Mocks for all five interfaces:
  - deterministic from a seed
  - mock evidence with `.invalid` URLs
  - fault injection per method with failure counts
  - `uncertain` performs the effect before failing
  - publishing defaults mirror an unaudited app: draft available, direct pending approval, product association not supported
- [x] Manual adapters (C-1) split into `ManualCatalogProvider` and `ManualAnalyticsProvider`. Both are `push` adapters, which discovery must not re-ingest.
- [x] Contract suites in `@autopilot/providers/testing` pass for every mock, for a mock with no access (each optional call must fail explicitly), and for the manual adapters against Postgres.
- [x] Owner imports: `POST/GET /imports`, CSV or JSON, all five kinds.
  - One transaction with one savepoint per row. Rejected rows are reported with reasons.
  - Unknown columns reject the file.
  - `observedAt` is required for evidence rows.
  - The raw file is kept in the blob store.
  - An identical re-upload returns the first batch.
  - Migration 006 makes overlapping exports idempotent.
- [x] Capability registry and sync (worker startup, then every 15 minutes since Phase 6, and on the next scheduler pass for a new account):
  - declared TikTok and Muse statuses with evidence URLs from INTEGRATION-GAPS §6
  - a provider whose check fails keeps its last known rows
  - providers no longer configured lose their rows
- [x] Retry helper and circuit breaker. Caller errors don't trip the breaker.
- [x] `EncryptedFileSecretStore`:
  - AES-256-GCM, with the reference bound as associated data
  - files are 0600
  - detects a wrong key and tampering
- [x] Production guard in two places: config refuses `MOCK_PROVIDERS=true`, and the registry refuses mocks. Verified by running the production images.
- [x] `packages/storage`: a content-addressed local blob store, protected against path traversal.
- [x] Fixed a Phase 2 regression: the Dockerfile's per-package manifest list was missing new packages, so image builds would fail. It now copies the workspace.
- [x] 287 unit and 111 integration tests pass. An end-to-end smoke test of the production images passed.
- Notes for later phases:
  - Mock publishing state is in memory (Phase 6 needs reconciliation across restarts).
  - In containers, `DATA_DIR` must be a mounted volume.

### Phase 4: Product intelligence (`claude-code/04`)
- Ingestion job: provider → normalizer → observation (append) → product head upsert.
- Freshness policy per market (configurable TTL). Stale products are excluded from campaign selection.
- Scoring v1:
  - Each component is normalized from 0–100 or set to `unknown`.
  - Confidence = the weight share of known components, scaled by evidence freshness.
  - Weights are read from `scoring_models`.
  - The rationale lists every component with its evidence refs.
- **Expected and documented:** with manual or mock data, `demand` is usually `unknown`, so confidence will be low. That's correct behaviour, not a bug (X-5).
- `POST /v1/agent/runs {workflow: product-discovery}` and job-status polling.

**Exit:**
- The seeded fixture produces byte-identical scores across runs.
- Re-importing the same CSV creates no new products, only new observations if values changed.
- Every score rationale references at least one evidence row.

**Milestone M1 (first vertical slice):** import → score → ranked list per market, visible through the API.

**Status (2026-12-16): done; M1 reached.**
- [x] Scoring v1 (`docs/SCORING-V1.md`): a pure, deterministic `computeScore` over the latest observation.
  - Unknown components contribute 0 and reduce confidence.
  - Stale evidence halves confidence.
  - Each score row stores its exact inputs and `as_of`; a test recomputes every stored score from them.
- [x] Per-market freshness window (`markets.freshness_hours`, `PATCH /markets/{code}`), replacing the global `PRODUCT_FRESHNESS_HOURS` setting.
- [x] Discovery workflow:
  - pulls from `pull` providers only, so owner imports are never re-ingested as fresh evidence
  - maps categories to niches and records observations
  - scores what it found
  - stops if the market is paused mid-run
  - uses retries and a circuit breaker per provider
- [x] Campaign planner:
  - candidates must be fresh, confident enough, buyable, eligible and in an allowed niche
  - ranked by total score, with a per-niche cap
  - writes `proposed` rows with rationales; selection stays human and existing decisions are untouched
- [x] Worker run processor on the `agent-runs` queue, behind the kill-switch guard:
  - an idempotent claim, so a redelivered job never re-runs a finished run
  - retryable failures requeue the run; final failures mark it failed and raise an owner exception
  - each step is recorded in `agent_actions`
- [x] `POST /products/{id}/score`, `POST /campaigns/{id}/plan` (optional `CampaignPlanInput`) and `GET /jobs/{jobId}`, which takes its status from the run (`dead_lettered` after 5 attempts).
  - Workflows that haven't shipped are refused with 409 `WORKFLOW_NOT_AVAILABLE`.
- [x] OpenAPI **1.2.0** (Market.freshnessHours, CampaignPlanInput). Migration 007.
- [x] 298 unit and 132 integration tests pass. These include:
  - identical scores from the same mock seed in two separate databases
  - repeated ingestion leaving history unchanged
  - a full run through the outbox and a real BullMQ worker

  The M1 flow was also smoke-tested on the compiled API and worker.
- For v2: the commission target saturates on high-priced items; demand momentum; sources for demonstration and competition.

### Phase 5: Content, media & compliance (`claude-code/05`)
- Content packages via `ContentGenerationProvider`, starting with the mock:
  - Market-specific prompt templates (id-ID, en-US), versioned.
  - Product text goes into prompts as delimited, untrusted data (ARCH §6).
- Storage adapter: local FS first, then MinIO added to compose (I-6).
- FFmpeg render worker (separate process) from storyboard + test assets → 1080×1920 H.264 MP4. `ffprobe` validation is stored in `validation_report`.
- Compliance engine as versioned rules from `compliance_policies`. It must produce `fail` or `review` for:
  - unsupported claims (claim without an evidence ref)
  - missing disclosure
  - asset rights not `owned`/`licensed`/`generated-with-rights`
  - restricted product
  - market/account mismatch
  - **ID disclosure policy unresearched → `review`** (A-8)
  - **on-screen promotional overlay for a TikTok target → `review`** (INTEGRATION-GAPS §2.2)
- Compliance result is bound to `(content_idea, video sha256)` (D-13).

**Exit:**
- One sample video per market renders and validates.
- A pass/fail/review test exists for every rule above.
- Every asset row has provenance and sha256.

**Status (2026-12-16): done.**
- [x] Content generation (`content-generation` workflow):
  - facts come only from structured evidence (listed price; rating with review count), localized per market and linked to their observation
  - seller descriptions are never used as claims
  - generator, model and prompt version are recorded
  - packages start as drafts for human approval
  - any metered generation cost is recorded
- [x] New `packages/media`:
  - text cards rasterized with resvg (no FFmpeg text support needed: the local Homebrew FFmpeg has none, Alpine's does)
  - FFmpeg concatenation into 1080×1920 H.264/AAC, bit-exact so the same inputs give the same file
  - ffprobe validation of resolution, codec, pixel format, frame rate, audio and duration
  - an "Ad"/"Iklan" disclosure badge on the first card
- [x] `content-render`:
  - approved content only; a pending video row is created first, so failures are recorded with FFmpeg's report
  - synthetic voice-over only when a media provider offers it, recorded as an asset with provenance
  - the AI-label assessment is derived from the media actually used
  - then a compliance check against that exact video
- [x] Compliance engine and policies v1 (`docs/COMPLIANCE-V1.md`, migration 008):
  - claims, first-person, disclosure (US researched; ID unresearched → review), overlay, products, media, language and claim evidence
  - a missing policy is a review
  - checks record the policy versions applied and the video SHA-256
  - content becomes `ready` only on a pass that includes its video
  - non-pass results raise owner exceptions
  - the check reads every storyboard scene, so it covers exactly what is rendered
- [x] `content-production` (WF-03 per campaign) drafts for selected products and renders only approved packages.
- [x] `POST /content/{id}/render` (refused unless approved) and `POST /content/{id}/compliance`. OpenAPI **1.3.0** adds workflow names.
- [x] Worker image adds Alpine `ffmpeg` and `font-noto` (OFL). Verified in containers: generate → approve → render → compliance pass → `ready`, rendered with Noto Sans.
- [x] 320 unit and 147 integration tests pass. These include:
  - a pass, fail or review case for every rule
  - byte-identical re-renders
  - a US package passing and an ID package held for review
  - an injected health claim failing
  - a missing FFmpeg recorded on the video
- **Deferred (I-6): MinIO/S3 object storage moves to Phase 8 (deployment).** The `BlobStore` interface is in place and nothing needs remote storage before then. The local store needs a mounted volume in containers.
- Fixed along the way: `compliance_checks.policy_version` was VARCHAR(40), too short for the applied policy list (migration 008 widens it).

### Phase 6: Publishing & analytics (`claude-code/06`)
- Publication state machine (D-6), including `awaiting_creator_action` and `reconciling`.
- **A single gate function**, `canExecute(publication)`. It returns `allow` only if all of these hold:
  - effective mode ≠ `disabled` (C-5)
  - global, market and account switches are on
  - required capabilities are `available` and not `mock` in production
  - latest compliance = `pass` for this exact video hash
  - idempotency key is unused
  - for `direct`: also audit status and creator-info consent recorded

  Every deny reason is audited.
- Simulated end-to-end run through `MockPublishingProvider`, including the uncertain-result path: reconcile first, never blind-retry.
- Analytics:
  - snapshot ingestion (mock + CSV import)
  - `affiliate_orders` / `commission_statements` (D-4)
  - `operating_costs` (D-5)
  - derived-metrics view that only computes CTR/CVR/EPC over matching attribution windows with non-zero denominators

**Exit:**
- MVP criteria #6, #7, #8 and #9 are demonstrated by automated tests.
- A test proves a direct post is blocked when each gate is individually absent.

**Milestone M2 (MVP functional):** import → score → content → render → compliance → simulated publication → analytics → net contribution, for both markets, with zero external accounts.

**Status (2026-12-16): done; M2 reached for US. ID publications stop at compliance review by design until the ID disclosure policy is researched (A-8).**
- [x] One gate, `evaluateGate` (`packages/domain/src/gate.ts`), a pure function of current state. It evaluates every condition and returns all the reasons it fails:
  - effective mode = the lowest of `PUBLISH_MODE`, the publishing switches, the account's mode and the verified capability (direct intent with only draft upload verified → `draft`)
  - global, market and account switches
  - a publishing adapter; a mock refused in production; a real one needs an authorized account with stored credentials
  - the latest compliance check for this exact video SHA-256 is `pass`, and a disclosure is present
  - idempotency: not already submitted, no provider publish id, status still open
  - `direct` only: creator consent recorded, and no AI label required (no audited app can set one yet)
  - a per-account cap over 24 hours (`PUBLISH_DAILY_CAP`, default 3; a safety limit, not a target)
- [x] The gate runs on request (`POST /publications/{id}/execute` → 202, or 403 `GateDenied` with every reason) and again at submission. A denial sets `blocked`, stores the gate result and raises an owner exception. Every decision is audited.
- [x] `publication-execute`: one provider call, never retried directly.
  - `unauthorized`, `scope_not_approved` and `not_supported` prove nothing happened, so the publication is `blocked`; `invalid_request` makes it `failed`.
  - Any other error leaves the outcome unknown: the publication goes to `reconciling` and an exception is raised.
- [x] `publication-reconcile` asks the provider by idempotency key.
  - A found operation is recorded (`processing`, `awaiting_creator_action`, `published`, `failed`).
  - Not found with no publish id held is confirmation that nothing was posted, so the publication is resubmitted through the gate.
  - A publish id the provider no longer knows raises a critical exception and is never resubmitted.
- [x] Drafts end in `awaiting_creator_action`. `POST /publications/{id}/creator-action` (owner) records the outcome; a product link the creator added is `attached_by_creator`, never `verified`.
- [x] Scheduler (BullMQ job scheduler, one pass a minute cluster-wide): due publications go through the gate; in-flight ones not checked in the last minute get a reconcile run; accounts never synced get a capability sync.
- [x] `analytics-ingestion` (WF-05): metrics, orders and commission statements from pull providers with available capabilities. Orders and statements are recorded only when they changed.
- [x] `GET /analytics/summary`: CTR, CVR and EPC per group and per attribution/metric window, from each publication's latest snapshot, using only snapshots that report both terms and never dividing by zero.
  - Market totals: settled or paid commission statements − operating costs = net contribution.
  - Net contribution is null if commission is unknown or a cost has no amount in the market currency.
  - Rows carry no net contribution, because costs are not attributable to a niche or product.
- [x] Migration 009 (consent, submission time and attempts, scheduling indexes). OpenAPI **1.4.0**: `publication-execute` and `publication-reconcile` workflows, `AnalyticsSummary` `metricWindow` and `totals`, reconcile 409.
- [x] 343 unit and 161 integration tests pass. They include:
  - each gate removed on its own blocks the publication
  - a mock draft run end to end
  - an uncertain upload reconciled without a second submission
  - a transient failure resubmitted only after the provider confirms nothing was posted
  - an authorization failure blocked as critical
  - a compliance review blocked with its reason
  - the daily cap
  - defaults that deny on a fresh database
  - an ID publication held at review
  - idempotent ingestion and net contribution with an unconverted cost
- [x] Smoke run against live API and worker processes (draft mode, mock providers, throwaway database):
  - render and compliance pass
  - 403 with reasons while switched off
  - the switch turned on, and the new account synced by the scheduler
  - 202 → `awaiting_creator_action` with the simulation note
  - creator action → `published`
  - ingestion repeated without duplicate orders
  - a summary with totals
- Fixed along the way:
  - The mock analytics provider used signed shifts on an unsigned hash, so about half the post ids produced negative clicks. The database CHECK rejected them.
  - A new account stayed unusable until the next capability sync (up to an hour). The scheduler now syncs it within about a minute.

### Phase 7: n8n & operator surface (`claude-code/07`)
- Workflows WF-01 … WF-06:
  - Authenticated with the `automation` role.
  - Inactive by default.
  - Per-market triggers with market-local time zones (W-1).
  - Idempotency keys derived from `workflow + market + scheduled date`.
- Per C-6, n8n *triggers* BullMQ work and handles reporting and notifications. Execution timing for publications lives in BullMQ. WF-04 becomes a monitor that alerts on stuck or blocked publications.
- Notification adapter for the channel the owner picks (Q4).
- **Operator report surface (C-4):** read-only report pages/endpoints (daily ops, product shortlist, blocked content, capability matrix, weekly performance). Any browser can view them, including Muse's.
- Update `muse/` playbooks to reference the real report URLs. Still no Muse integration.

**Exit:**
- Each exported workflow runs against the local API.
- A forced failure produces an `agent_run` with an error and a notification.

**Status (2026-12-16): built and tested against the API; running inside n8n is pending the image pull (`podman login docker.io`).**
- [x] Decisions: Q3, the operator surface, is server-rendered pages in the API. Q4, the notification channel, is **Telegram** via n8n. Report pages are opened through **signed, expiring links**, chosen by the owner.
- [x] Reports (`POST /reports` → worker run → structured sections labelled facts, estimates, assumptions and recommendations):
  - daily discovery (shortlist with evidence as-of times)
  - daily operations (switches and mode, runs and failures with trace ids, publications needing attention, open exceptions, capability matrix)
  - weekly campaigns
  - weekly optimization (market totals, metrics per niche, angle and product per window, winners only with ≥3 posts and ≥100 clicks)

  A daily report without dates covers the 24 hours before the request; other reports cover whole market-local days (migration 010 stores the window). `custom` reports aren't generated.
- [x] Report pages: `POST /reports/{id}/links` issues a signed link (HMAC, `REPORT_LINK_SECRET`, 7 days by default, at most 30) to `/v1/report-views/{id}`.
  - The page is static HTML with no scripts, a strict CSP and `no-store`. Every value is escaped, and seller text is quoted and labelled as data, not instructions.
  - A bad, expired or unknown link always gets the same 404.
  - `REPORT_LINK_SECRET` is required in production; it's generated per process in development.
- [x] `publication-monitor` (the backend half of WF-04): one exception per stuck publication and rule, never repeated. The rules cover a queued publication overdue by 30 min, in flight for over 1 h, and a draft waiting over 24 h for the creator.
- [x] `POST /exceptions` records n8n failures as `automation_failure` (audited), with the execution id and URL. `GET /exceptions?createdAfter=` compares at millisecond precision, so a returned `createdAt` works as a watermark.
- [x] `POST /agent/runs` refuses workflows that act on one resource (`409 WORKFLOW_HAS_ENDPOINT`). For example, `publication-execute` can no longer be started without the request-time gate and its audit entry.
- [x] n8n exports are generated by `packages/n8n-workflows` (`pnpm n8n:build`):
  - WF-00 error handler, plus WF-01, 02, 03, 05 and 06 per market in the market's time zone, and WF-04 as a single workflow every 15 min
  - all inactive, with a Header Auth credential and Telegram for notifications
  - idempotency keys made of `workflow:market:slot[:item]`; bounded polling; WF-00 as the error workflow
  - WF-04 takes its watermark from the database's clock, with an overlap window and de-duplication by id
  - the pre-1.1 `WF-01` and `WF-04` JSON exports are replaced (W-1, W-2, W-3)
- [x] Tests check that:
  - the exports match the generator
  - every call matches a spec operation open to `automation`, with an idempotency key on each write
  - there are no secrets, TikTok calls or publication executes
  - the graphs are connected, polling is bounded, and the Code nodes compile
- [x] Forced failure: a report run the generator refuses ends with the run failed and its error recorded, the report failed, and a `workflow_failed` exception with the trace id that WF-04 relays.
- [x] Muse: `muse/REPORTS.md` explains how to read the report pages through links the owner shares. The daily and performance playbooks point at the report sections. Still no Muse integration.
- [x] OpenAPI **1.5.0**. 360 unit and 169 integration tests pass.
- [x] Smoke run against live API and worker processes, replaying the WF-01, WF-04 and WF-00 calls with their keys:
  - a re-run slot replays the same run
  - discovery: 40 products
  - the morning digest counts them; both report pages open without a key; tampered links get 404
  - monitor runs; automation failures recorded once
  - a direct `publication-execute` is refused
- [x] Verified: the n8n container reaches the host API at `host.containers.internal` with the API bound to loopback.
- **Pending (exit criterion):** importing and running each workflow in n8n itself, and the Telegram delivery. Both are blocked only by the Docker Hub pull; tracked in `verification-record.md`.
- Fixed along the way: the daily report covered the previous calendar day, so the morning digest missed the discovery run that triggered it.

### Phase 8: Hardening & release (`claude-code/08`)
As specified. Additionally:
- A threat model that covers an LLM agent as an API client (prompt injection via product text).
- Backup/restore drill.
- Load tests for API and render worker separately.
- Publishing stays `disabled`.

**Milestone M3 (staging-ready, mock/manual data):** deployable, observable, safe-by-default.

**Status (2026-12-16): done for engineering; M3 reached except two items that need the owner's machine or accounts.** Publishing stays disabled.
- [x] **Threat model** (`docs/THREAT-MODEL.md`): 12 threats, including an LLM agent as an API client (prompt injection through product text). The mitigations: `operator_agent` is read-only, seller text is labelled as data, and decisions need human keys. **Dependency audit:** 0 advisories.
- [x] **Rate limiting** with Redis fixed windows shared by every instance, and no new dependency:
  - reads and writes per client
  - public pages and failed authentications per IP
  - `429 RATE_LIMITED` with `Retry-After`, documented on every operation
  - fails open if Redis is down
  - `TRUST_PROXY_HOPS` for a reverse proxy
- [x] **Secrets:**
  - Report-link signatures were being written to the request logs. Fixed: the request serializer redacts credential query parameters and drops headers, and a test proves the signature stays out.
  - A repository scan test covers credential shapes, tracked env files and `.env.example` placeholders. A full-history scan found nothing.
  - The staging smoke checks service logs for secrets.
- [x] **Backup and restore** (`pnpm backup` / `pnpm restore`):
  - The app DB, the n8n DB and `DATA_DIR` (on the host or inside a container), each encrypted with AES-256-GCM, plus a manifest.
  - `pg_dump` runs in the Postgres container to match the server version.
  - Restore goes into new databases only, after checksum verification, and checks the ledger against the migration files.
  - **Drill:** identical row counts in all 19 non-empty tables and byte-identical files; a tampered backup was refused.
- [x] **Migration rollback strategy:** forward-only. Restore the pre-upgrade backup, or ship a compensating migration (`docs/RUNBOOK.md#rolling-back`).
- [x] **Queue retry and dead-letter** through real BullMQ: a rate-limited run is retried and completes on attempt 3; a permanently failing one is dead-lettered after 5 attempts with a `workflow_failed` exception. Provider rate-limit tests are already in place since Phase 3.
- [x] **API contract tests:** every operation is checked against the spec, now per content type (text responses included), with 429 everywhere.
- [x] **Load tests** (`docs/LOAD-TESTS.md`):
  - API: about 1,000–1,270 requests/s per instance, p95 19 ms at concurrency 10 and 156 ms at 100, with 0 errors.
  - Render: 471 videos/h at 1 render, 587 at 2, slower at 3. `WORKER_CONCURRENCY` defaults to 1, with at most 2 per host.
- [x] **Monitoring:** `GET /v1/metrics` (Prometheus format) and `infra/monitoring/alerts.yml`, with 11 alerts each linked to a runbook section. Tests check that alerts reference only exported metrics and existing runbook anchors. `AutomationSilent` detects n8n being down.
- [x] **Deployment:**
  - compose `app` profile: a one-shot `migrate` job, then the API and worker, sharing the `app_data` volume
  - `docs/RUNBOOK.md`: configuration, first deployment, upgrades, rollback, emergency stop, secret rotation, a section per alert, capability verification, and the conditions before enabling publishing
- [x] **Staging smoke** (`pnpm smoke`, shipped in the API image): 8 checks, all passing against the production build (`NODE_ENV=production`, mocks refused, publishing off), with no warnings or secrets in the logs.
- [x] **Account kill switch:** one account switched off is blocked while others publish, and the change is audited.
- [x] **Checklist** (`checklists/TESTING-AND-DEPLOYMENT.md`) filled in with evidence. The engineering sign-off is done; the owner's sign-off is open.
- **Open:**
  - Production capability verification per market: the owner's accounts, recorded in `verification-record.md`.
  - n8n import and Telegram delivery: needs the Docker Hub login.
  - Rebuilding and smoke-testing the container images: deferred because the build machine has about 1.4 GB free.
- **Deferred by decision:** MinIO/S3 (I-6), until a deployment target needs remote storage; `DATA_DIR` is a backed-up volume.

### Phase 9: Dashboard (`apps/web`)

**Status (2026-12-17): deployed on `kenia` as `ced6589`; the owner's user is still to be created.**

Architecture change, approved by the owner before building:
- `apps/web` is a server-rendered client of the API. It has no database access; every action goes through the same endpoints, roles, idempotency keys and audit log as n8n, so the publishing gate applies unchanged.
- **Login** (owner's choice: username and password): migration 011 adds `dashboard_users` (scrypt hashes, roles `owner`/`reviewer`). `POST /v1/sessions` issues a session key in `api_clients` that expires after 12 hours; `DELETE /v1/sessions/current` revokes it. The audit log names the user through the session's client name.
- The browser holds only an AES-256-GCM sealed, HttpOnly, `SameSite=Strict`, `Secure` cookie; every form carries a CSRF token and refuses cross-site posts.
- One API addition for previews: `GET /v1/videos/{id}/file` with byte ranges. OpenAPI 1.7.0.

Exit criteria:
- [x] Login, logout, expiry, lockout (10 failures per username per 15 minutes, plus the per-IP limit), password change and disable end sessions (`apps/api/test/sessions.int.test.ts`).
- [x] Every page and action against the real API (`apps/web/test/web.int.test.ts`): redirect guard, CSRF and cross-site refusal, role limits, CSV import with hostile text, approval, video relay with ranges, emergency stop and resume, exceptions, campaigns, logout revocation.
- [x] Headless Chrome click-through at desktop and phone width in both themes: no console errors, no horizontal overflow, tap targets at least 44px, keyboard skip link and phone menu with Escape, video playback (1080×1920, 20 s).
- [x] Deployed on `kenia` as `ced6589` behind Tailscale (`/` dashboard, `/v1` API): migration 011 applied, `/v1/health` ok, login page served with its CSP, client IP reaches the API through the proxy.
- [ ] The owner's user created (`users create`, interactive password prompt).

### Phase 10: Creative Studio

**Status (2026-12-17): deployed on `kenia` as `f710bd7` (migrations 012–014 applied), with the AI keys page and OpenAI-compatible endpoints; waiting for the owner to enter a key.**

Architecture change, explained to the owner before building (owner's choices: Claude via the API now; finish at Step 8 without stitching clips):
- **Writer:** a creative-writer interface in `@autopilot/contracts`. The Claude API adapter (`packages/providers/src/anthropic/creative.ts`) is the real one; the mock is used in development and tests. It runs only in the worker, as `creative-generation` runs, and is metered against `AI_MONTHLY_BUDGET_USD`.
- **Prompts:** one adapter per tool in `packages/domain/src/creative-prompts.ts` (Google Flow, Gemini / Veo, generic). They make no API call. What each assumes is in `docs/CREATIVE-STUDIO.md`, with sources.
- **Storage:** migration 012 adds projects, append-only revisions and private file references. Uploads go through the API (`application/octet-stream`); the dashboard accepts multipart forms.
- **Hand-off:** creates a normal content package. `POST /content/{id}/render` accepts a `clipAssetId` so an uploaded generated clip can be the video. OpenAPI 1.8.0.

Exit criteria:
- [x] The whole flow against the real API: evidence, concepts, edit conflict, selection, storyboard, single-scene rewrite, prompts for each tool, history, hand-off, uploads with type sniffing and ranges, roles, budget refusal, clip ownership (`apps/api/test/creative.int.test.ts`).
- [x] Adapters, timing and normalization, and the Claude adapter's request, pricing and error mapping (`packages/domain/test/creative.test.ts`, `packages/providers/test/anthropic-creative.test.ts`).
- [x] Dashboard flow including the multipart upload, copy buttons and restoring a version (`apps/web/test/web.int.test.ts`). Headless Chrome check at desktop and phone width in both themes: no console errors, no horizontal overflow, clipboard copy verified.
- [x] Deployed on `kenia` as `973b969`: migration 012 applied, all containers healthy, `/creative` behind the login.
- [x] AI keys page (owner's request): several keys and models from Anthropic, OpenAI and Google Gemini, encrypted at rest. Pick the active one to switch the writer; a key can be reused for another model; a free test checks the key and model. Migration 013, OpenAPI 1.9.0 (`apps/api/test/ai-credentials.int.test.ts`, `packages/providers/test/creative-writers.test.ts`).
- [x] OpenAI-compatible endpoints (owner's request): base URL plus JSON mode per entry, key tied to its URL, internal and metadata addresses blocked. Migration 014, OpenAPI 1.9.0.
- [x] Growth videos (owner's request, to reach the follower threshold): projects with a niche and topic instead of a product, growth rules for the writer, phone-filming defaults, no hand-off. Migration 015, OpenAPI 1.10.0.
- [ ] A key entered on `kenia`, and one real project written with it.

## 3. Parallel track R: real integrations (owner-driven, optional)

Starts any time after Phase 3 exists, because adapters need the contract-test suite. Each step is gated on evidence recorded in `verification-record.md`.

| Step | Prerequisite evidence | Unlocks |
|---|---|---|
| R1 | US creator eligibility, plus Partner Center app with creator affiliate scopes | `TikTokShopAffiliateProvider` (US): read-only product search and commission. Must pass the Phase 3 contract suite. |
| R2 | R1 plus promotion-link scope | `affiliate.create_link` (US) |
| R3 | Content Posting app approved with `video.upload`, plus one private test account | Draft upload (US). End state `awaiting_creator_action`. The creator adds the product link in-app. |
| R4 | Orders scope | Real `affiliate_orders` ingestion |
| R5 | ID: confirmed portal and scopes (Tokopedia/TTSPC) | Same as R1–R4 for ID |
| R6 | Content Posting **audit passed**, plus explicit owner enablement | `direct` mode. Still never shoppable unless `publish.product_association` has evidence. |
| R7 | Owner verifies the Muse custom-connector facility (INTEGRATION-GAPS §4.4) | Issue an `operator-agent` key with read-mostly scopes. Document the connector contract. |

## 4. Open decisions for the owner

| # | Decision | Recommendation | Blocks |
|---|---|---|---|
| Q1 | Real LLM provider for content generation (paid) | Defer. The mock is enough through M2. Pick before any real content is wanted. | Phase 5 real output only |
| Q2 | Auth model | Hashed API keys per client + roles now. Human login later. **Decided 2026-12-17:** dashboard users log in with username and password; a login issues a 12-hour session key in `api_clients`, so the API keeps one auth mechanism. | Phase 1, Phase 9 |
| Q3 | Dashboard | Server-rendered read-only report pages in the API (smallest). A full `apps/web` comes later if needed. **Done 2026-12-17:** `apps/web` (Phase 9). | Phase 7, Phase 9 |
| Q4 | Notification channel | Whichever you already use (Telegram/Slack/email) via n8n | Phase 7 |
| Q5 | Object storage | MinIO locally. An S3-compatible provider in prod (private bucket, `FILE_UPLOAD` to TikTok). | Phase 5 |
| Q6 | Monthly budget ceiling per market | Needed before any paid provider is enabled | Q1, Phase 6 costs |
| Q7 | Location of audit docs | `docs/`, alongside the existing specs (done) | — |

Plus approval of C-1 … C-8 (PROJECT-AUDIT §7).

## 5. Rough size (single developer + Claude Code)

| Phase | Relative size |
|---|---|
| 0 | S |
| 1 | S |
| 2 | M |
| 3 | M |
| 4 | M |
| 5 | L (rendering + compliance rules) |
| 6 | L (state machine + gate + analytics model) |
| 7 | M |
| 8 | M |

These are relative sizes, not dates. Track R depends entirely on platform approval timelines, which we don't control.
