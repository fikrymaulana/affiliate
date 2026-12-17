-- 013: AI provider keys for the Creative Studio writer, managed from the dashboard. The key itself
-- is encrypted in the secret store (SECRETS_ENCRYPTION_KEY); this table holds only a reference and
-- the last four characters. At most one entry is active.
BEGIN;

CREATE TABLE ai_credentials (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  provider VARCHAR(20) NOT NULL CHECK (provider IN ('anthropic','openai','google')),
  label VARCHAR(80) NOT NULL CHECK (length(trim(label)) > 0),
  model VARCHAR(120) NOT NULL,
  secret_ref TEXT NOT NULL,
  key_hint VARCHAR(8) NOT NULL,
  -- USD per million tokens, used to meter spend against AI_MONTHLY_BUDGET_USD.
  input_price_per_mtok NUMERIC(10,4) CHECK (input_price_per_mtok >= 0),
  output_price_per_mtok NUMERIC(10,4) CHECK (output_price_per_mtok >= 0),
  is_active BOOLEAN NOT NULL DEFAULT false,
  last_tested_at TIMESTAMPTZ,
  last_test_ok BOOLEAN,
  last_test_message TEXT,
  created_by VARCHAR(255) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  removed_at TIMESTAMPTZ,
  CHECK (NOT (is_active AND removed_at IS NOT NULL))
);

CREATE UNIQUE INDEX uq_ai_credentials_active ON ai_credentials (is_active) WHERE is_active;

COMMIT;
