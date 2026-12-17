-- 015: growth projects in the Creative Studio. A growth project makes follower-growth videos for
-- a niche and topic, with no product, so it never hands off to the affiliate content pipeline.
BEGIN;

ALTER TABLE creative_projects
  ALTER COLUMN product_id DROP NOT NULL,
  ADD COLUMN kind VARCHAR(10) NOT NULL DEFAULT 'product' CHECK (kind IN ('product','growth')),
  ADD COLUMN topic TEXT,
  ADD COLUMN niche_id UUID REFERENCES niches(id),
  ADD CONSTRAINT chk_creative_projects_kind CHECK (
    (kind = 'product' AND product_id IS NOT NULL)
    OR (kind = 'growth' AND product_id IS NULL AND campaign_id IS NULL AND content_id IS NULL)
  );

COMMIT;
