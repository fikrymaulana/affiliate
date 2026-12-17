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
7. Set up the n8n workflows: follow `n8n/README.md` (credentials, import, activation).
8. Deploy and operate with `docs/RUNBOOK.md`; the security review is `docs/THREAT-MODEL.md`.
9. Give Claude Code the prompts in `claude-code/` in numerical order.
10. Configure Muse using `muse/` only after account and connector capabilities are verified.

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

### Application

Requires Node.js 24 and pnpm 12. Dependencies only resolve to versions published at least 14 days ago (`minimumReleaseAge` in `pnpm-workspace.yaml`).

```bash
pnpm install
pnpm db:migrate               # apply database/migrations to POSTGRES_DB (idempotent)
pnpm apikey create --name owner --role owner   # prints the key once; store it securely
pnpm dev:api                  # http://127.0.0.1:3000/v1/health
pnpm dev:worker
pnpm users create --username owner --role owner   # prompts for a password (12+ characters)
pnpm dev:web                  # dashboard on http://127.0.0.1:3001 (set WEB_SECURE_COOKIE=false outside localhost)
```

The dashboard (`apps/web`) is a server-rendered client of the API: product ranking and CSV import, script review and approval, video preview, publications, exceptions, reports, campaigns and the emergency stop. People log in with a username and password (`pnpm users`); the browser holds only an encrypted, HttpOnly session cookie, never an API key. The Creative Studio (`/creative`) turns a product into concepts, a storyboard and prompts for Google Flow, Gemini / Veo or any AI video tool (`docs/CREATIVE-STUDIO.md`). Growth projects plan follower-growth videos that sell nothing. To add products, follow `docs/PRODUCTS-CSV-GUIDE.md`. It writes with whichever AI key and model you mark active on the AI keys page: Anthropic, OpenAI, Google Gemini, or any OpenAI-compatible endpoint (OpenRouter, Groq, a self-hosted Ollama, …).

| Command | Purpose |
|---|---|
| `pnpm check` | Format check, lint, typecheck and unit tests (no infrastructure needed) |
| `pnpm test:integration` | Tests against the local Postgres and Redis; each file uses its own throwaway database |
| `pnpm build` | Compile every package to `dist/` |
| `pnpm db:status` | Applied and pending migrations |
| `pnpm apikey list` / `pnpm apikey revoke --name <name>` | Manage API clients (roles: `owner`, `reviewer`, `automation`) |
| `pnpm users create\|set-password\|disable\|enable\|list` | Manage dashboard users (`owner` or `reviewer`); a password change or disable ends their sessions |
| `pnpm backup` / `pnpm restore --from <dir> --database <new>` | Encrypted backup and verified restore (`docs/BACKUP-RESTORE.md`) |
| `pnpm smoke` | Staging smoke test against a running deployment (`SMOKE_API_KEY`, `--base`) |
| `pnpm audit:deps` | Dependency vulnerability audit |
| `pnpm n8n:build` | Regenerate the n8n workflow exports in `n8n/workflows/` from `packages/n8n-workflows` |

Owner data (products, analytics, orders, commission statements, costs) is imported per market as CSV or JSON:

```bash
curl -H "Authorization: Bearer $OWNER_KEY" -H 'Idempotency-Key: import-2026-12-16-1' -H 'content-type: text/csv' \
  --data-binary @products.csv 'http://127.0.0.1:3000/v1/imports?market=ID&kind=products&sourceName=products.csv'
```

Background work (discovery, scoring, planning) runs as agent runs. `POST /v1/agent/runs`, `POST /v1/products/{id}/score` and `POST /v1/campaigns/{id}/plan` return a `jobId`; poll `GET /v1/jobs/{jobId}`. Scoring is described in `docs/SCORING-V1.md`.

Content: `content-generation` runs create draft packages from evidence. A person approves them (`PATCH /v1/content/{id}`), then `POST /v1/content/{id}/render` renders a 1080×1920 video and checks it against the policies in `docs/COMPLIANCE-V1.md`. The worker needs `ffmpeg`/`ffprobe` on PATH (the worker image includes them).

Each row is validated against the market; rejected rows are listed in the response with the reason. Product, analytics, order and statement rows need an `observedAt` timestamp. Accepted columns: `IMPORT_COLUMNS` in `packages/domain/src/imports.ts`.

Container images: see the header of `Dockerfile` (`podman build --format docker --target api|worker|web`).

Source layout:

```text
apps/api            Fastify HTTP API (/v1), auth, error handling, health
apps/worker         BullMQ workers (registered from Phase 3), kill-switch guard
apps/web            Dashboard: server-rendered pages over the API, username/password sessions
packages/config     Environment validation
packages/contracts  Zod schemas mirroring openapi/openapi.yaml
packages/database   Pool, migration runner, control switches, API clients
packages/domain     Data access and business rules per aggregate, owner imports
packages/providers  Provider interfaces, mock and manual adapters, contract suites, capability registry, secret store
packages/storage    Content-addressed blob storage (local; S3 in Phase 5)
packages/observability  Structured logging with secret redaction, AppError
packages/queue      Redis connection, kill-switch processor guard
```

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
- `n8n/`: generated workflow exports (`workflows/`) and setup instructions.
- `muse/`: operator constitution and task playbooks.
- `claude-code/`: phased implementation prompts.
- `compose.yaml`: local infrastructure (Podman or Docker Compose).
- `infra/`: container support files (Postgres init scripts).
- `checklists/`: testing, release and deployment gates.
