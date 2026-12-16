# Phase 8 — Hardening and Release

Perform:
- threat model and dependency audit
- auth/RBAC and rate limiting
- secret redaction checks
- backup/restore test
- migration rollback strategy
- queue retry and dead-letter tests
- provider rate-limit tests
- API contract tests against OpenAPI
- load test for API and render worker separately
- monitoring and alerting
- deployment runbook
- staging smoke tests
- production capability verification for each market

Keep publishing disabled until owner verifies creator eligibility, API scopes, account authorization, app audit, product association and policy gates.

Acceptance:
- all critical tests pass.
- backup restore demonstrated.
- no secrets in logs or repository.
- deployment checklist signed off.
- capability evidence recorded with dates.
