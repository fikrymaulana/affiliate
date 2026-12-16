BEGIN;

CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE markets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code VARCHAR(10) NOT NULL UNIQUE,
  name VARCHAR(100) NOT NULL,
  currency CHAR(3) NOT NULL,
  locale VARCHAR(20) NOT NULL,
  timezone VARCHAR(64) NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO markets (code,name,currency,locale,timezone) VALUES
 ('ID','Indonesia','IDR','id-ID','Asia/Jakarta'),
 ('US','United States','USD','en-US','America/New_York')
ON CONFLICT (code) DO NOTHING;

CREATE TABLE niches (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name VARCHAR(120) NOT NULL UNIQUE,
  description TEXT,
  policy_risk VARCHAR(20) NOT NULL DEFAULT 'normal'
    CHECK (policy_risk IN ('normal','elevated','restricted')),
  status VARCHAR(20) NOT NULL DEFAULT 'active'
    CHECK (status IN ('active','paused','archived')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO niches(name) VALUES
 ('Home and Kitchen'),('Gadgets and Technology'),
 ('Beauty and Personal Care'),('Parenting and Kids'),
 ('Fitness and Wellness'),('Travel and Lifestyle')
ON CONFLICT DO NOTHING;

CREATE TABLE accounts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  market_id UUID NOT NULL REFERENCES markets(id),
  platform VARCHAR(40) NOT NULL DEFAULT 'tiktok',
  external_account_id VARCHAR(255),
  display_name VARCHAR(255),
  account_type VARCHAR(40),
  authorization_status VARCHAR(30) NOT NULL DEFAULT 'not_connected',
  publishing_mode VARCHAR(20) NOT NULL DEFAULT 'disabled'
    CHECK (publishing_mode IN ('disabled','draft','direct')),
  timezone VARCHAR(64) NOT NULL,
  token_secret_ref TEXT,
  capability_snapshot JSONB NOT NULL DEFAULT '{}',
  last_verified_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE products (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  market_id UUID NOT NULL REFERENCES markets(id),
  niche_id UUID REFERENCES niches(id),
  provider VARCHAR(80) NOT NULL,
  external_product_id VARCHAR(255),
  title TEXT NOT NULL,
  description TEXT,
  seller_name TEXT,
  product_url TEXT,
  image_url TEXT,
  currency CHAR(3) NOT NULL,
  current_price NUMERIC(14,2),
  commission_rate NUMERIC(9,6),
  commission_fixed NUMERIC(14,2),
  availability VARCHAR(30) NOT NULL DEFAULT 'unknown',
  eligibility_status VARCHAR(30) NOT NULL DEFAULT 'unknown',
  lifecycle_status VARCHAR(30) NOT NULL DEFAULT 'discovered',
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_verified_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (market_id, provider, external_product_id)
);

CREATE INDEX idx_products_market_status ON products(market_id,lifecycle_status);
CREATE INDEX idx_products_niche ON products(niche_id);

CREATE TABLE product_observations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id UUID NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  observed_price NUMERIC(14,2),
  commission_rate NUMERIC(9,6),
  commission_fixed NUMERIC(14,2),
  rating NUMERIC(3,2),
  review_count BIGINT,
  sales_indicator TEXT,
  availability VARCHAR(30),
  source_url TEXT NOT NULL,
  evidence_type VARCHAR(60) NOT NULL,
  raw_evidence JSONB NOT NULL DEFAULT '{}',
  observed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_product_observations_latest
 ON product_observations(product_id,observed_at DESC);

CREATE TABLE affiliate_links (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id UUID NOT NULL REFERENCES products(id),
  account_id UUID NOT NULL REFERENCES accounts(id),
  provider VARCHAR(80) NOT NULL,
  external_link_id VARCHAR(255),
  url TEXT NOT NULL,
  tracking_code VARCHAR(255),
  status VARCHAR(30) NOT NULL DEFAULT 'active',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ,
  UNIQUE(account_id,provider,external_link_id)
);

CREATE TABLE campaigns (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  market_id UUID NOT NULL REFERENCES markets(id),
  name VARCHAR(200) NOT NULL,
  objective TEXT,
  start_date DATE,
  end_date DATE,
  status VARCHAR(30) NOT NULL DEFAULT 'draft'
   CHECK (status IN ('draft','active','paused','completed','cancelled')),
  target_videos_per_day NUMERIC(4,2) NOT NULL DEFAULT 1,
  scoring_model_version VARCHAR(40),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE product_scores (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id UUID NOT NULL REFERENCES products(id),
  campaign_id UUID REFERENCES campaigns(id),
  model_version VARCHAR(40) NOT NULL,
  demand_score NUMERIC(5,2),
  commission_score NUMERIC(5,2),
  demonstration_score NUMERIC(5,2),
  price_score NUMERIC(5,2),
  competition_score NUMERIC(5,2),
  seller_score NUMERIC(5,2),
  total_score NUMERIC(5,2) NOT NULL,
  confidence NUMERIC(5,2),
  rationale TEXT NOT NULL,
  evidence_refs JSONB NOT NULL DEFAULT '[]',
  scored_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_product_scores_rank ON product_scores(campaign_id,total_score DESC);

CREATE TABLE content_ideas (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id UUID NOT NULL REFERENCES products(id),
  campaign_id UUID REFERENCES campaigns(id),
  market_id UUID NOT NULL REFERENCES markets(id),
  angle VARCHAR(50) NOT NULL,
  language VARCHAR(20) NOT NULL,
  hook TEXT NOT NULL,
  script TEXT NOT NULL,
  storyboard JSONB NOT NULL DEFAULT '[]',
  voiceover_text TEXT,
  caption TEXT,
  hashtags TEXT[] NOT NULL DEFAULT '{}',
  cta TEXT,
  disclosure_text TEXT,
  claim_evidence JSONB NOT NULL DEFAULT '[]',
  generation_provider VARCHAR(80),
  model_version VARCHAR(120),
  prompt_version VARCHAR(40),
  compliance_status VARCHAR(30) NOT NULL DEFAULT 'pending',
  status VARCHAR(30) NOT NULL DEFAULT 'draft',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_content_campaign_status ON content_ideas(campaign_id,status);

CREATE TABLE content_assets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  content_idea_id UUID NOT NULL REFERENCES content_ideas(id) ON DELETE CASCADE,
  asset_type VARCHAR(40) NOT NULL,
  storage_provider VARCHAR(40) NOT NULL,
  storage_key TEXT NOT NULL,
  mime_type VARCHAR(120),
  size_bytes BIGINT,
  sha256 CHAR(64),
  source_url TEXT,
  rights_status VARCHAR(30) NOT NULL DEFAULT 'unknown',
  provenance JSONB NOT NULL DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE videos (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  content_idea_id UUID NOT NULL REFERENCES content_ideas(id),
  storage_key TEXT,
  mime_type VARCHAR(120),
  duration_seconds INTEGER,
  width INTEGER,
  height INTEGER,
  render_status VARCHAR(30) NOT NULL DEFAULT 'pending',
  validation_report JSONB NOT NULL DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE publications (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  video_id UUID NOT NULL REFERENCES videos(id),
  account_id UUID NOT NULL REFERENCES accounts(id),
  affiliate_link_id UUID REFERENCES affiliate_links(id),
  provider VARCHAR(80) NOT NULL,
  provider_publish_id VARCHAR(255),
  provider_post_id VARCHAR(255),
  caption TEXT,
  scheduled_at TIMESTAMPTZ,
  published_at TIMESTAMPTZ,
  status VARCHAR(30) NOT NULL DEFAULT 'queued',
  idempotency_key VARCHAR(255) NOT NULL UNIQUE,
  provider_response JSONB NOT NULL DEFAULT '{}',
  last_reconciled_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_publications_schedule ON publications(status,scheduled_at);
CREATE UNIQUE INDEX uq_publications_provider_post
 ON publications(provider,account_id,provider_post_id)
 WHERE provider_post_id IS NOT NULL;

COMMIT;
