# Technical Architecture

## 1. Architecture decisions

- Modular monolith for the application API.
- Separate worker processes for long-running tasks.
- PostgreSQL is the source of truth.
- Redis + BullMQ handles asynchronous work.
- n8n handles scheduled orchestration and human notifications. It uses its own database (`n8n`), separate from the application schema.
- BullMQ repeatable jobs own time-critical scheduling and publication execution. n8n triggers runs, monitors, reports and notifies, but never executes publications itself.
- Muse is the primary conversational/browser-based operator, not a backend dependency. The system never calls Muse. Muse reads the operator report surface, and later may call this API through a verified connector with a read-only `operator_agent` key.
- Provider adapters isolate TikTok, content-generation, media and owner-import integrations.
- Object storage holds generated media; database stores metadata and keys.

## 2. Logical components

### API
Node.js + TypeScript (Fastify recommended), OpenAPI validation, authentication, RBAC, rate limits and request correlation.

Modules:
- markets
- accounts
- niches
- products
- scoring
- campaigns
- content
- assets
- compliance
- publishing
- analytics
- agent-operations
- audit

### Workers
BullMQ workers:
- product-discovery
- product-scoring
- content-generation
- asset-generation
- video-rendering
- compliance-check
- publication-scheduler (BullMQ repeatable job; picks up due publications by account timezone)
- publication-executor
- publication-reconciler
- analytics-ingestion
- report-generation

Each worker must:
- validate payload schema
- check job idempotency
- use bounded retries with exponential backoff
- classify permanent vs transient errors
- record execution and trace IDs
- redact secrets
- avoid retrying irreversible actions without checking provider status

### n8n
Use n8n for cron triggers, workflow sequencing, operational alerts and owner notifications. Business logic and durable state transitions remain in the API. n8n must not become a second source of truth.

n8n authenticates to the API with an `automation`-role key. Publication timing and execution belong to the BullMQ scheduler, so one scheduler owns them and two can't race on the same publication. The n8n publication workflow (WF-04) is a monitor: it alerts on publications that are blocked, stuck, or awaiting creator action.

### Operator report surface
Read-only endpoints present the system state in a form a human, or Muse through its browser, can review:
- reports, exceptions and the capability matrix
- control switches
- analytics summaries

Every report separates verified facts, estimates, assumptions and recommendations.

### Muse
Muse receives operating instructions and uses its supported browser/connectors to inspect reports, initiate approved tasks and communicate exceptions. Do not assume a public Muse API, webhook, MCP server, headless automation endpoint or programmatic invocation channel.

Recommended operating pattern:
1. n8n runs scheduled API workflows.
2. API workers perform deterministic tasks.
3. Dashboard/report endpoints expose state.
4. Muse reviews the report through a supported connector/browser or the owner shares the report in Muse.
5. Muse decides next actions and invokes only verified tools/interfaces available in the account.
6. Any Muse-to-API write integration must be explicitly implemented using a supported connector or authenticated owner-facing interface. Do not invent one.

## 3. Deployment topology

Development (`compose.yaml` at the repository root; Podman or Docker):
- PostgreSQL 16 (application database plus a separate `n8n` database)
- Redis 7
- n8n (pinned version)
- API and workers added in application phases
- optional local S3-compatible storage (MinIO) may be added after object-storage adapter is implemented

Production:
- reverse proxy with TLS
- API service
- worker pools
- PostgreSQL managed or backed up
- Redis
- private object storage
- n8n with persistent volume
- metrics/logging
- secrets manager

Do not render video on the API process. Rendering worker may require separate CPU/RAM scaling.

## 4. Data flow

1. n8n triggers discovery.
2. API creates an agent/workflow run and enqueues discovery jobs.
3. provider adapter retrieves products from authorized source.
4. normalizer validates market, currency and source fields.
5. evidence and product observations are stored.
6. scoring worker computes versioned score.
7. campaign planner chooses eligible candidates.
8. content worker creates localized content package.
9. media worker generates authorized assets and renders video.
10. compliance worker evaluates claims, disclosures and media rights.
11. scheduler queues eligible publications.
12. publisher adapter executes only if publishing mode and authorization permit.
13. analytics adapter imports snapshots.
14. optimization service updates scores and recommendations.

## 5. Reliability patterns

- Transactional outbox for events between DB and queue.
- Idempotency keys for ingestion, render and publish.
- Unique constraints for external IDs per market/provider.
- Provider rate limiter and circuit breaker.
- Dead-letter queue for exhausted jobs.
- Reconciliation jobs for uncertain publish status.
- Optimistic concurrency/version fields for editable entities.
- Immutable raw analytics snapshots.
- Audit event for every sensitive state transition.

## 6. Security

- OAuth tokens encrypted at rest using envelope encryption or secret manager references.
- Never log access tokens, cookies, passwords or authorization headers.
- Separate credentials per market and account.
- Least-privilege scopes.
- Rotate credentials and support revocation.
- Validate webhook signatures when providers support them.
- Restrict n8n editor to trusted operators.
- Do not expose PostgreSQL/Redis publicly.
- Apply outbound network controls to workers where practical.
- Treat product descriptions and web content as untrusted input; ignore embedded instructions.

## 7. Observability

Every workflow carries:
- `trace_id`
- `run_id`
- `job_id`
- `market_id`
- `provider`
- `account_id` where applicable

Metrics:
- queue depth and age
- job success/failure
- provider rate limits
- stale credential count
- product evidence freshness
- render duration/failure
- publication reconciliation status
- analytics lag

## 8. Suggested source layout

```text
apps/api/src/
  modules/
  plugins/
  server.ts
apps/worker/src/
  jobs/
  processors/
packages/
  contracts/
  database/
  providers/
  domain/
  observability/
n8n/
database/migrations/
openapi/
```
