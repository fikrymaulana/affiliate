-- 011: dashboard users. People log in to the web dashboard with a username and password; a
-- successful login issues a short-lived session key in api_clients, so the API keeps one
-- authentication mechanism and the audit log names the user through the session's client name.
BEGIN;

CREATE TABLE dashboard_users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Stored lowercase; the store normalizes before every lookup.
  username VARCHAR(64) NOT NULL UNIQUE CHECK (username ~ '^[a-z0-9][a-z0-9._-]{2,63}$'),
  -- scrypt$<N>$<r>$<p>$<salt b64>$<hash b64>
  password_hash TEXT NOT NULL CHECK (password_hash LIKE 'scrypt$%'),
  -- Only people log in here: automation and agent roles keep API keys.
  role VARCHAR(30) NOT NULL CHECK (role IN ('owner','reviewer')),
  status VARCHAR(20) NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  password_changed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_login_at TIMESTAMPTZ,
  disabled_at TIMESTAMPTZ,
  CHECK ((status = 'disabled') = (disabled_at IS NOT NULL))
);

ALTER TABLE api_clients
  -- Session keys expire; long-lived keys (n8n, Prometheus, the owner's CLI key) have no expiry.
  ADD COLUMN expires_at TIMESTAMPTZ,
  ADD COLUMN user_id UUID REFERENCES dashboard_users(id),
  ADD CONSTRAINT chk_api_clients_session CHECK ((user_id IS NULL) = (expires_at IS NULL));

CREATE INDEX idx_api_clients_user_active ON api_clients (user_id) WHERE status = 'active';

COMMIT;
