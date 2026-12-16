# Application images (Podman or Docker). Not part of compose.yaml until later phases.
#   podman build --format docker --target api    -t affiliate-autopilot-api .
#   podman build --format docker --target worker -t affiliate-autopilot-worker .
# `--format docker` keeps HEALTHCHECK; Podman's default OCI format drops it.
# Migrations run from the api image:
#   podman run --rm --env-file .env -e POSTGRES_HOST=<host> affiliate-autopilot-api \
#     node packages/database/dist/cli/migrate.js up

FROM docker.io/library/node:24-alpine AS base
RUN npm install --global pnpm@12.14.0
WORKDIR /app

FROM base AS build
# Manifests first so dependency installation is cached independently of source changes.
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json tsconfig.build.json ./
COPY apps/api/package.json apps/api/
COPY apps/worker/package.json apps/worker/
COPY packages/config/package.json packages/config/
COPY packages/contracts/package.json packages/contracts/
COPY packages/database/package.json packages/database/
COPY packages/observability/package.json packages/observability/
COPY packages/queue/package.json packages/queue/
RUN pnpm install --frozen-lockfile
COPY apps ./apps
COPY packages ./packages
RUN pnpm build \
 && pnpm install --frozen-lockfile --prod \
 && find apps packages -mindepth 2 -maxdepth 2 \( -name src -o -name test -o -name 'tsconfig*.json' \) -exec rm -rf {} + \
 && find apps packages -name '*.tsbuildinfo' -delete

FROM docker.io/library/node:24-alpine AS runtime
ENV NODE_ENV=production \
    MIGRATIONS_DIR=/app/database/migrations
WORKDIR /app
COPY --from=build --chown=node:node /app ./
COPY --chown=node:node database/migrations ./database/migrations
USER node

FROM runtime AS api
ENV API_HOST=0.0.0.0 \
    API_PORT=3000
EXPOSE 3000
HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3000/v1/health >/dev/null || exit 1
CMD ["node", "apps/api/dist/server.js"]

FROM runtime AS worker
CMD ["node", "apps/worker/dist/main.js"]
