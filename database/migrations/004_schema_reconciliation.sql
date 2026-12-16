-- 004: schema reconciliation from the Phase 0 audit (docs/PROJECT-AUDIT.md §3, findings D-1 … D-21)
-- and approved changes C-1 (owner imports), C-5 (control switches), C-7 (draft publication states).
-- Existing rows are backfilled before constraints are tightened. Migrations 001–003 are not edited.
BEGIN;

-- =====================================================================
-- Shared trigger functions
-- =====================================================================

CREATE FUNCTION set_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END $$;

-- Optimistic concurrency (D-17): writers update with `WHERE id = $1 AND version = $2`.
CREATE FUNCTION bump_version() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.version := OLD.version + 1;
  RETURN NEW;
END $$;

-- IDR and USD must never mix: a row's currency must equal its market's currency.
CREATE FUNCTION assert_market_currency() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  expected CHAR(3);
BEGIN
  IF NEW.currency IS NULL THEN
    RETURN NEW;
  END IF;
  SELECT currency INTO expected FROM markets WHERE id = NEW.market_id;
  IF expected IS DISTINCT FROM NEW.currency THEN
    RAISE EXCEPTION 'currency % does not match market currency %', NEW.currency, expected
      USING ERRCODE = 'check_violation', TABLE = TG_TABLE_NAME;
  END IF;
  RETURN NEW;
END $$;

-- =====================================================================
-- D-7: migration 003 duplicated the FK already declared in 001
-- =====================================================================

ALTER TABLE publications DROP CONSTRAINT fk_publications_account;

-- =====================================================================
-- D-10: versioned scoring models (must exist before score FKs)
-- =====================================================================

CREATE TABLE scoring_models (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  version VARCHAR(40) NOT NULL UNIQUE,
  description TEXT,
  weights JSONB NOT NULL,
  normalization JSONB NOT NULL DEFAULT '{}',
  is_active BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT chk_scoring_models_weights CHECK (
    weights ?& ARRAY['demand','commission','demonstration','price','competition','seller']
    AND (weights->>'demand')::numeric + (weights->>'commission')::numeric
      + (weights->>'demonstration')::numeric + (weights->>'price')::numeric
      + (weights->>'competition')::numeric + (weights->>'seller')::numeric = 100
  )
);

CREATE UNIQUE INDEX uq_scoring_models_single_active ON scoring_models (is_active) WHERE is_active;

INSERT INTO scoring_models (version, description, weights, is_active) VALUES
 ('v1', 'PRD §7 initial weights',
  '{"demand":25,"commission":20,"demonstration":20,"price":15,"competition":10,"seller":10}', TRUE);

-- =====================================================================
-- C-1: owner-supplied import batches (evidence for manual/export data)
-- =====================================================================

CREATE TABLE import_batches (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  market_id UUID NOT NULL REFERENCES markets(id),
  provider VARCHAR(80) NOT NULL DEFAULT 'manual',
  kind VARCHAR(40) NOT NULL
    CHECK (kind IN ('products','analytics','orders','commission_statements','costs')),
  source_name TEXT NOT NULL,
  sha256 CHAR(64) NOT NULL,
  storage_key TEXT,
  row_count INTEGER NOT NULL DEFAULT 0 CHECK (row_count >= 0),
  accepted_count INTEGER NOT NULL DEFAULT 0 CHECK (accepted_count >= 0),
  rejected_count INTEGER NOT NULL DEFAULT 0 CHECK (rejected_count >= 0),
  report JSONB NOT NULL DEFAULT '{}',
  created_by VARCHAR(255),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- Re-uploading the same file for the same market/kind is idempotent.
  UNIQUE (market_id, kind, sha256)
);

-- =====================================================================
-- Parent keys used by composite cross-market FKs (D-1)
-- =====================================================================

