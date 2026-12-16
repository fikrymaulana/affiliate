# Phase 7 — n8n and Muse Operations

Implement n8n workflows from `n8n/README.md`:
- daily discovery
- weekly campaign planning
- content production
- publication scheduler
- analytics ingestion
- weekly optimization report

Use authenticated API calls and n8n credentials. Keep business logic in API/workers. Export workflow JSON and document credential setup.

Prepare Muse operating instructions from `muse/`. Do not invent a Muse webhook/API. Muse can review dashboard/report information through its supported browser/connectors. If a real connector is available, document its name, permission and exact tested contract.

Acceptance:
- workflow exports are version-controlled.
- workflows are inactive by default.
- publication workflow respects backend safety gates.
- failure notifications and run correlation work.
