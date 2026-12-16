# Phase 4 — Product Intelligence

Implement:
- provider ingestion jobs
- normalization and evidence persistence
- duplicate detection by market/provider/external ID
- freshness checks
- versioned weighted scoring model
- confidence calculation that penalizes missing data
- product ranking and explanations
- daily discovery workflow endpoint

Initial weights: demand 25, commission 20, demonstration 20, price 15, competition 10, seller reliability 10.

Do not treat missing fields as zero evidence of demand or positive evidence. Explain unknowns. Persist model version and source references.

Acceptance:
- seeded mock data yields deterministic scores.
- repeated ingestion is idempotent.
- product score rationale references evidence.