ALTER TABLE accounts  ADD CONSTRAINT uq_accounts_id_market  UNIQUE (id, market_id);
ALTER TABLE products  ADD CONSTRAINT uq_products_id_market  UNIQUE (id, market_id);
ALTER TABLE campaigns ADD CONSTRAINT uq_campaigns_id_market UNIQUE (id, market_id);
ALTER TABLE content_ideas ADD CONSTRAINT uq_content_ideas_id_market UNIQUE (id, market_id);

-- =====================================================================
-- markets, niches, accounts
-- =====================================================================

CREATE TRIGGER trg_markets_updated_at BEFORE UPDATE ON markets
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- D-20
ALTER TABLE niches
  ADD COLUMN rationale TEXT,
  ADD COLUMN policy_notes TEXT,
  ADD COLUMN proposed_by VARCHAR(80) NOT NULL DEFAULT 'seed',
  ADD COLUMN updated_at TIMESTAMPTZ NOT NULL DEFAULT now();
CREATE TRIGGER trg_niches_updated_at BEFORE UPDATE ON niches
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- D-9, D-17, D-21
ALTER TABLE accounts
  ADD COLUMN version INTEGER NOT NULL DEFAULT 1,
  ADD CONSTRAINT chk_accounts_authorization_status CHECK (authorization_status IN
    ('not_connected','pending','authorized','expired','revoked','error')),
  ADD CONSTRAINT uq_accounts_platform_external UNIQUE (platform, external_account_id);
-- D-8: provider_capabilities is canonical.
COMMENT ON COLUMN accounts.capability_snapshot IS
  'Deprecated derived cache. provider_capabilities is the source of truth; do not read for gating.';
CREATE TRIGGER trg_accounts_updated_at BEFORE UPDATE ON accounts
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_accounts_version BEFORE UPDATE ON accounts
  FOR EACH ROW EXECUTE FUNCTION bump_version();

-- =====================================================================
-- products and observations
-- =====================================================================

-- D-2: a NULL external id defeats dedupe. Owner imports must supply a stable key.
UPDATE products SET external_product_id = 'legacy:' || id WHERE external_product_id IS NULL;
ALTER TABLE products
  ALTER COLUMN external_product_id SET NOT NULL,
  ADD COLUMN version INTEGER NOT NULL DEFAULT 1,
  ADD CONSTRAINT chk_products_availability CHECK (availability IN
    ('unknown','available','limited','unavailable','discontinued')),
  ADD CONSTRAINT chk_products_eligibility CHECK (eligibility_status IN
    ('unknown','eligible','ineligible','restricted')),
  ADD CONSTRAINT chk_products_lifecycle CHECK (lifecycle_status IN
    ('discovered','candidate','shortlisted','selected','paused','rejected','archived')),
  ADD CONSTRAINT chk_products_commission_rate CHECK (commission_rate IS NULL OR commission_rate BETWEEN 0 AND 1),
  ADD CONSTRAINT chk_products_price CHECK (current_price IS NULL OR current_price >= 0);
CREATE TRIGGER trg_products_currency BEFORE INSERT OR UPDATE ON products
  FOR EACH ROW EXECUTE FUNCTION assert_market_currency();
CREATE TRIGGER trg_products_updated_at BEFORE UPDATE ON products
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_products_version BEFORE UPDATE ON products
  FOR EACH ROW EXECUTE FUNCTION bump_version();

-- D-1, D-18, C-1
ALTER TABLE product_observations
  ADD COLUMN market_id UUID,
  ADD COLUMN currency CHAR(3),
  ADD COLUMN import_batch_id UUID REFERENCES import_batches(id);
UPDATE product_observations o
   SET market_id = p.market_id, currency = p.currency
  FROM products p WHERE p.id = o.product_id;
