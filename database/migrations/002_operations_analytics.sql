BEGIN;

CREATE TABLE analytics_snapshots (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  publication_id UUID NOT NULL REFERENCES publications(id),
  provider VARCHAR(80) NOT NULL,
  metric_window VARCHAR(80),
  views BIGINT,
  likes BIGINT,
  comments BIGINT,
  shares BIGINT,
  watch_time_seconds NUMERIC(16,4),
  completion_rate NUMERIC(9,6),
  product_clicks BIGINT,
  attributed_orders BIGINT,
  attributed_revenue NUMERIC(16,2),
  estimated_commission NUMERIC(16,2),
  settled_commission NUMERIC(16,2),
  currency CHAR(3),
  raw_metric_names JSONB NOT NULL DEFAULT '{}',
  raw_evidence JSONB NOT NULL DEFAULT '{}',
  observed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(publication_id,provider,metric_window,observed_at)
);

CREATE INDEX idx_analytics_publication_time
 ON analytics_snapshots(publication_id,observed_at DESC);

CREATE TABLE agent_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  agent_name VARCHAR(100) NOT NULL,
  workflow_name VARCHAR(120) NOT NULL,
  market_id UUID REFERENCES markets(id),
  status VARCHAR(30) NOT NULL DEFAULT 'queued',
  trigger_type VARCHAR(30) NOT NULL DEFAULT 'scheduled',
  trace_id UUID NOT NULL DEFAULT gen_random_uuid(),
  input JSONB NOT NULL DEFAULT '{}',
  output JSONB NOT NULL DEFAULT '{}',
  error JSONB,
  started_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_agent_runs_recent ON agent_runs(created_at DESC);
CREATE INDEX idx_agent_runs_status ON agent_runs(status,created_at);

CREATE TABLE agent_actions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  agent_run_id UUID NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
  action_name VARCHAR(120) NOT NULL,
  resource_type VARCHAR(80),
  resource_id UUID,
  status VARCHAR(30) NOT NULL DEFAULT 'started',
  input JSONB NOT NULL DEFAULT '{}',
  output JSONB NOT NULL DEFAULT '{}',
  error JSONB,
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at TIMESTAMPTZ
);

CREATE TABLE compliance_policies (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  market_id UUID REFERENCES markets(id),
  policy_key VARCHAR(120) NOT NULL,
  version VARCHAR(40) NOT NULL,
  rules JSONB NOT NULL,
  source_url TEXT,
  effective_from DATE,
  reviewed_at TIMESTAMPTZ,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(market_id,policy_key,version)
);

CREATE TABLE compliance_checks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  content_idea_id UUID NOT NULL REFERENCES content_ideas(id),
  policy_version VARCHAR(40) NOT NULL,
  result VARCHAR(20) NOT NULL CHECK (result IN ('pass','fail','review')),
  findings JSONB NOT NULL DEFAULT '[]',
  checked_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE audit_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_type VARCHAR(30) NOT NULL,
  actor_id VARCHAR(255),
  action VARCHAR(120) NOT NULL,
  resource_type VARCHAR(80) NOT NULL,
  resource_id UUID,
  market_id UUID REFERENCES markets(id),
  trace_id UUID,
  details JSONB NOT NULL DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_audit_resource ON audit_logs(resource_type,resource_id,created_at DESC);

CREATE TABLE idempotency_records (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  scope VARCHAR(100) NOT NULL,
  idempotency_key VARCHAR(255) NOT NULL,
  request_hash CHAR(64) NOT NULL,
  response_status INTEGER,
  response_body JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ,
  UNIQUE(scope,idempotency_key)
);

CREATE TABLE outbox_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  aggregate_type VARCHAR(80) NOT NULL,
  aggregate_id UUID NOT NULL,
  event_type VARCHAR(120) NOT NULL,
  payload JSONB NOT NULL,
  published_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_outbox_unpublished ON outbox_events(created_at)
 WHERE published_at IS NULL;

CREATE TABLE provider_capabilities (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  provider VARCHAR(80) NOT NULL,
  market_id UUID REFERENCES markets(id),
  account_id UUID REFERENCES accounts(id),
  capability VARCHAR(120) NOT NULL,
  status VARCHAR(40) NOT NULL,
  evidence_url TEXT,
  notes TEXT,
  checked_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(provider,market_id,account_id,capability)
);

COMMIT;
