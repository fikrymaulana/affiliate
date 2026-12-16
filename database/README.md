# Database

Apply migrations in lexical order using your migration runner (recommended: node-pg-migrate, Drizzle migrations, or another single chosen tool).

```bash
psql "$DATABASE_URL" -f migrations/001_initial_schema.sql
psql "$DATABASE_URL" -f migrations/002_operations_analytics.sql
```

For a real deployment, use a migration runner and maintain a migration ledger. Do not manually re-run non-idempotent migrations against an initialized database.

Notes:
- UUID primary keys are generated with `pgcrypto`.
- Currency is stored on product and analytics records to avoid ambiguous financial values.
- Product observations and analytics snapshots are append-oriented history.
- `accounts.token_secret_ref` stores a reference to encrypted credentials, not the token.
- The `publications.account_id` FK is intentionally added by the next migration after account ownership policy is finalized; add it before production. (See migration 003.)