ALTER TABLE product_observations
  ALTER COLUMN market_id SET NOT NULL,
  ALTER COLUMN currency SET NOT NULL,
  ADD CONSTRAINT fk_product_observations_product_market
    FOREIGN KEY (product_id, market_id) REFERENCES products(id, market_id) ON DELETE CASCADE,
  ADD CONSTRAINT chk_product_observations_availability CHECK (availability IS NULL OR availability IN
    ('unknown','available','limited','unavailable','discontinued')),
  ADD CONSTRAINT chk_product_observations_commission_rate
    CHECK (commission_rate IS NULL OR commission_rate BETWEEN 0 AND 1);
CREATE TRIGGER trg_product_observations_currency BEFORE INSERT OR UPDATE ON product_observations
  FOR EACH ROW EXECUTE FUNCTION assert_market_currency();

-- =====================================================================
-- affiliate links
-- =====================================================================

ALTER TABLE affiliate_links ADD COLUMN market_id UUID;
UPDATE affiliate_links l SET market_id = p.market_id FROM products p WHERE p.id = l.product_id;
ALTER TABLE affiliate_links
  ALTER COLUMN market_id SET NOT NULL,
  ADD CONSTRAINT fk_affiliate_links_product_market
    FOREIGN KEY (product_id, market_id) REFERENCES products(id, market_id),
  ADD CONSTRAINT fk_affiliate_links_account_market
    FOREIGN KEY (account_id, market_id) REFERENCES accounts(id, market_id),
  ADD CONSTRAINT uq_affiliate_links_id_market UNIQUE (id, market_id),
  ADD CONSTRAINT uq_affiliate_links_id_account UNIQUE (id, account_id),
  -- D-2: external_link_id may be NULL for owner-registered links; dedupe on the URL itself.
  ADD CONSTRAINT uq_affiliate_links_account_provider_url UNIQUE (account_id, provider, url),
  ADD CONSTRAINT chk_affiliate_links_status CHECK (status IN ('active','expired','revoked'));

-- =====================================================================
-- campaigns, scores, campaign product selection
-- =====================================================================

ALTER TABLE campaigns
  ADD COLUMN version INTEGER NOT NULL DEFAULT 1,
  ADD CONSTRAINT fk_campaigns_scoring_model
    FOREIGN KEY (scoring_model_version) REFERENCES scoring_models(version),
  ADD CONSTRAINT chk_campaigns_dates CHECK (end_date IS NULL OR start_date IS NULL OR end_date >= start_date),
  ADD CONSTRAINT chk_campaigns_target CHECK (target_videos_per_day BETWEEN 0 AND 10);
CREATE TRIGGER trg_campaigns_updated_at BEFORE UPDATE ON campaigns
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_campaigns_version BEFORE UPDATE ON campaigns
  FOR EACH ROW EXECUTE FUNCTION bump_version();

ALTER TABLE product_scores ADD COLUMN market_id UUID;
UPDATE product_scores s SET market_id = p.market_id FROM products p WHERE p.id = s.product_id;
ALTER TABLE product_scores
  ALTER COLUMN market_id SET NOT NULL,
  ADD CONSTRAINT fk_product_scores_product_market
    FOREIGN KEY (product_id, market_id) REFERENCES products(id, market_id),
  ADD CONSTRAINT fk_product_scores_campaign_market
    FOREIGN KEY (campaign_id, market_id) REFERENCES campaigns(id, market_id),
  ADD CONSTRAINT fk_product_scores_model
    FOREIGN KEY (model_version) REFERENCES scoring_models(version),
  ADD CONSTRAINT uq_product_scores_id_product UNIQUE (id, product_id),
  ADD CONSTRAINT chk_product_scores_range CHECK (
    total_score BETWEEN 0 AND 100
    AND (confidence IS NULL OR confidence BETWEEN 0 AND 100)
    AND (demand_score IS NULL OR demand_score BETWEEN 0 AND 100)
    AND (commission_score IS NULL OR commission_score BETWEEN 0 AND 100)
    AND (demonstration_score IS NULL OR demonstration_score BETWEEN 0 AND 100)
    AND (price_score IS NULL OR price_score BETWEEN 0 AND 100)
    AND (competition_score IS NULL OR competition_score BETWEEN 0 AND 100)
    AND (seller_score IS NULL OR seller_score BETWEEN 0 AND 100));
