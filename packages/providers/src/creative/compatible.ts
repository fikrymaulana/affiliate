import type { z } from 'zod';
import { ProviderError } from '../errors.js';
import {
  httpError,
  parseJson,
  PromptedCreativeWriter,
  strictJsonSchema,
  type Completion,
  type Price,
} from './base.js';
import type { Fetch } from './openai.js';

interface ChatBody {
  model?: string;
  choices?: {
    finish_reason?: string;
    message?: { content?: string | null; refusal?: string | null };
  }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number };
  error?: { message?: string } | string;
}

const errorText = (body: ChatBody, fallback: string) =>
  typeof body.error === 'string' ? body.error : (body.error?.message ?? fallback);

/**
 * A writer for any service that speaks OpenAI's Chat Completions protocol at `{baseUrl}/chat/completions`
 * (OpenRouter, Groq, DeepSeek, a self-hosted Ollama or vLLM). Services differ in how well they
 * support structured output, so the entry chooses: a strict JSON schema, or JSON mode with the
 * schema written into the prompt. Either way the answer is validated against the same schema.
 * Redirects are refused, so the key is only ever sent to the URL the owner entered.
 */
export class OpenAICompatibleWriter extends PromptedCreativeWriter {
  readonly id = 'openai_compatible' as const;
  protected readonly evidenceUrl: string;
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly mode: 'json_schema' | 'json_object';
  private readonly fetch: Fetch;

  constructor(options: {
    apiKey: string;
    model: string;
    baseUrl: string;
    structuredOutput: 'json_schema' | 'json_object';
    price: Price | null;
    fetch?: Fetch | undefined;
    now?: () => Date;
  }) {
    super({ model: options.model, price: options.price, now: options.now });
    this.apiKey = options.apiKey;
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.evidenceUrl = this.baseUrl;
    this.mode = options.structuredOutput;
    this.fetch = options.fetch ?? ((url, init) => fetch(url, init));
  }

  private async call(path: string, init: RequestInit = {}) {
    let res: Response;
    try {
      res = await this.fetch(`${this.baseUrl}${path}`, {
        ...init,
        redirect: 'error',
        headers: { authorization: `Bearer ${this.apiKey}`, 'content-type': 'application/json' },
        signal: AbortSignal.timeout(300_000),
      });
    } catch (error) {
      throw new ProviderError(
        this.id,
        'transient',
        `${this.baseUrl} unreachable: ${String(error)}`,
        { cause: error },
      );
    }
    const body = (await res.json().catch(() => ({}))) as ChatBody;
    if (!res.ok) {
      const retry = Number(res.headers.get('retry-after'));
      throw httpError(
        this.id,
        res.status,
        errorText(body, res.statusText),
        retry > 0 ? retry * 1000 : undefined,
      );
    }
    return body;
  }

  protected async complete<T extends z.ZodType>(
    schema: T,
    system: string,
    user: string,
  ): Promise<Completion<z.infer<T>>> {
    const json = strictJsonSchema(schema);
    const body = await this.call('/chat/completions', {
      method: 'POST',
      body: JSON.stringify({
        model: this.model,
        messages: [
          { role: 'system', content: system },
          {
            role: 'user',
            content:
              this.mode === 'json_object'
                ? `${user}\n\nReply with one JSON object, and nothing else, that matches this JSON Schema:\n${JSON.stringify(json)}`
                : user,
          },
        ],
        max_tokens: 16_000,
        response_format:
          this.mode === 'json_schema'
            ? {
                type: 'json_schema',
                json_schema: { name: 'creative_output', schema: json, strict: true },
              }
            : { type: 'json_object' },
      }),
    });
    const choice = body.choices?.[0];
    if (choice?.message?.refusal)
      throw new ProviderError(
        this.id,
        'invalid_request',
        `The model declined: ${choice.message.refusal}`,
      );
    if (choice?.finish_reason === 'length')
      throw new ProviderError(
        this.id,
        'invalid_request',
        'The answer was cut off; try a shorter brief or a model with a larger output limit.',
      );
    // Some models wrap JSON in a Markdown fence even in JSON mode.
    const text = (choice?.message?.content ?? '').trim().replace(/^```(?:json)?\s*|\s*```$/g, '');
    const input = body.usage?.prompt_tokens ?? 0;
    return {
      output: parseJson(this.id, schema, text),
      modelVersion: body.model ?? this.model,
      inputTokens: input,
      billedInputTokens: input,
      outputTokens: body.usage?.completion_tokens ?? 0,
    };
  }

  /** Looks the model up in `{baseUrl}/models`. Not every service lists models; that is reported, not failed. */
  async checkModel() {
    try {
      const body = (await this.call('/models')) as { data?: { id?: string }[] };
      const ids = (body.data ?? []).map((m) => m.id);
      if (!ids.length)
        return {
          ok: true,
          message: 'Key accepted; the endpoint lists no models, so the model ID is unchecked.',
        };
      return ids.includes(this.model)
        ? { ok: true, message: `Key accepted; ${this.model} is listed by the endpoint.` }
        : {
            ok: false,
            message: `The endpoint does not list ${this.model}. It lists ${ids.length} models, e.g. ${ids.slice(0, 5).join(', ')}.`,
          };
    } catch (error) {
      const e = error as ProviderError;
      if (e.kind === 'invalid_request' && /Not found/.test(e.message))
        return {
          ok: true,
          message:
            'The endpoint has no /models list; the key and model are checked on the first run.',
        };
      return { ok: false, message: e.message };
    }
  }
}
