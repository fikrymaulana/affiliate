# Database

Migrations live in `migrations/` and are applied in lexical order by the runner in `packages/database/src/migrator.ts`:

```bash
pnpm db:migrate    # apply pending migrations
pnpm db:status     # list applied and pending
```

How the runner works:
- **Ledger.** Applied migrations are recorded in `schema_migrations` with a SHA-256 of the file.
- **One transaction per file.** A file may wrap itself in a single outer `BEGIN;` … `COMMIT;`, which 001–004 do. The runner strips that wrapper and applies the body and its ledger row together, so a failed migration leaves no trace. Any other transaction control in a file is rejected.
- **Tamper detection.** If an applied file's checksum changes, or an applied file disappears, the runner refuses to continue.
- **Concurrency.** A Postgres advisory lock serializes concurrent runners. For example, two deploys starting at once apply each migration exactly once.

Never edit a migration that may already have been applied anywhere. Add a new one instead. Don't apply files by hand with `psql` against a database the runner manages, because the ledger won't know about them.

| File | Purpose |
|---|---|
| `001_initial_schema.sql` | Baseline tables and market/niche seed data |
| `002_operations_analytics.sql` | Analytics, agent runs, compliance, audit, idempotency, outbox, capabilities |
| `003_publication_account_fk.sql` | Adds an FK that 001 already declared; the duplicate is dropped in 004 |
| `004_schema_reconciliation.sql` | Phase 0 audit fixes (D-1 … D-21) plus owner imports, control switches and draft publication states |
| `005_phase2_operations.sql` | Outbox retry/backoff columns, agent run job ID and creator, exception resolution note, pagination indexes, seed niche rationale |
| `006_observation_dedupe.sql` | An identical product observation (product, time, source, evidence type) is recorded once |
| `007_product_intelligence.sql` | Per-market freshness window, stored score inputs, run attempts, scoring model v1 parameters (docs/SCORING-V1.md) |
| `008_compliance_policies.sql` | Compliance policies v1 per market (docs/COMPLIANCE-V1.md); `compliance_checks.policy_version` widened to TEXT |

## Invariants enforced by the schema (after 004)

- **Market isolation.** Products, observations, links, scores, content, videos, publications, analytics, orders and statements carry `market_id`, and composite foreign keys (`(x_id, market_id)`) stop rows from different markets being joined. A publication's affiliate link must belong to the publishing account.
- **Currency.** `assert_market_currency()` rejects any row whose `currency` differs from its market's currency. Operating costs are the exception: they may be billed in another currency and carry an explicit FX rate.
- **History.** `product_observations`, `analytics_snapshots`, `affiliate_orders` and `commission_statements` are append-only observations keyed by `observed_at`.
- **Dedupe.** `products.external_product_id` is required (owner imports use a stable key). `provider_capabilities` uses `UNIQUE NULLS NOT DISTINCT`.
- **State machines.** Status columns have CHECK constraints that mirror the enums in `openapi/openapi.yaml`.
- **Concurrency.** Editable tables have `version`, incremented by trigger. Writers update with `WHERE id = $1 AND version = $2`.
- **Safe defaults.** Global and per-market `control_switches` are seeded with `publishing_enabled = false`.

## Other notes

- UUID primary keys use `gen_random_uuid()`.
- `accounts.token_secret_ref` stores a reference to encrypted credentials, never the token.
- `accounts.capability_snapshot` is deprecated. `provider_capabilities` is the source of truth.
- Scoring weights live in `scoring_models`. `product_scores.model_version` references it, so every score is reproducible.