CREATE INDEX idx_product_scores_market_rank ON product_scores (market_id, model_version, total_score DESC);

-- D-11
CREATE TABLE campaign_products (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  campaign_id UUID NOT NULL,
  product_id UUID NOT NULL,
  market_id UUID NOT NULL,
  product_score_id UUID,
  rationale TEXT NOT NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'proposed'
    CHECK (status IN ('proposed','selected','excluded','retired')),
  selected_by VARCHAR(255),
  version INTEGER NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (campaign_id, product_id),
  FOREIGN KEY (campaign_id, market_id) REFERENCES campaigns(id, market_id),
  FOREIGN KEY (product_id, market_id) REFERENCES products(id, market_id),
  -- The cited score must belong to the same product.
  FOREIGN KEY (product_score_id, product_id) REFERENCES product_scores(id, product_id)
);
CREATE TRIGGER trg_campaign_products_updated_at BEFORE UPDATE ON campaign_products
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_campaign_products_version BEFORE UPDATE ON campaign_products
  FOR EACH ROW EXECUTE FUNCTION bump_version();

-- =====================================================================
-- content, assets, videos
-- =====================================================================

-- D-1, D-9, D-12, D-17
ALTER TABLE content_ideas
  ADD COLUMN affiliate_link_id UUID,
  ADD COLUMN target_duration_seconds INTEGER CHECK (target_duration_seconds IS NULL OR target_duration_seconds > 0),
  ADD COLUMN opening_visual TEXT,
  ADD COLUMN on_screen_text JSONB NOT NULL DEFAULT '[]',
  ADD COLUMN ai_disclosure JSONB NOT NULL DEFAULT '{}',
  ADD COLUMN approved_by VARCHAR(255),
  ADD COLUMN approved_at TIMESTAMPTZ,
  ADD COLUMN version INTEGER NOT NULL DEFAULT 1,
  ADD CONSTRAINT fk_content_ideas_product_market
    FOREIGN KEY (product_id, market_id) REFERENCES products(id, market_id),
  ADD CONSTRAINT fk_content_ideas_campaign_market
    FOREIGN KEY (campaign_id, market_id) REFERENCES campaigns(id, market_id),
  ADD CONSTRAINT fk_content_ideas_affiliate_link_market
    FOREIGN KEY (affiliate_link_id, market_id) REFERENCES affiliate_links(id, market_id),
  ADD CONSTRAINT chk_content_ideas_angle CHECK (angle IN
    ('problem','before_after','gift','hack','review','other')),
  ADD CONSTRAINT chk_content_ideas_status CHECK (status IN
    ('draft','approved','in_production','ready','rejected','archived')),
  ADD CONSTRAINT chk_content_ideas_compliance CHECK (compliance_status IN
    ('pending','pass','fail','review'));
CREATE TRIGGER trg_content_ideas_updated_at BEFORE UPDATE ON content_ideas
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_content_ideas_version BEFORE UPDATE ON content_ideas
  FOR EACH ROW EXECUTE FUNCTION bump_version();

ALTER TABLE content_assets
  ADD CONSTRAINT chk_content_assets_rights CHECK (rights_status IN
    ('unknown','owned','licensed','generated','public_domain','rejected'));

-- D-1, D-13
ALTER TABLE videos
  ADD COLUMN market_id UUID,
  ADD COLUMN sha256 CHAR(64),
  ADD COLUMN size_bytes BIGINT CHECK (size_bytes IS NULL OR size_bytes >= 0),
  ADD COLUMN provenance JSONB NOT NULL DEFAULT '{}';
