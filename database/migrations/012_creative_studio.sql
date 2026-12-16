-- 012: AI Creative Studio. A project turns one product into concepts, a storyboard and prompts for
-- external AI video tools. Generated and edited versions are append-only revisions, so nothing a
-- person wrote or approved is overwritten; reference files live in the private blob store.
BEGIN;

CREATE TABLE creative_projects (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  market_id UUID NOT NULL REFERENCES markets(id),
  product_id UUID NOT NULL,
  campaign_id UUID,
  title VARCHAR(120) NOT NULL CHECK (length(trim(title)) > 0),
  status VARCHAR(30) NOT NULL DEFAULT 'draft' CHECK (status IN
    ('draft','concepts_ready','concept_selected','storyboard_ready','prompts_ready','handed_off','archived')),
  settings JSONB NOT NULL,
  selected_concept_id VARCHAR(8),
  -- The content package created at hand-off; from there the normal review pipeline applies.
  content_id UUID,
  -- A generation run in flight; a second request is refused until it finishes.
  pending_run_id UUID REFERENCES agent_runs(id),
  created_by VARCHAR(255) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- Composite FKs keep the product, campaign and content in the project's market.
  FOREIGN KEY (product_id, market_id) REFERENCES products(id, market_id),
  FOREIGN KEY (campaign_id, market_id) REFERENCES campaigns(id, market_id),
  FOREIGN KEY (content_id, market_id) REFERENCES content_ideas(id, market_id)
);

CREATE INDEX idx_creative_projects_market_updated ON creative_projects (market_id, updated_at DESC, id DESC);

CREATE TABLE creative_revisions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id UUID NOT NULL REFERENCES creative_projects(id) ON DELETE CASCADE,
  kind VARCHAR(20) NOT NULL CHECK (kind IN ('concepts','storyboard','prompts')),
  -- Prompt sets are kept per external tool; concepts and storyboards have no target.
  target VARCHAR(30) CHECK (target IN ('google_flow','gemini_veo','generic')),
  revision INTEGER NOT NULL CHECK (revision >= 1),
  source VARCHAR(10) NOT NULL CHECK (source IN ('ai','user','system')),
  generator VARCHAR(80),
  model_version VARCHAR(120),
  agent_run_id UUID REFERENCES agent_runs(id),
  note TEXT,
  data JSONB NOT NULL,
  created_by VARCHAR(255) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((kind = 'prompts') = (target IS NOT NULL))
);

CREATE UNIQUE INDEX uq_creative_revisions ON creative_revisions (project_id, kind, COALESCE(target, ''), revision);

CREATE TABLE creative_assets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id UUID NOT NULL REFERENCES creative_projects(id) ON DELETE CASCADE,
  scene_key VARCHAR(8) CHECK (scene_key ~ '^s[0-9]{1,3}$'),
  kind VARCHAR(30) NOT NULL CHECK (kind IN
    ('product_image','reference_image','brand_asset','logo','generated_clip','other')),
  file_name VARCHAR(255) NOT NULL,
  mime_type VARCHAR(120) NOT NULL,
  size_bytes BIGINT NOT NULL CHECK (size_bytes > 0),
  sha256 CHAR(64) NOT NULL,
  storage_provider VARCHAR(40) NOT NULL,
  storage_key TEXT NOT NULL,
  notes TEXT,
  created_by VARCHAR(255) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  removed_at TIMESTAMPTZ
);

CREATE INDEX idx_creative_assets_project ON creative_assets (project_id) WHERE removed_at IS NULL;

COMMIT;
