-- 006: recording an identical observation twice is a no-op, so overlapping owner exports and
-- repeated ingestion never duplicate product history.
BEGIN;

DELETE FROM product_observations a
 USING product_observations b
 WHERE a.product_id = b.product_id
   AND a.observed_at = b.observed_at
   AND a.source_url = b.source_url
   AND a.evidence_type = b.evidence_type
   AND a.id > b.id;

CREATE UNIQUE INDEX uq_product_observations_identity
  ON product_observations (product_id, observed_at, source_url, evidence_type);

COMMIT;