UPDATE videos v SET market_id = c.market_id FROM content_ideas c WHERE c.id = v.content_idea_id;
ALTER TABLE videos
  ALTER COLUMN market_id SET NOT NULL,
  ADD CONSTRAINT fk_videos_content_market
    FOREIGN KEY (content_idea_id, market_id) REFERENCES content_ideas(id, market_id),
  ADD CONSTRAINT uq_videos_id_market UNIQUE (id, market_id),
  ADD CONSTRAINT chk_videos_render_status CHECK (render_status IN ('pending','rendering','rendered','failed')),
  ADD CONSTRAINT chk_videos_rendered_has_hash CHECK (render_status <> 'rendered' OR (sha256 IS NOT NULL AND storage_key IS NOT NULL));
CREATE TRIGGER trg_videos_updated_at BEFORE UPDATE ON videos
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- =====================================================================
-- compliance (D-13, D-14)
-- =====================================================================

ALTER TABLE compliance_checks
  ADD COLUMN video_id UUID REFERENCES videos(id),
  ADD COLUMN video_sha256 CHAR(64),
  ADD CONSTRAINT chk_compliance_checks_video_hash CHECK (video_id IS NULL OR video_sha256 IS NOT NULL);
CREATE INDEX idx_compliance_checks_target ON compliance_checks (content_idea_id, video_id, checked_at DESC);

CREATE TABLE compliance_check_policies (
  compliance_check_id UUID NOT NULL REFERENCES compliance_checks(id) ON DELETE CASCADE,
  compliance_policy_id UUID NOT NULL REFERENCES compliance_policies(id),
  PRIMARY KEY (compliance_check_id, compliance_policy_id)
);

-- =====================================================================
-- publications (D-1, D-6, C-7)
-- =====================================================================

ALTER TABLE publications
  ADD COLUMN market_id UUID,
  ADD COLUMN publish_mode VARCHAR(20) CHECK (publish_mode IN ('draft','direct')),
  ADD COLUMN status_reason TEXT,
  ADD COLUMN gate_result JSONB NOT NULL DEFAULT '{}',
  -- Posting APIs are not shown to attach shop products; the link is added by the creator in-app.
  ADD COLUMN product_link_status VARCHAR(30) NOT NULL DEFAULT 'unknown',
  ADD COLUMN creator_action_confirmed_at TIMESTAMPTZ,
  ADD COLUMN creator_action_confirmed_by VARCHAR(255),
  ADD COLUMN version INTEGER NOT NULL DEFAULT 1;
UPDATE publications pub SET market_id = a.market_id FROM accounts a WHERE a.id = pub.account_id;
ALTER TABLE publications
  ALTER COLUMN market_id SET NOT NULL,
  ADD CONSTRAINT fk_publications_video_market
    FOREIGN KEY (video_id, market_id) REFERENCES videos(id, market_id),
  ADD CONSTRAINT fk_publications_account_market
    FOREIGN KEY (account_id, market_id) REFERENCES accounts(id, market_id),
  -- An affiliate link earns for the account that generated it; never publish another account's link.
  ADD CONSTRAINT fk_publications_affiliate_link_account
    FOREIGN KEY (affiliate_link_id, account_id) REFERENCES affiliate_links(id, account_id),
  ADD CONSTRAINT uq_publications_id_market UNIQUE (id, market_id),
  ADD CONSTRAINT chk_publications_status CHECK (status IN
    ('queued','validating','ready','blocked','submitting','processing',
     'awaiting_creator_action','published','failed','reconciling','cancelled')),
  ADD CONSTRAINT chk_publications_product_link CHECK (product_link_status IN
    ('unknown','not_attached','attached_by_creator','verified')),
  ADD CONSTRAINT chk_publications_submitted_mode CHECK (
    status IN ('queued','validating','ready','blocked','cancelled') OR publish_mode IS NOT NULL);
CREATE TRIGGER trg_publications_updated_at BEFORE UPDATE ON publications
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_publications_version BEFORE UPDATE ON publications
  FOR EACH ROW EXECUTE FUNCTION bump_version();

-- =====================================================================
-- analytics (D-1, D-2, D-15)
-- =====================================================================

