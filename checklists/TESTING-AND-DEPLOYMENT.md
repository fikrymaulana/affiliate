# Testing and Deployment Checklist

## Local setup
- [ ] Copy `.env.example` to `.env`.
- [ ] Replace all example secrets with strong random values.
- [ ] Confirm `.env` is gitignored.
- [ ] Start PostgreSQL, Redis and n8n.
- [ ] Apply migrations in order.
- [ ] Verify health checks.
- [ ] Run lint, typecheck and tests.

## Domain and data
- [ ] ID and US markets are seeded correctly.
- [ ] IDR and USD never mix.
- [ ] Account and product market relationships are validated.
- [ ] Historical product observations are retained.
- [ ] Evidence source and observed timestamp are required.
- [ ] Missing data is represented as unknown.
- [ ] Duplicate provider product ingestion is idempotent.

## Security
- [ ] API authentication and RBAC enabled.
- [ ] n8n editor is not publicly exposed.
- [ ] PostgreSQL/Redis bind only to private interfaces.
- [ ] Tokens encrypted or stored in a secrets manager.
- [ ] Logs redact tokens, cookies and PII.
- [ ] Webhook signatures validated where supported (N/A until a provider webhook is verified and implemented).
- [ ] Dependencies scanned.
- [ ] Backups encrypted.

## Content and compliance
- [ ] No fabricated product claims/testimonials.
- [ ] Claim evidence stored.
- [ ] Media rights/provenance stored.
- [ ] Affiliate disclosure checked for market.
- [ ] AI-generated content labeling evaluated.
- [ ] Restricted products blocked.
- [ ] Policy version and source recorded.
- [ ] Compliance fail/review blocks publishing.

## Publishing
- [ ] PUBLISH_MODE defaults to disabled.
- [ ] Creator eligibility checked for each market.
- [ ] Official app registration and required scopes verified.
- [ ] Creator authorization completed.
- [ ] Draft/direct mode tested only in allowed environment.
- [ ] Direct Post audit state verified.
- [ ] Creator info/settings/consent requirements implemented.
- [ ] Product/shopping association independently verified.
- [ ] Media hosting domain verified where required.
- [ ] Rate limits and daily caps enforced.
- [ ] Idempotency and uncertain-result reconciliation tested.
- [ ] No unofficial scraping or session-cookie automation.

## Analytics
- [ ] Metric definitions and attribution windows recorded.
- [ ] Currency recorded.
- [ ] Raw snapshots retained.
- [ ] Estimated vs settled commission distinguished.
- [ ] Orders are not inferred from clicks.
- [ ] Zero denominators handled safely.
- [ ] Data reconciliation tested.

## n8n and Muse
- [ ] n8n credentials configured securely.
- [ ] Workflows imported and inactive by default.
- [ ] Workflow errors notify owner.
- [ ] Muse instructions installed in supported environment.
- [ ] No fictitious Muse API/webhook is configured.
- [ ] Muse permissions reviewed.
- [ ] Owner approval gates tested.

## Production release
- [ ] Staging smoke tests pass.
- [ ] PostgreSQL backup and restore tested.
- [ ] Object storage lifecycle and backup configured.
- [ ] Queue monitoring enabled.
- [ ] Alerts configured.
- [ ] Incident runbook reviewed.
- [ ] Account-level kill switch tested.
- [ ] Owner signs off on publishing mode per account.
