# Runbook

How to deploy, upgrade, back up, recover and operate Affiliate Autopilot. Alerts in `infra/monitoring/alerts.yml` link to the sections below.

**Publishing stays disabled.** Nothing here enables it. That is the owner's decision, made only after every item in [Before enabling publishing](#before-enabling-publishing) is verified and recorded.

## Topology

One host runs everything (`compose.yaml`):
- **Infrastructure:** Postgres 16 (the application database plus the `n8n` database), Redis 7, n8n
- **Application** (the `app` profile): a one-shot `migrate` job, then `api` and `worker`. They share the `app_data` volume (`DATA_DIR`: import evidence and encrypted provider secrets).

All ports bind to `127.0.0.1`. Put a TLS reverse proxy (Caddy, nginx) in front of the API, and set `TRUST_PROXY_HOPS=1` so rate limits see client addresses. Expose only the API through the proxy: never Postgres, Redis or the n8n editor.

## Configuration

Production loads configuration from the environment only; `.env` is read in development. Every variable is listed in `.env.example`. Production needs:

| Variable | Notes |
|---|---|
| `NODE_ENV=production` | Refuses mock providers. Requires `REPORT_LINK_SECRET`. |
| `POSTGRES_*`, `REDIS_*` | Strong, unique passwords |
| `PUBLISH_MODE=disabled` | The default. Keep it. |
| `REPORT_LINK_SECRET` | ≥ 32 characters. Rotating it revokes every report link. |
| `PUBLIC_BASE_URL` | The address browsers use for report links (the proxy's HTTPS origin) |
| `BACKUP_ENCRYPTION_KEY` | 32 bytes. **Keep a copy off the host:** a backup can't be restored without it. |
| `SECRETS_ENCRYPTION_KEY` | Encrypts AI keys entered on the AI keys page (and provider OAuth tokens later). **Keep a copy off the host:** without it, stored keys are unreadable and have to be entered again. |
| `N8N_ENCRYPTION_KEY` | Encrypts n8n credentials. Back it up with the other keys. |
| `TRUST_PROXY_HOPS` | `1` behind one reverse proxy |
| `RATE_LIMIT_*` | Defaults: 600 reads and 120 writes per client per minute; 60 public page views and 20 failed authentications per IP per minute |
| `ANTHROPIC_API_KEY` | Optional fallback writer when no entry is active on the AI keys page. |
| `CREATIVE_MODEL`, `CREATIVE_EFFORT` | Defaults `claude-opus-5-5` and `medium`. |
| `AI_MONTHLY_BUDGET_USD` | Default 10. Writer runs are refused once the month's metered AI spend reaches it. |
| `WORKER_CONCURRENCY` | Default 1. At most 2 per host while videos are rendered (see `docs/LOAD-TESTS.md`). |

## First deployment

1. Fill the environment, generating every secret (`openssl rand -hex 32`). Store the keys in a password manager.
2. Start the infrastructure: `podman compose up -d postgres redis`.
3. Build and start the application. The `migrate` job runs first, and the API and worker start only if it succeeds.
   ```sh
   APP_VERSION=$(git rev-parse --short HEAD) podman compose --profile app build
   APP_VERSION=$(git rev-parse --short HEAD) podman compose --profile app up -d
   ```
4. Create the dashboard users (each prompts for a password, 12+ characters) and API keys (each is shown once):
   ```sh
   podman exec -it affiliate-api node apps/api/dist/cli/users.js create --username <you> --role owner
   ```
   ```sh
   podman exec affiliate-api node apps/api/dist/cli/api-keys.js create --name owner --role owner
   podman exec affiliate-api node apps/api/dist/cli/api-keys.js create --name n8n --role automation
   podman exec affiliate-api node apps/api/dist/cli/api-keys.js create --name prometheus --role automation
   ```
5. Set up n8n (`n8n/README.md`). Activate WF-04 first: it starts the monitor that `AutomationSilent` watches.
6. Point Prometheus at `GET /v1/metrics` with the `prometheus` key as a bearer token, and load `infra/monitoring/alerts.yml`.
7. Run the staging smoke test. It must end with `all checks passed`:
   ```sh
   podman exec -e SMOKE_API_KEY=<owner key> affiliate-api node apps/api/dist/cli/smoke.js --base http://127.0.0.1:3000
   ```
8. Take the first backup and do a restore drill (see `docs/BACKUP-RESTORE.md`). Then sign the deployment checklist.

### Rootless Podman host (no sudo)

How the home server `kenia` (192.168.3.9, Ubuntu 24.04, Podman 4.9 with docker-compose 1.29) runs it:
- **Code:** a bare repository at `~/git/affiliate-autopilot.git` (the `vps` remote), checked out at `~/apps/affiliate-autopilot`. The `.env` there is mode 0600 and pins `APP_VERSION`. Postgres and Redis use host ports 15432 and 16379.
- **Images:** built on the host with `podman build --format docker --target {api,worker} -t localhost/affiliate-autopilot-{api,worker}:$APP_VERSION .`. Name the services in `compose up`: without names, compose also pulls n8n.
- **Boot:** `loginctl enable-linger` keeps user services running without a login. `podman-restart.service` only restarts `restart: always` containers, so `infra/systemd/affiliate-autopilot.service` runs `compose up` at boot instead. Its `SERVICES` line lists what it starts.
- **Backups:** `infra/systemd/affiliate-autopilot-backup.{service,timer}` runs `pnpm backup --data-container affiliate-api` daily at 02:30 Asia/Jakarta, with `.env` injected through `EnvironmentFile`. The host's system Node is too old, so Node 24 lives in `~/.local/opt/node`, with pnpm installed under it.
- **Units:** install them into `~/.config/systemd/user/`, then run `systemctl --user daemon-reload && systemctl --user enable --now affiliate-autopilot.service affiliate-autopilot-backup.timer`.
- **Access:** Tailscale `serve` terminates HTTPS on one address: `/` goes to the dashboard (`127.0.0.1:3001`) and `/v1` to the API (`127.0.0.1:3000/v1`), both with `TRUST_PROXY_HOPS=1`. `PUBLIC_BASE_URL` is that HTTPS address, so report links keep working.
  ```sh
  tailscale serve --bg --https=443 --set-path=/v1 http://127.0.0.1:3000/v1
  tailscale serve --bg --https=443 --set-path=/ http://127.0.0.1:3001
  ``` The n8n editor is reached through an SSH tunnel (`ssh -L 5678:127.0.0.1:5678 fikry@kenia.tailf651f.ts.net`, which works from any network on the tailnet).

Upgrade on this host: `git push vps main`. Then, on the host: `git pull`, back up, build with the new tag, set `APP_VERSION` in `.env`, and run `systemctl --user restart affiliate-autopilot`.

## Upgrades

1. Read the release notes and check for new migrations: `git diff --stat <old>..<new> -- database/migrations`.
2. **Back up first:** `pnpm backup` (or the container equivalent in `docs/BACKUP-RESTORE.md`).
3. Build the new version: `APP_VERSION=<new> podman compose --profile app build`.
4. Apply it: `APP_VERSION=<new> podman compose --profile app up -d`. Migrations run before the new API and worker start; if a migration fails, its transaction rolls back and the old containers keep running.
5. Run the staging smoke test against the upgraded deployment.

### Rolling back

Migrations are **forward-only**. Each file commits atomically with its ledger row, and an applied file must never change; the migrator refuses a tampered ledger.
- **No new migration in the release:** redeploy the previous image (`APP_VERSION=<old> … up -d`).
- **A migration was applied:** the previous code may not understand the new schema. Choose one:
  - **Restore** the pre-upgrade backup into a new database and point the deployment at it. This loses data written since the backup, so the window should be minutes.
  - **Ship a compensating migration** (the next number) that undoes the change, then redeploy the old code. Use this when data has been written since.

  Never edit or delete an applied migration file.

## Backups

Daily, plus before every upgrade: `pnpm backup` (`docs/BACKUP-RESTORE.md`). Copy each backup directory off the host. Restore with `pnpm restore` into **new** databases, verify, then switch over. Repeat the restore drill every quarter, and after any change to the backup tooling.

## Dashboard

`apps/web` (container `affiliate-web`) is the day-to-day surface: product ranking and CSV import, script review, video preview, publications, exceptions, reports, campaigns and the emergency stop. It talks only to the API.

- **Users:** `podman exec -it affiliate-api node apps/api/dist/cli/users.js create|set-password|disable|enable|list`. Roles are `owner` and `reviewer`; a reviewer approves scripts and handles exceptions but cannot import, change switches or record creator actions.
- **Sessions:** 12 hours. Logging out, changing a password or disabling a user revokes the session in the API at once. Rotating `WEB_SESSION_SECRET` (then `podman compose --profile app up -d web`) logs everyone out.
- **Locked out:** ten wrong passwords lock that username for 15 minutes. Wait, or reset the password with `set-password`.
- **Configuration:** the container gets only `WEB_*`, `NODE_ENV`, `LOG_LEVEL` and `TRUST_PROXY_HOPS`; it never receives database or Redis secrets.

### Creative Studio

`/creative` in the dashboard (see `docs/CREATIVE-STUDIO.md`). The writer runs in the worker, so check `affiliate-worker` logs when a project stays on "The writer is working".
- **"No AI key is active":** add a key on the AI keys page (`/settings/ai`) and pick it, or set `ANTHROPIC_API_KEY` in `.env` and restart.
- **A key stopped working:** use Test on the AI keys page. The message says whether the key was refused or the model ID is unknown. Fix it there with Edit (replace the key or change the model).
- **`AI_BUDGET_REACHED`:** this month's spend is in `GET /v1/costs` (category `content_generation`). Raise `AI_MONTHLY_BUDGET_USD` or wait for the next month.
- **A stuck project:** the page stops waiting when the run ends. If the worker died mid-run, a new request is accepted as soon as that run is no longer `queued` or `running` in `agent_runs`.
- **Files:** stored under the blob store's `creative/` prefix and included in backups like every other blob.

## Emergency stop

The dashboard's **Emergency stop** button (owner only, on the overview) does the same as the call below.


Pause everything at once. This is audited and takes effect for every job dequeued afterwards:
```sh
curl -X PUT "$API/v1/controls" -H "Authorization: Bearer $OWNER_KEY" -H "Idempotency-Key: stop-$(date +%s)" \
  -H 'content-type: application/json' \
  -d '{"scope":"global","jobsEnabled":false,"publishingEnabled":false,"reason":"emergency stop","version":<current>}'
```
Get `version` from `GET /v1/controls`. Market and account scopes work the same way. In-flight provider calls are reconciled, not aborted.

## Rotating secrets

| Secret | How | Effect |
|---|---|---|
| API key | `api-keys create` a replacement, update its user (n8n credential, Prometheus), then `api-keys revoke --name <old>` | Immediate |
| `REPORT_LINK_SECRET` | Set a new value; restart the API | Every existing report link stops working |
| `BACKUP_ENCRYPTION_KEY` | Set a new value for new backups | **Keep the old key** for as long as you keep backups made with it |
| Postgres / Redis passwords | Change in the database and the environment together; restart the application | Brief restart |
| Telegram bot token | Revoke with @BotFather; update the n8n credential | Immediate |

## Alerts

### API down
`AutopilotApiDown`. Check `podman ps` and `podman logs affiliate-api`, and `GET /v1/health` from the host. A 503 from health names the failing dependency (database or Redis). Restart with `podman compose --profile app up -d api`.

### Errors
`AutopilotHighErrorRate`. Find 500s in the API log (`"level":"error"`, `"unhandled error"`); each carries a `correlationId` that the client also received. A burst right after an upgrade means rolling back (see [Rolling back](#rolling-back)).

### Latency
`AutopilotSlowRequests`. Check Postgres load (`pg_stat_activity`) and host CPU. The load test baseline is p95 < 20 ms at 10 concurrent clients, < 160 ms at 100 (`docs/LOAD-TESTS.md`). Sustained slowness at low traffic points at the database.

### Outbox stalled
`AutopilotOutboxStalled`. Run requests are committed but not reaching the queue, because the worker (which runs the relay) or Redis is down. Check `podman logs affiliate-worker` and Redis health. Nothing is lost: the relay delivers the backlog once it runs, and the event id is the job id, so nothing runs twice.

### Queue backlog
`AutopilotQueueBacklog`. Runs wait for a worker. Check that the worker is running and that jobs aren't paused (`GET /v1/controls`, `jobsEnabled`). A sustained render backlog can justify `WORKER_CONCURRENCY=2`, or a second worker host.

### Failed runs
`AutopilotRunsDeadLettered`. A run used all 5 attempts. `GET /v1/agent/runs?status=dead_lettered`, then follow its `traceId` in the worker log. Every such run also raised a `workflow_failed` exception, which WF-04 sends to Telegram. Fix the cause, then start the workflow again; a new run is a new idempotency slot.

### Exceptions
`AutopilotCriticalExceptions`. Read `GET /v1/exceptions?status=open&severity=critical`:
- `publication_rejected`: authorization or scope. Reconnect the account; never retry blindly.
- `publication_uncertain`: let reconciliation run. **Never repost by hand**: that is how duplicates happen.
- `workflow_failed`: see [Failed runs](#failed-runs).

Acknowledge with `PATCH /v1/exceptions/{id}`.

### Automation silent
`AutopilotAutomationSilent`. No `publication-monitor` run has succeeded for an hour, so n8n (which starts it every 15 minutes) or the worker is down. While this lasts, nothing reaches Telegram. Check `podman logs affiliate-n8n`, that WF-04 is active, and the n8n executions list for failures.

### Stale data
`AutopilotDiscoveryStale` and `AutopilotAnalyticsStale`. The scheduled workflow didn't succeed. Check the n8n executions for WF-01 and WF-05, then the agent runs for that workflow. Reports keep showing the last data along with its as-of time; scores lose confidence as evidence ages.

### Publications stuck
`AutopilotPublicationsInFlight`. A publication has been submitting, processing or reconciling for two hours. Check `GET /v1/publications?status=reconciling` and the reconcile runs. If the provider can't confirm either way, the owner checks the account in the TikTok app and records the outcome; never resubmit by hand.

## Production capability verification

Do this per market (ID and US separately), and record each result in `docs/verification-record.md` with the date and evidence. **Nothing is assumed from documentation alone.**

1. **Creator eligibility:** the owner's TikTok account qualifies for the affiliate program in that market (screenshot of the program status).
2. **App and scopes:** the TikTok developer app is approved for the scopes in use. Record the approval email or console screenshot, and the scope list.
3. **Account authorization:** connect the account. `GET /v1/capabilities?accountId=…` must show each needed capability as `available`, not `requires_approval` or `unknown`.
4. **Content Posting audit status:** unaudited apps can post only to private accounts (see the verification record). Record whether the audit is passed.
5. **Product association:** whether a posted video can carry the product link through any supported API. Until verified, product links are attached by the creator in the app (`attached_by_creator`).
6. **Policy gates:** the disclosure policy is researched for the market (ID is unresearched, so its content is held for review), and the compliance policies are reviewed.
7. **Affiliate data:** the orders and commission fields, and their attribution windows, match what the analytics code expects.

## Before enabling publishing

All of the following must be true, with evidence recorded, before `PUBLISH_MODE` or any switch changes:
- Every item in [Production capability verification](#production-capability-verification) is verified for that market.
- A draft-mode publication has been run end to end against the real provider on a test account and reconciled.
- The owner has decided the account's publishing mode and recorded the decision.

Then enable it in the narrowest scope (one account, `draft`), and watch the first publications through.