UPDATE analytics_snapshots SET metric_window = 'unspecified' WHERE metric_window IS NULL;
ALTER TABLE analytics_snapshots
  ADD COLUMN market_id UUID,
  ADD COLUMN attribution_window VARCHAR(80),
  ADD COLUMN provider_updated_at TIMESTAMPTZ,
  ADD COLUMN source_ref TEXT,
  ADD COLUMN import_batch_id UUID REFERENCES import_batches(id);
UPDATE analytics_snapshots s SET market_id = p.market_id FROM publications p WHERE p.id = s.publication_id;
ALTER TABLE analytics_snapshots
  ALTER COLUMN market_id SET NOT NULL,
  ALTER COLUMN metric_window SET NOT NULL,
  ADD CONSTRAINT fk_analytics_snapshots_publication_market
    FOREIGN KEY (publication_id, market_id) REFERENCES publications(id, market_id),
  ADD CONSTRAINT chk_analytics_snapshots_nonnegative CHECK (
    coalesce(views,0) >= 0 AND coalesce(likes,0) >= 0 AND coalesce(comments,0) >= 0
    AND coalesce(shares,0) >= 0 AND coalesce(product_clicks,0) >= 0 AND coalesce(attributed_orders,0) >= 0
    AND coalesce(attributed_revenue,0) >= 0 AND coalesce(estimated_commission,0) >= 0
    AND coalesce(settled_commission,0) >= 0);
CREATE TRIGGER trg_analytics_snapshots_currency BEFORE INSERT OR UPDATE ON analytics_snapshots
  FOR EACH ROW EXECUTE FUNCTION assert_market_currency();

-- D-4: orders are attributed to links/products, not necessarily to a publication. Rows are
-- append-only observations; a status change is a new row with a later observed_at.
CREATE TABLE affiliate_orders (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  market_id UUID NOT NULL,
  account_id UUID NOT NULL,
  provider VARCHAR(80) NOT NULL,
  external_order_id VARCHAR(255) NOT NULL,
  product_id UUID,
  affiliate_link_id UUID,
  publication_id UUID,
  import_batch_id UUID REFERENCES import_batches(id),
  order_status VARCHAR(20) NOT NULL DEFAULT 'unknown'
    CHECK (order_status IN ('pending','completed','cancelled','refunded','unknown')),
  quantity INTEGER CHECK (quantity IS NULL OR quantity >= 0),
  currency CHAR(3) NOT NULL,
  gmv NUMERIC(16,2) CHECK (gmv IS NULL OR gmv >= 0),
  estimated_commission NUMERIC(16,2) CHECK (estimated_commission IS NULL OR estimated_commission >= 0),
  settled_commission NUMERIC(16,2) CHECK (settled_commission IS NULL OR settled_commission >= 0),
  attribution_window VARCHAR(80),
  ordered_at TIMESTAMPTZ,
  settled_at TIMESTAMPTZ,
  provider_updated_at TIMESTAMPTZ,
  raw_evidence JSONB NOT NULL DEFAULT '{}',
  observed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (account_id, provider, external_order_id, observed_at),
  FOREIGN KEY (account_id, market_id) REFERENCES accounts(id, market_id),
  FOREIGN KEY (product_id, market_id) REFERENCES products(id, market_id),
  FOREIGN KEY (affiliate_link_id, account_id) REFERENCES affiliate_links(id, account_id),
  FOREIGN KEY (publication_id, market_id) REFERENCES publications(id, market_id)
);
CREATE INDEX idx_affiliate_orders_market_time ON affiliate_orders (market_id, ordered_at DESC);
CREATE TRIGGER trg_affiliate_orders_currency BEFORE INSERT OR UPDATE ON affiliate_orders
  FOR EACH ROW EXECUTE FUNCTION assert_market_currency();

