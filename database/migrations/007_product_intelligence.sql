-- 007: product intelligence. Per-market freshness, reproducible score inputs, run attempts, and
-- the normalization parameters of scoring model v1.
BEGIN;

-- Evidence older than this is stale: excluded from planning and halves score confidence.
ALTER TABLE markets
  ADD COLUMN freshness_hours INTEGER NOT NULL DEFAULT 72 CHECK (freshness_hours BETWEEN 1 AND 2160);

-- Everything a score was computed from, so it can be recomputed and audited.
ALTER TABLE product_scores
  ADD COLUMN inputs JSONB NOT NULL DEFAULT '{}',
  ADD COLUMN as_of TIMESTAMPTZ;

ALTER TABLE agent_runs
  ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0);
CREATE INDEX idx_agent_runs_job ON agent_runs (job_id);

-- Normalization for v1. Applied only while no score uses v1 yet, so existing scores stay
-- reproducible; later changes need a new model version.
UPDATE scoring_models
   SET description = 'PRD §7 weights; components normalized per market from recorded evidence only',
       normalization = '{
         "demand": {"method": "log10_review_count", "pointsPerDecade": 25},
         "commission": {"method": "commission_per_sale_vs_target", "target": {"ID": 20000, "US": 2.00}},
         "price": {"method": "linear_low_is_better", "low": {"ID": 50000, "US": 10}, "high": {"ID": 1000000, "US": 100}},
         "seller": {"method": "rating_3_to_5_times_availability", "availabilityFactor": {"available": 1, "limited": 0.5, "unavailable": 0, "discontinued": 0, "unknown": 1}},
         "demonstration": {"method": "not_computed_in_v1"},
         "competition": {"method": "not_computed_in_v1"},
         "unknownComponents": "contribute 0 to the total and reduce confidence",
         "confidence": {"method": "known_weight_share", "staleFactor": 0.5}
       }'
 WHERE version = 'v1'
   AND NOT EXISTS (SELECT 1 FROM product_scores WHERE model_version = 'v1');

COMMIT;
