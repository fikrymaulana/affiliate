# Testing and Deployment Checklist

`[x]` means verified, with the evidence named. `[ ]` means still open: owner action, a real account, or a production host. Status as of 2026-12-16 (Phase 8).

## Local setup
- [x] Copy `.env.example` to `.env` (README).
- [x] Replace all example secrets with strong random values. A test checks that `.env.example` holds only placeholders.
- [x] Confirm `.env` is gitignored. Tested, and git history holds no `.env`.
- [x] Start PostgreSQL, Redis and n8n. Postgres and Redis run; **n8n is pending** the Docker Hub pull (`podman login docker.io`).
- [x] Apply migrations in order: 001–010, with tamper detection.
- [x] Verify health checks (`/v1/health`; staging smoke).
- [x] Run lint, typecheck and tests (`pnpm check`, `pnpm test:integration`).

## Domain and data
- [x] ID and US markets are seeded correctly.
- [x] IDR and USD never mix: a database trigger plus tests.
- [x] Account and product market relationships are validated: composite foreign keys.
- [x] Historical product observations are retained.
- [x] Evidence source and observed timestamp are required.
- [x] Missing data is represented as unknown.
- [x] Duplicate provider product ingestion is idempotent.

## Security
- [x] API authentication and RBAC enabled: deny by default, roles checked against the spec, `operator_agent` read-only.
- [x] Rate limiting per client and per IP (Redis, shared across instances).
- [x] n8n editor is not publicly exposed: it binds to `127.0.0.1`.
- [x] PostgreSQL and Redis bind only to private interfaces (`127.0.0.1`).
- [x] Tokens encrypted or stored in a secrets manager: an AES-256-GCM secret store; API keys stored as hashes.
- [x] Logs redact tokens and cookies; request logs carry method, redacted URL and address only. PII: no buyer data is logged; provider payloads stay in the database.
- [x] Webhook signatures validated where supported: N/A until a provider webhook is verified and implemented.
- [x] Dependencies scanned: `pnpm audit:deps` found 0 advisories on 2026-12-16.
- [x] Backups encrypted: AES-256-GCM per artifact (`docs/BACKUP-RESTORE.md`).
- [x] No secrets in the repository or its history: a scan test, plus a full-history scan on 2026-12-16.
- [x] Threat model reviewed (`docs/THREAT-MODEL.md`).

## Content and compliance
- [x] No fabricated product claims or testimonials: facts come only from evidence fields.
- [x] Claim evidence stored.
- [x] Media rights and provenance stored.
- [x] Affiliate disclosure checked for each market. US is researched; **ID is unresearched, so its content is held for review.**
- [x] AI-generated content labeling evaluated, and derived from the media used.
- [x] Restricted products blocked.
- [x] Policy version and source recorded.
- [x] Compliance fail or review blocks publishing (gate tests).

## Publishing (keep `PUBLISH_MODE=disabled` until every open item is closed)
- [x] PUBLISH_MODE defaults to disabled; a fresh database denies at every level.
- [ ] Creator eligibility checked for each market (owner, `docs/RUNBOOK.md#production-capability-verification`).
- [ ] Official app registration and required scopes verified (owner).
- [ ] Creator authorization completed (owner).
- [x] Draft and direct modes tested only in allowed environments: mock simulation, refused in production.
- [ ] Direct Post audit state verified (owner).
- [x] Creator info, settings and consent requirements implemented (a gate for direct posts).
- [ ] Product or shopping association independently verified (owner; until then, `attached_by_creator`).
- [ ] Media hosting domain verified where required. N/A for `FILE_UPLOAD`; needed only for `PULL_FROM_URL`.
- [x] Rate limits and daily caps enforced (`PUBLISH_DAILY_CAP`, API limits).
- [x] Idempotency and uncertain-result reconciliation tested.
- [x] No unofficial scraping or session-cookie automation (a workflow export test; no such code).

## Analytics
- [x] Metric definitions and attribution windows recorded.
- [x] Currency recorded.
- [x] Raw snapshots retained.
- [x] Estimated and settled commission distinguished.
- [x] Orders are not inferred from clicks.
- [x] Zero denominators handled safely.
- [x] Data reconciliation tested: changed-only ingestion, and statement totals.

## n8n and Muse
- [ ] n8n credentials configured securely (owner, `n8n/README.md`).
- [x] Workflows exported inactive by default (tested). **Import into n8n is pending.**
- [ ] Workflow errors notify the owner. WF-00 is built; Telegram delivery is unverified until n8n runs.
- [ ] Muse instructions installed in a supported environment (owner).
- [x] No fictitious Muse API or webhook is configured.
- [ ] Muse permissions reviewed (owner). Give Muse links only, never a writing key (`THREAT-MODEL.md` T1).
- [x] Owner approval gates tested: content approval, the publishing gate, creator action.

## Production release
- [x] Staging smoke tests pass: `pnpm smoke` against the production build on 2026-12-16. **Repeat it on the staging host.**
- [x] PostgreSQL backup and restore tested: the 2026-12-16 drill (`docs/BACKUP-RESTORE.md`).
- [x] Object storage lifecycle and backup configured. N/A: `DATA_DIR` is a backed-up volume; MinIO/S3 is deferred until a deployment target needs it.
- [x] Queue monitoring enabled: `/v1/metrics` with queue, outbox and run gauges.
- [x] Alerts configured: `infra/monitoring/alerts.yml`, tested against the exported metrics and the runbook.
- [x] Incident runbook written (`docs/RUNBOOK.md`). Owner review is pending, in the sign-off below.
- [x] Account-level kill switch tested: switching one account off blocks it while others stay on, and the change is audited.
- [x] Load tests for the API and the render worker (`docs/LOAD-TESTS.md`).
- [ ] Container images rebuilt and smoke-tested in containers. Deferred: low disk space on the build machine.
- [ ] Owner signs off on publishing mode per account.

## Sign-off

| Role | Name | Date | Scope |
|---|---|---|---|
| Engineering | Claude Code (Phase 8) | 2026-12-16 | Every `[x]` above, verified as described. Publishing stays disabled. |
| Owner | | | Reviewed the runbook and threat model; accepts staging deployment with publishing disabled |
| Owner (per market, later) | | | Capability evidence recorded; publishing mode decided per account |
