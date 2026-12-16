# Phase 1 — Foundation

Read the repository documentation first.

Implement:
- TypeScript monorepo or workspace using pnpm.
- Fastify API in `apps/api`.
- shared contracts and Zod schemas.
- PostgreSQL connection and migration runner.
- Redis connection.
- health endpoint.
- structured logging, request IDs and centralized error handling.
- Dockerfile(s) for API and worker (do not add them to compose until implemented).
- configuration validation from environment variables.
- Vitest tests.

Use the supplied OpenAPI contract as the target. If you find schema inconsistencies, document and resolve them explicitly rather than silently drifting.

Acceptance:
- `pnpm install`, lint, typecheck and tests pass.
- API `/v1/health` responds.
- migrations run against an empty database.
- secrets are never logged.
