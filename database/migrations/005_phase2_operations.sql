-- 005: columns needed by the Phase 2 domain layer.
BEGIN;

-- Outbox relay retries: failed enqueues back off instead of blocking the queue head.
ALTER TABLE outbox_events
  ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  ADD COLUMN available_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  ADD COLUMN last_error TEXT;
DROP INDEX idx_outbox_unpublished;
CREATE INDEX idx_outbox_unpublished ON outbox_events (available_at, created_at)
  WHERE published_at IS NULL;

-- Agent runs record who started them and the queue job that executes them.
ALTER TABLE agent_runs
  ADD COLUMN created_by VARCHAR(255),
  ADD COLUMN job_id VARCHAR(255);
ALTER TABLE agent_runs ALTER COLUMN agent_name SET DEFAULT 'system';

-- Idempotency records are scoped per API client; in-flight requests have no response yet.
CREATE INDEX idx_idempotency_expiry ON idempotency_records (expires_at);

ALTER TABLE exceptions ADD COLUMN resolution_note TEXT;

-- Keyset pagination indexes for the main list endpoints (created_at DESC, id DESC).
CREATE INDEX idx_accounts_market_created ON accounts (market_id, created_at DESC, id DESC);
CREATE INDEX idx_products_market_seen ON products (market_id, last_seen_at DESC, id DESC);
CREATE INDEX idx_campaigns_market_created ON campaigns (market_id, created_at DESC, id DESC);
CREATE INDEX idx_content_market_created ON content_ideas (market_id, created_at DESC, id DESC);
CREATE INDEX idx_publications_market_created ON publications (market_id, created_at DESC, id DESC);
CREATE INDEX idx_audit_logs_created ON audit_logs (created_at DESC, id DESC);

UPDATE niches
   SET rationale = 'Initial candidate niche listed in PRD §6.'
 WHERE proposed_by = 'seed' AND rationale IS NULL;

COMMIT;
