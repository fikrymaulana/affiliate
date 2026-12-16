# n8n workflows

The exports in `workflows/` are generated from `packages/n8n-workflows/src/workflows.ts`. Edit the generator, then run `pnpm n8n:build`; a unit test fails if the exports and the generator drift apart. Don't edit the JSON by hand.

## Rules every workflow follows

- **n8n triggers, reads and notifies. Business logic stays in the API and workers.** n8n never decides what to publish, never calls `/publications/{id}/execute`, and never calls TikTok. Publication timing belongs to the backend scheduler (C-6).
- **Authenticated as `automation`.** The API key lives in an n8n *Header Auth* credential named `Autopilot API (automation key)`. No secret appears in any export; a test checks this.
- **Inactive on import.** You activate each workflow yourself.
- **One workflow per market** for anything scheduled by the clock, with the market's time zone in the workflow settings: ID `Asia/Jakarta`, US `America/New_York` (W-1).
- **Every write carries an `Idempotency-Key`** made of `workflow:market:slot[:item]`. For example, `wf01:US:2026-12-16:discovery`. Re-running a slot replays the stored response instead of starting a second run (W-2).
- **Polling is bounded.** A wait-and-check loop gives up after a fixed number of checks and fails the execution.
- **Failures are recorded and announced.** Every workflow names `WF-00 Error handler` as its error workflow.
  - WF-00 records the failure in the API (`POST /exceptions`, category `automation_failure`, with the execution id and URL).
  - It then alerts you on Telegram. The alert is still sent if the API is down.
  - Runs that fail inside the worker raise `workflow_failed` exceptions, which WF-04 relays.

## Workflows

| Export | Schedule (market-local) | What it does |
|---|---|---|
| `WF-00-error-handler` | on error | Records an `automation_failure` exception, then sends a Telegram alert |
| `WF-01-daily-discovery-{ID,US}` | daily 06:00 | `product-discovery` run → waits → daily discovery and operations reports → signed links → Telegram |
| `WF-02-weekly-campaign-planning-{ID,US}` | Mon 07:00 | Asks the planner to propose products for each draft or active campaign (it never selects or activates) → campaign report → Telegram |
| `WF-03-content-production-{ID,US}` | every 4 h | `content-production` run per active campaign. Drafts wait for your approval; only approved packages are rendered |
| `WF-04-monitor` | every 15 min (UTC) | `publication-monitor` run per market (overdue, stuck in flight > 1 h, draft waiting > 24 h) → relays every new open exception to Telegram |
| `WF-05-analytics-ingestion-{ID,US}` | every 6 h at :30 | `analytics-ingestion` run |
| `WF-06-weekly-optimization-{ID,US}` | Sun 18:00 | Weekly optimization report → signed link → Telegram |

WF-04 tracks the newest `createdAt` it has seen; it uses the database's clock, never n8n's. Each window overlaps the previous one by 5 minutes, and ids already sent are skipped. n8n saves this state only for active (scheduled) executions, so a manual test run always looks back 15 minutes.

## Setup

1. **API key** for n8n (shown once):
   ```sh
   pnpm apikey create --name n8n --role automation
   ```
2. **Telegram bot.** Create a bot with @BotFather and note its token. Send the bot a message, then read your chat id from `https://api.telegram.org/bot<token>/getUpdates`. Put the chat id in `.env` as `AUTOPILOT_TELEGRAM_CHAT_ID`.
3. **Start n8n:**
   ```sh
   podman compose up -d n8n
   ```
   Pulling the image from Docker Hub may need `podman login docker.io` first. The container reaches the API on the host at `AUTOPILOT_API_BASE_URL` (default `http://host.containers.internal:3000`).
4. **Create two credentials** in n8n (Settings → Credentials), with exactly these names:
   - *Header Auth* `Autopilot API (automation key)`: name `Authorization`, value `Bearer <key from step 1>`
   - *Telegram API* `Autopilot Telegram bot`: the bot token
5. **Import the workflows** (inactive), one file per command. The exports share tags by name. A single `--separate` import runs in one transaction and tries to create the same tag twice, so nothing imports (verified on 2.49.9).
   ```sh
   for f in n8n/workflows/*.json; do
     podman exec affiliate-n8n n8n import:workflow --input=/opt/affiliate-n8n-specs/workflows/$(basename "$f")
   done
   ```
6. **Link the credentials.** Open each workflow and select the two credentials on any node that shows one as missing, then save. Run it once by hand and check the result.
7. **Activate** the workflows you want. WF-00 doesn't need activating: n8n calls it as the error workflow.

The links in reports point at `PUBLIC_BASE_URL` (default `http://localhost:3000`), the address *your browser* uses to reach the API. That's different from the container's address in step 3.

## Verification status

Checked by tests against the API and its spec:
- every API call matches a spec operation open to `automation`, with an idempotency key on each write
- no secrets appear, and there are no TikTok or publication-execute calls
- the graphs are connected, and polling loops are bounded
- the Code nodes compile

Verified inside n8n 2.49.9 on the `kenia` deployment (2026-12-16): import, credentials, a manual WF-01 run with its Telegram message, and scheduled WF-04 runs. See `docs/verification-record.md`.

Credentials can also be created without the editor. Import them with `n8n import:credentials`, using the ids the nodes reference (`autopilot-api-key`, `autopilot-telegram`); n8n encrypts the data on import. Workflows are switched on with `n8n publish:workflow --id=<id>`, and a running n8n picks the change up without a restart.