CREATE TABLE commission_statements (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  market_id UUID NOT NULL,
  account_id UUID NOT NULL,
  provider VARCHAR(80) NOT NULL,
  external_statement_id VARCHAR(255),
  import_batch_id UUID REFERENCES import_batches(id),
  period_start DATE NOT NULL,
  period_end DATE NOT NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'unknown'
    CHECK (status IN ('estimated','pending','settled','paid','unknown')),
  currency CHAR(3) NOT NULL,
  gross_commission NUMERIC(16,2),
  adjustments NUMERIC(16,2),
  net_commission NUMERIC(16,2),
  raw_evidence JSONB NOT NULL DEFAULT '{}',
  observed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (period_end >= period_start),
  UNIQUE (account_id, provider, period_start, period_end, observed_at),
  FOREIGN KEY (account_id, market_id) REFERENCES accounts(id, market_id)
);
CREATE TRIGGER trg_commission_statements_currency BEFORE INSERT OR UPDATE ON commission_statements
  FOR EACH ROW EXECUTE FUNCTION assert_market_currency();

-- D-5: costs may be billed in a currency other than the market's (e.g. a USD-billed provider
-- serving ID). Net contribution uses amount_market_currency only when an FX rate is recorded.
CREATE TABLE operating_costs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  market_id UUID NOT NULL REFERENCES markets(id),
  category VARCHAR(40) NOT NULL CHECK (category IN
    ('content_generation','media_generation','rendering','storage','samples','software','other')),
  description TEXT NOT NULL,
  amount NUMERIC(14,2) NOT NULL CHECK (amount >= 0),
  currency CHAR(3) NOT NULL,
  amount_market_currency NUMERIC(14,2) CHECK (amount_market_currency IS NULL OR amount_market_currency >= 0),
  fx_rate NUMERIC(18,8) CHECK (fx_rate IS NULL OR fx_rate > 0),
  fx_source TEXT,
  period_start DATE NOT NULL,
  period_end DATE NOT NULL,
  source VARCHAR(30) NOT NULL DEFAULT 'manual' CHECK (source IN ('manual','provider_invoice','metered')),
  reference TEXT,
  import_batch_id UUID REFERENCES import_batches(id),
  created_by VARCHAR(255),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (period_end >= period_start),
  CHECK ((amount_market_currency IS NULL) = (fx_rate IS NULL))
);
CREATE INDEX idx_operating_costs_market_period ON operating_costs (market_id, period_start);

-- =====================================================================
-- capabilities (D-2, D-9)
-- =====================================================================

ALTER TABLE provider_capabilities
  DROP CONSTRAINT provider_capabilities_provider_market_id_account_id_capabil_key,
  ADD CONSTRAINT uq_provider_capabilities_scope
    UNIQUE NULLS NOT DISTINCT (provider, market_id, account_id, capability),
  ADD CONSTRAINT chk_provider_capabilities_status CHECK (status IN
    ('available','requires_authorization','requires_approval','not_supported','unknown')),
  ADD CONSTRAINT chk_provider_capabilities_account_has_market
    CHECK (account_id IS NULL OR market_id IS NOT NULL),
  ADD CONSTRAINT fk_provider_capabilities_account_market
    FOREIGN KEY (account_id, market_id) REFERENCES accounts(id, market_id);

-- =====================================================================
-- operations: agent runs, audit (D-9)
-- =====================================================================

ALTER TABLE agent_runs
  ADD CONSTRAINT chk_agent_runs_status CHECK (status IN ('queued','running','succeeded','failed','cancelled')),
  ADD CONSTRAINT chk_agent_runs_trigger CHECK (trigger_type IN ('scheduled','manual','api','retry'));
ALTER TABLE agent_actions
  ADD CONSTRAINT chk_agent_actions_status CHECK (status IN ('started','succeeded','failed','skipped'));
ALTER TABLE audit_logs
  ADD CONSTRAINT chk_audit_logs_actor CHECK (actor_type IN
    ('owner','reviewer','automation','operator_agent','system','provider'));

