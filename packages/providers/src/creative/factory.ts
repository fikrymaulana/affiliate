import { knownPrice, type AiProvider } from '@autopilot/contracts';
import { AnthropicCreativeWriter, type CreativeEffort } from '../anthropic/creative.js';
import type { PromptedCreativeWriter, Price } from './base.js';
import { GeminiCreativeWriter } from './google.js';
import { OpenAICreativeWriter, type Fetch } from './openai.js';
import { OpenAICompatibleWriter } from './compatible.js';

export interface WriterConfig {
  provider: AiProvider;
  apiKey: string;
  model: string;
  /** Entered prices win; otherwise the known list price; otherwise unknown (metered as $0). */
  price?: Price | null | undefined;
  effort?: CreativeEffort | undefined;
  /** OpenAI-compatible endpoints only. */
  baseUrl?: string | null | undefined;
  structuredOutput?: 'json_schema' | 'json_object' | null | undefined;
  fetch?: Fetch;
}

/** Builds the writer for a stored AI key entry. */
export function createCreativeWriter(config: WriterConfig): PromptedCreativeWriter {
  const price = config.price ?? knownPrice(config.provider, config.model);
  switch (config.provider) {
    case 'anthropic':
      return new AnthropicCreativeWriter({
        apiKey: config.apiKey,
        model: config.model,
        effort: config.effort,
        price,
      });
    case 'openai':
      return new OpenAICreativeWriter({
        apiKey: config.apiKey,
        model: config.model,
        price,
        ...(config.fetch ? { fetch: config.fetch } : {}),
      });
    case 'google':
      return new GeminiCreativeWriter({
        apiKey: config.apiKey,
        model: config.model,
        price,
        ...(config.fetch ? { fetch: config.fetch } : {}),
      });
    case 'openai_compatible':
      if (!config.baseUrl) throw new Error('An OpenAI-compatible entry needs a base URL.');
      return new OpenAICompatibleWriter({
        apiKey: config.apiKey,
        model: config.model,
        baseUrl: config.baseUrl,
        structuredOutput: config.structuredOutput ?? 'json_schema',
        price,
        fetch: config.fetch,
      });
  }
}
