# n8n Workflow Specifications

These are implementation specifications, not pre-authorized live integrations. Build/import workflows only after the API endpoints exist. Use n8n credentials for API authentication; never embed secrets in workflow JSON.

## Shared conventions
- API base URL is an n8n environment variable `AUTOPILOT_API_BASE_URL`.
- Authentication uses an n8n Header Auth credential.
- All API writes include `Idempotency-Key`.
- Use `market=ID` and `market=US` as separate workflow branches.
- Workflow errors go to an error handler and create an `agent_run`/audit event.
- Do not call TikTok endpoints directly from generic workflow nodes; use backend provider adapters.

## WF-01 Daily Product Discovery
Trigger: Cron daily at 06:00 in each market's configured timezone.
Steps:
1. Create agent run via `POST /agent/runs` with workflow `product-discovery`.
2. For each active market, enqueue discovery using the internal worker command (implemented in API).
3. Poll job/run status.
4. On completion, fetch `GET /products?market=...`.
5. Generate/store report through API.
6. Notify owner through a configured channel.
Failure: stop that market branch; do not silently mark success.

## WF-02 Weekly Campaign Planning
Trigger: Monday 07:00 market-local.
Steps:
1. Fetch previous campaign and analytics.
2. Start `campaign-planning` agent run.
3. Request campaign plan.
4. Save proposed campaign.
5. Produce owner report.
6. Do not activate campaign if no eligible products exist.

## WF-03 Content Production
Trigger: every 4 hours; process pending content in bounded batches.
Steps:
1. Fetch approved content ideas.
2. Enqueue script/storyboard completion.
3. Enqueue asset generation and render.
4. Run compliance check.
5. Mark content ready only when render and compliance pass.
6. Route failures to exception queue.

## WF-04 Publication Scheduler
Trigger: every 5 minutes.
Steps:
1. Fetch due publications.
2. Verify account publishing mode and provider capabilities.
3. If disabled, do not execute.
4. If draft, call provider draft adapter only when scope exists.
5. If direct, require all authorization/audit/consent/compliance gates.
6. Use idempotency key and reconcile status before retry.
7. Notify on failure.

## WF-05 Analytics Ingestion
Trigger: every 6 hours (provider limits permitting).
Steps:
1. Fetch active accounts/publications.
2. Request supported metrics from provider adapter.
3. Normalize and store immutable snapshots.
4. Reconcile affiliate order/commission reports separately.
5. Record metric windows and currency.
6. Do not infer unavailable metrics.

## WF-06 Weekly Optimization Report
Trigger: Sunday 18:00 market-local.
Steps:
1. Aggregate snapshots by market, niche, product and angle.
2. Compare only equivalent attribution windows.
3. Calculate CTR/CVR/EPC where denominators exist.
4. Identify winners with sample-size caveats.
5. Recommend experiments; do not overfit tiny samples.
6. Save report and notify Muse/owner.

## Muse interaction boundary
No workflow should call a fictitious Muse endpoint. Muse can review reports using its supported browser/connectors or the owner can provide a report in Muse. If a real supported integration is later verified, add it as a separate workflow and document the exact connector/action, permissions and contract.
