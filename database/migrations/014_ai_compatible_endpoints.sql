-- 014: OpenAI-compatible endpoints (OpenRouter, Groq, a self-hosted Ollama, …) as an AI key
-- provider. They carry their own base URL and say how to ask for JSON.
BEGIN;

ALTER TABLE ai_credentials DROP CONSTRAINT IF EXISTS ai_credentials_provider_check;
ALTER TABLE ai_credentials
  ADD CONSTRAINT ai_credentials_provider_check
    CHECK (provider IN ('anthropic','openai','google','openai_compatible')),
  ADD COLUMN base_url TEXT,
  ADD COLUMN structured_output VARCHAR(20) CHECK (structured_output IN ('json_schema','json_object')),
  ADD CONSTRAINT chk_ai_credentials_endpoint
    CHECK ((provider = 'openai_compatible') = (base_url IS NOT NULL AND structured_output IS NOT NULL));

COMMIT;
