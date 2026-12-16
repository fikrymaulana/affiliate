# Affiliate Autopilot

Implementation package for a Muse-operated, multi-market TikTok Shop affiliate business.

**Markets:** Indonesia (`ID`, IDR, `id-ID`) and United States (`US`, USD, `en-US`)  
**Initial strategy:** multi-niche discovery  
**Operator:** Meta Muse (browser/connected-app operator, subject to actual account capabilities)  
**Execution platform:** Node.js/TypeScript services + PostgreSQL + Redis/BullMQ + n8n  
**Status:** implementation blueprint; external platform access is not assumed.

## Start here

1. Read `docs/PRD.md`.
2. Read `docs/ARCHITECTURE.md` and `docs/INTEGRATION-CONTRACTS.md`.
3. Review `docs/ASSUMPTIONS-AND-BOUNDARIES.md`.
4. Apply SQL migrations in `database/migrations/`.
5. Use `openapi/openapi.yaml` as the API contract.
6. Start local infrastructure with `podman compose up -d` (or `docker compose up -d`) from the repository root.
7. Import/implement the workflows described in `n8n/`.
8. Give Claude Code the prompts in `claude-code/` in numerical order.
9. Configure Muse using `muse/` only after account and connector capabilities are verified.

## Local development

Requires Podman with a compose provider (`podman compose` delegates to `docker-compose` or `podman-compose`). Docker Compose works the same way.

```bash
cp .env.example .env          # then replace every replace-with-… value
podman compose up -d          # run from the repository root so .env is loaded
podman compose ps             # postgres and redis should report (healthy)
```

Infrastructure endpoints (bound to 127.0.0.1 only):
- PostgreSQL: `localhost:5432`. The application database is `POSTGRES_DB`; n8n uses a separate `n8n` database, created on first start by `infra/postgres/init/`.
- Redis: `localhost:6379`
- n8n: `http://localhost:5678`

`compose.yaml` starts infrastructure only. Application containers are added by the implementation phases after their source code exists.

The init scripts in `infra/postgres/init/` run only when the Postgres volume is first created. If you started the stack before they existed, recreate the volume (`podman compose down -v`; this deletes local data) or run `CREATE DATABASE n8n;` manually.

Image pulls from Docker Hub are rate-limited for anonymous clients. If a pull fails with `toomanyrequests`, run `podman login docker.io` or retry later.

## Non-negotiable engineering rules

- Do not scrape TikTok or bypass platform controls.
- Do not use browser automation as a workaround for denied API permissions or platform restrictions.
- No production publishing until the relevant TikTok app, scopes, creator authorization, audit and account eligibility are verified.
- Never treat Muse as an externally callable API unless Meta documents and enables such an interface for the account.
- No fabricated product testing, reviews, testimonials, sales figures, commissions or product claims.
- Every material product decision must retain source evidence and observation timestamps.
- Market, currency, account, affiliate link and analytics data must remain correctly scoped.
- Publishing must be idempotent and auditable.
- Secrets belong in environment variables or a secrets manager, never in source control.

## Package contents

- `docs/`: PRD, architecture, contracts, assumptions and operations.
- `database/migrations/`: ordered PostgreSQL migrations.
- `openapi/`: OpenAPI 3.1 API contract.
- `n8n/`: workflow specifications and integration notes.
- `muse/`: operator constitution and task playbooks.
- `claude-code/`: phased implementation prompts.
- `compose.yaml`: local infrastructure (Podman or Docker Compose).
- `infra/`: container support files (Postgres init scripts).
- `checklists/`: testing, release and deployment gates.
