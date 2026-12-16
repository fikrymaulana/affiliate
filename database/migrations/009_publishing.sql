-- 009: publishing execution. Creator consent for direct posts, submission bookkeeping, and the
-- lookups the scheduler and reconciler need.
BEGIN;

ALTER TABLE publications
  -- Direct posting requires the creator's confirmation of privacy/interaction settings; it is
  -- recorded here by the consent flow (not implemented yet, so direct mode stays blocked).
  ADD COLUMN creator_consent JSONB,
  ADD COLUMN submitted_at TIMESTAMPTZ,
  ADD COLUMN submit_attempts INTEGER NOT NULL DEFAULT 0 CHECK (submit_attempts >= 0);

CREATE INDEX idx_publications_due ON publications (scheduled_at) WHERE status = 'queued';
CREATE INDEX idx_publications_in_flight ON publications (last_reconciled_at NULLS FIRST)
  WHERE status IN ('submitting', 'processing', 'reconciling');
CREATE INDEX idx_publications_account_submitted ON publications (account_id, submitted_at);

-- Finds active runs for a publication, so the scheduler never starts a duplicate.
CREATE INDEX idx_agent_runs_publication ON agent_runs ((input->>'publicationId'))
  WHERE status IN ('queued', 'running');

COMMIT;
