# Application images (Podman or Docker). compose.yaml builds them in the `app` profile.
#   podman build --format docker --target api    -t affiliate-autopilot-api .
#   podman build --format docker --target worker -t affiliate-autopilot-worker .
#   podman build --format docker --target web    -t affiliate-autopilot-web .
# `--format docker` keeps HEALTHCHECK; Podman's default OCI format drops it.
# Mount a volume at DATA_DIR (default /app/.data): import evidence is written there.
# Migrations run from the api image:
#   podman run --rm --env-file .env -e POSTGRES_HOST=<host> affiliate-autopilot-api \
#     node packages/database/dist/cli/migrate.js up

FROM docker.io/library/node:24-alpine AS base
RUN npm install --global pnpm@12.14.0
WORKDIR /app

FROM base AS build
# The whole workspace is copied before installing: a per-package manifest list goes stale whenever
# a package is added, which breaks the build.
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json tsconfig.build.json ./
COPY apps ./apps
COPY packages ./packages
RUN pnpm install --frozen-lockfile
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
# Rendering needs FFmpeg (H.264/AAC) and a font for the text cards; Noto Sans is OFL-licensed.
USER root
RUN apk add --no-cache ffmpeg font-noto
USER node
CMD ["node", "apps/worker/dist/main.js"]

FROM runtime AS web
# The dashboard reaches data only through the API; it gets no database or Redis secrets.
ENV WEB_HOST=0.0.0.0 \
    WEB_PORT=3001
EXPOSE 3001
HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3001/healthz >/dev/null || exit 1
CMD ["node", "apps/web/dist/server.js"]
