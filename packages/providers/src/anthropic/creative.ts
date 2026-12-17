import Anthropic from '@anthropic-ai/sdk';
import { betaZodOutputFormat } from '@anthropic-ai/sdk/helpers/beta/zod';
import type { z } from 'zod';
import { knownPrice } from '@autopilot/contracts';
import { ProviderError } from '../errors.js';
import { PromptedCreativeWriter, type Completion, type Price } from '../creative/base.js';

export const ANTHROPIC_ID = 'anthropic';
export const DEFAULT_CREATIVE_MODEL = 'claude-opus-5-5';

export type CreativeEffort = 'low' | 'medium' | 'high';

export interface AnthropicCreativeOptions {
  apiKey: string;
  model?: string | undefined;
  effort?: CreativeEffort | undefined;
  /** Overrides the list price (USD per million tokens). */
  price?: Price | null | undefined;
  /** Injected in tests; otherwise built from the API key. */
  client?: Anthropic;
  now?: () => Date;
}

/** Claude API writer: structured outputs via the SDK, with server-side refusal fallbacks. */
export class AnthropicCreativeWriter extends PromptedCreativeWriter {
  readonly id = 'anthropic' as const;
  protected readonly evidenceUrl =
    'https://platform.claude.com/docs/en/build-with-claude/structured-outputs';
  private readonly effort: CreativeEffort;
  private readonly client: Anthropic;

  constructor(options: AnthropicCreativeOptions) {
    const model = options.model ?? DEFAULT_CREATIVE_MODEL;
    super({ model, price: options.price ?? knownPrice('anthropic', model), now: options.now });
    this.effort = options.effort ?? 'medium';
    this.client =
      options.client ?? new Anthropic({ apiKey: options.apiKey, timeout: 180_000, maxRetries: 2 });
  }

  protected async complete<T extends z.ZodType>(
    schema: T,
    system: string,
    user: string,
  ): Promise<Completion<z.infer<T>>> {
    let response;
    try {
      response = await this.client.beta.messages.parse({
        model: this.model,
        max_tokens: 16_000,
        system,
        messages: [{ role: 'user', content: user }],
        output_config: { effort: this.effort, format: betaZodOutputFormat(schema) },
        // A policy decline is retried on a suitable model inside the same call.
        betas: ['server-side-fallback-2026-07-01'],
        fallbacks: 'default',
      });
    } catch (error) {
      throw toProviderError(error);
    }
    if (response.stop_reason === 'refusal') {
      throw new ProviderError(this.id, 'invalid_request', 'The model declined this request.', {
        details: { category: response.stop_details?.category ?? null },
      });
    }
    if (response.stop_reason === 'max_tokens' || response.parsed_output == null) {
      throw new ProviderError(
        this.id,
        'invalid_request',
        'The model did not return a complete answer; try again with a shorter brief.',
        { details: { stopReason: response.stop_reason } },
      );
    }
    const u = response.usage;
    return {
      output: response.parsed_output,
      modelVersion: response.model,
      inputTokens: u.input_tokens,
      billedInputTokens:
        u.input_tokens +
        (u.cache_creation_input_tokens ?? 0) * 1.25 +
        (u.cache_read_input_tokens ?? 0) * 0.1,
      outputTokens: u.output_tokens,
    };
  }

  async checkModel() {
    try {
      const m = await this.client.models.retrieve(this.model);
      return { ok: true, message: `Key accepted; ${m.display_name ?? m.id} is available.` };
    } catch (error) {
      return { ok: false, message: toProviderError(error).message };
    }
  }
}

function toProviderError(error: unknown): ProviderError {
  if (error instanceof ProviderError) return error;
  const options = { cause: error };
  if (error instanceof Anthropic.RateLimitError)
    return new ProviderError(ANTHROPIC_ID, 'rate_limited', 'Claude API rate limit.', options);
  if (
    error instanceof Anthropic.AuthenticationError ||
    error instanceof Anthropic.PermissionDeniedError
  )
    return new ProviderError(ANTHROPIC_ID, 'unauthorized', 'The Claude API key was refused.', {
      ...options,
      actionRequired: 'Check the key on the AI keys page.',
    });
  if (error instanceof Anthropic.NotFoundError)
    return new ProviderError(
      ANTHROPIC_ID,
      'invalid_request',
      'Model not found: check the model ID.',
      options,
    );
  if (error instanceof Anthropic.BadRequestError)
    return new ProviderError(ANTHROPIC_ID, 'invalid_request', error.message, options);
  if (error instanceof Anthropic.APIConnectionError || error instanceof Anthropic.APIError)
    return new ProviderError(ANTHROPIC_ID, 'transient', 'Claude API unavailable.', options);
  return new ProviderError(ANTHROPIC_ID, 'transient', String(error), options);
}
