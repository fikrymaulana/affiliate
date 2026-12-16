# Phase 6 — Publishing and Analytics

Implement publication state machine:
queued -> validating -> ready -> submitting -> processing -> published
and failure/blocked/reconciliation states.

Modes:
disabled, draft, direct. Default disabled.

Enforce:
- account authorization
- provider capability status
- required scopes
- audit/approval status
- content compliance
- creator settings/consent steps
- idempotency and reconciliation
- provider rate limits
- no duplicate retries for uncertain results

Do not claim Content Posting API creates a shoppable product anchor. Model affiliate product association as a separate capability.

Implement analytics snapshots and attribution metadata. Preserve raw metric names and provider evidence. Compute CTR/CVR/EPC only when valid.

Acceptance:
- mock provider end-to-end publication test.
- blocked direct post when any gate is absent.
- uncertain result reconciles before retry.
- analytics ingestion is idempotent.
