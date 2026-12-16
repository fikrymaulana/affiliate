# Database

Migrations live in `migrations/` and are applied in lexical order. Phase 1 introduces a single migration runner with a ledger table. Until then they can be applied by hand to an empty database:

```bash
for f in database/migrations/*.sql; do
  podman exec -i affiliate-postgres psql -U affiliate -d affiliate_autopilot -v ON_ERROR_STOP=1 < "$f"
done
```

Never edit a migration that may already have been applied anywhere. Add a new one instead. Each file is wrapped in a transaction and is not idempotent, so don't re-run them by hand against an initialized database.

| File | Purpose |
|---|---|
| `001_initial_schema.sql` | Baseline tables and market/niche seed data |
| `002_operations_analytics.sql` | Analytics, agent runs, compliance, audit, idempotency, outbox, capabilities |
| `003_publication_account_fk.sql` | Adds an FK that 001 already declared; the duplicate is dropped in 004 |
| `004_schema_reconciliation.sql` | Phase 0 audit fixes (D-1 … D-21) plus owner imports, control switches and draft publication states |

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
