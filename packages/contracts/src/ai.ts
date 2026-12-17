import { z } from 'zod';
import { DateTime, Uuid } from './primitives.js';

// AI provider keys for the Creative Studio writer. Keys are write-only: the API stores them
// encrypted and only ever returns the last four characters.

export const AiProvider = z.enum(['anthropic', 'openai', 'google', 'openai_compatible']);

/**
 * How an OpenAI-compatible endpoint is asked for JSON: a strict JSON schema, or plain JSON mode with
 * the schema described in the prompt, for services without schema support.
 */
export const AiStructuredOutput = z.enum(['json_schema', 'json_object']);
export type AiProvider = z.infer<typeof AiProvider>;

/**
 * Providers the writer can call, with model suggestions taken from each provider's model page
 * (checked 2026-12-17) and list prices where known. Any model ID may be entered; these are hints.
 */
export const AI_PROVIDERS: Record<
  AiProvider,
  {
    label: string;
    keyHint: string;
    docsUrl: string;
    models: { id: string; inputPerMTok?: number; outputPerMTok?: number }[];
  }
> = {
  anthropic: {
    label: 'Anthropic (Claude)',
    keyHint: 'Starts with sk-ant-. Create one at platform.claude.com.',
    docsUrl: 'https://platform.claude.com/docs/en/about-claude/models/overview',
    models: [
      { id: 'claude-opus-5-5', inputPerMTok: 4, outputPerMTok: 20 },
      { id: 'claude-sonnet-5-5', inputPerMTok: 2, outputPerMTok: 10 },
      { id: 'claude-haiku-5-5', inputPerMTok: 0.1, outputPerMTok: 0.5 },
    ],
  },
  openai: {
    label: 'OpenAI',
    keyHint: 'Create one at platform.openai.com, under API keys.',
    docsUrl: 'https://developers.openai.com/api/docs/models',
    models: [
      { id: 'gpt-6.3-astra' },
      { id: 'gpt-6.2-sol' },
      { id: 'gpt-6.1-terra' },
      { id: 'gpt-6-luna' },
    ],
  },
  google: {
    label: 'Google Gemini',
    keyHint: 'Create one in Google AI Studio (aistudio.google.com), under API keys.',
    docsUrl: 'https://aistudio.google.com/docs/models.md',
    models: [
      { id: 'gemini-4-carbon' },
      { id: 'gemini-4-neon' },
      { id: 'gemini-4-hydrogen' },
      { id: 'gemini-3.8-flash' },
    ],
  },
  openai_compatible: {
    label: 'OpenAI-compatible endpoint',
    keyHint:
      'Any service with an OpenAI-style /chat/completions endpoint (OpenRouter, Groq, DeepSeek, a self-hosted Ollama or vLLM). If it needs no key, enter any text, e.g. none.',
    docsUrl: 'https://developers.openai.com/api/reference/resources/chat',
    models: [],
  },
};

/** List price of a model in USD per million tokens, when the app knows it. */
export function knownPrice(provider: AiProvider, model: string) {
  const m = AI_PROVIDERS[provider].models.find((x) => x.id === model);
  return m?.inputPerMTok !== undefined && m.outputPerMTok !== undefined
    ? { input: m.inputPerMTok, output: m.outputPerMTok }
    : null;
}

const Price = z.number().min(0).max(1000);
const ModelId = z
  .string()
  .trim()
  .regex(
    /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/,
    'Use the model ID exactly as the provider lists it.',
  );

export const AiCredential = z.object({
  id: Uuid,
  provider: AiProvider,
  label: z.string(),
  model: z.string(),
  /** Last four characters of the key, for recognising it. */
  keyHint: z.string(),
  /** OpenAI-compatible endpoints only: the API base URL, e.g. https://openrouter.ai/api/v1. */
  baseUrl: z.string().nullable(),
  structuredOutput: AiStructuredOutput.nullable(),
  inputPricePerMTok: z.number().nullable(),
  outputPricePerMTok: z.number().nullable(),
  active: z.boolean(),
  lastTestedAt: DateTime.nullable(),
  lastTestOk: z.boolean().nullable(),
  lastTestMessage: z.string().nullable(),
  createdBy: z.string(),
  createdAt: DateTime,
  updatedAt: DateTime,
});
export type AiCredential = z.infer<typeof AiCredential>;

export const AiCredentialList = z.object({
  items: z.array(AiCredential),
  /** What the writer uses when no entry is active (the server's ANTHROPIC_API_KEY), if set. */
  fallback: z.object({ provider: AiProvider, model: z.string() }).nullable(),
  /** Whether keys can be stored here (the server has SECRETS_ENCRYPTION_KEY). */
  storageReady: z.boolean(),
});

export const AiCredentialInput = z.object({
  provider: AiProvider,
  label: z.string().trim().min(1).max(80),
  model: ModelId,
  /** The key, or `copyKeyFrom` to reuse the key of another entry of the same provider. */
  apiKey: z.string().trim().min(1).max(500).optional(),
  copyKeyFrom: Uuid.optional(),
  /** Required for openai_compatible, refused for the others. */
  baseUrl: z.string().trim().max(300).optional(),
  structuredOutput: AiStructuredOutput.optional(),
  /** USD per million tokens. Required unless the app knows the model's list price. */
  inputPricePerMTok: Price.optional(),
  outputPricePerMTok: Price.optional(),
  activate: z.boolean().optional(),
});

export const AiCredentialUpdate = z.object({
  label: z.string().trim().min(1).max(80).optional(),
  model: ModelId.optional(),
  /** Replaces the stored key. */
  apiKey: z.string().trim().min(1).max(500).optional(),
  baseUrl: z.string().trim().max(300).optional(),
  structuredOutput: AiStructuredOutput.optional(),
  inputPricePerMTok: Price.nullable().optional(),
  outputPricePerMTok: Price.nullable().optional(),
});

export const AiActiveCredential = z.object({ credentialId: Uuid.nullable() });

export const AiCredentialTest = z.object({
  ok: z.boolean(),
  message: z.string(),
  testedAt: DateTime,
});