-- =====================================================================
-- D-16: API clients, exceptions, reports; C-5: control switches
-- =====================================================================

-- API keys are stored as hashes only. operator_agent is reserved for a future Muse connector (C-4).
CREATE TABLE api_clients (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name VARCHAR(120) NOT NULL UNIQUE,
  role VARCHAR(30) NOT NULL CHECK (role IN ('owner','reviewer','automation','operator_agent')),
  key_prefix VARCHAR(16) NOT NULL UNIQUE,
  key_hash TEXT NOT NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'active' CHECK (status IN ('active','revoked')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_used_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  CHECK ((status = 'revoked') = (revoked_at IS NOT NULL))
);

CREATE TABLE exceptions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  market_id UUID REFERENCES markets(id),
  account_id UUID,
  severity VARCHAR(20) NOT NULL CHECK (severity IN ('info','warning','critical')),
  category VARCHAR(60) NOT NULL,
  title TEXT NOT NULL,
  details JSONB NOT NULL DEFAULT '{}',
  resource_type VARCHAR(80),
  resource_id UUID,
  status VARCHAR(20) NOT NULL DEFAULT 'open' CHECK (status IN ('open','acknowledged','resolved')),
  trace_id UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  notified_at TIMESTAMPTZ,
  acknowledged_at TIMESTAMPTZ,
  resolved_at TIMESTAMPTZ,
  resolved_by VARCHAR(255),
  CHECK (account_id IS NULL OR market_id IS NOT NULL),
  FOREIGN KEY (account_id, market_id) REFERENCES accounts(id, market_id)
);
CREATE INDEX idx_exceptions_open ON exceptions (status, severity, created_at DESC);

CREATE TABLE reports (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  market_id UUID REFERENCES markets(id),
  report_type VARCHAR(40) NOT NULL CHECK (report_type IN
    ('daily_discovery','daily_operations','weekly_campaign','weekly_optimization','custom')),
  period_start DATE,
  period_end DATE,
  status VARCHAR(20) NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','generating','ready','failed')),
  summary TEXT,
  content JSONB NOT NULL DEFAULT '{}',
  agent_run_id UUID REFERENCES agent_runs(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at TIMESTAMPTZ
);
CREATE INDEX idx_reports_recent ON reports (report_type, market_id, created_at DESC);

-- Effective publish mode = most restrictive of PUBLISH_MODE, these switches,
-- accounts.publishing_mode and verified provider capability (C-5).
CREATE TABLE control_switches (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  scope VARCHAR(20) NOT NULL CHECK (scope IN ('global','market','account')),
  market_id UUID REFERENCES markets(id),
  account_id UUID,
  jobs_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  publishing_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  reason TEXT,
  updated_by VARCHAR(255),
  version INTEGER NOT NULL DEFAULT 1,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (
    (scope = 'global'  AND market_id IS NULL     AND account_id IS NULL) OR
    (scope = 'market'  AND market_id IS NOT NULL AND account_id IS NULL) OR
    (scope = 'account' AND market_id IS NOT NULL AND account_id IS NOT NULL)),
  UNIQUE NULLS NOT DISTINCT (scope, market_id, account_id),
  FOREIGN KEY (account_id, market_id) REFERENCES accounts(id, market_id)
);
CREATE TRIGGER trg_control_switches_updated_at BEFORE UPDATE ON control_switches
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_control_switches_version BEFORE UPDATE ON control_switches
  FOR EACH ROW EXECUTE FUNCTION bump_version();

INSERT INTO control_switches (scope, jobs_enabled, publishing_enabled, reason, updated_by)
VALUES ('global', TRUE, FALSE, 'Safe default: publishing disabled', 'migration:004');
INSERT INTO control_switches (scope, market_id, jobs_enabled, publishing_enabled, reason, updated_by)
SELECT 'market', id, TRUE, FALSE, 'Safe default: publishing disabled', 'migration:004' FROM markets;

COMMIT;
