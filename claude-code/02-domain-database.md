# Phase 2 — Domain and Database

Implement repositories and services for:
- markets
- accounts
- niches
- products
- product observations/evidence
- affiliate links
- campaigns
- product scores
- content ideas
- videos/assets
- publications
- analytics snapshots
- agent runs/actions
- compliance policies/checks
- audit logs
- idempotency and outbox

Requirements:
- use supplied SQL migrations as baseline.
- add missing FK and constraints.
- validate market/currency consistency.
- prevent cross-market joins/updates where inappropriate.
- append historical observations; do not overwrite history.
- add pagination and filtering.
- add integration tests against real PostgreSQL.
- seed ID and US markets and initial niches.

Acceptance:
- migration from empty DB works.
- repository tests cover CRUD, constraints, pagination and idempotency.
- OpenAPI response shapes are honored.
