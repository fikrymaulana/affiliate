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

const BASE = 'https://api.openai.com/v1';

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

interface ResponsesBody {
  model?: string;
  status?: string;
  incomplete_details?: { reason?: string } | null;
  output?: { type: string; content?: { type: string; text?: string; refusal?: string }[] }[];
  usage?: { input_tokens?: number; output_tokens?: number };
  error?: { message?: string } | null;
}

/**
 * OpenAI writer over the Responses API (`POST /v1/responses`) with a strict JSON-schema output
 * format, called with plain fetch. Field names follow developers.openai.com (checked 2026-12-17).
 */
export class OpenAICreativeWriter extends PromptedCreativeWriter {
  readonly id = 'openai' as const;
  protected readonly evidenceUrl =
    'https://developers.openai.com/api/docs/guides/structured-outputs';
  private readonly apiKey: string;
  private readonly fetch: Fetch;

  constructor(options: {
    apiKey: string;
    model: string;
    price: Price | null;
    fetch?: Fetch;
    now?: () => Date;
  }) {
    super({ model: options.model, price: options.price, now: options.now });
    this.apiKey = options.apiKey;
    this.fetch = options.fetch ?? ((url, init) => fetch(url, init));
  }

  private async call(path: string, init: RequestInit = {}) {
    let res: Response;
    try {
      res = await this.fetch(`${BASE}${path}`, {
        ...init,
        headers: { authorization: `Bearer ${this.apiKey}`, 'content-type': 'application/json' },
        signal: AbortSignal.timeout(180_000),
      });
    } catch (error) {
      throw new ProviderError(this.id, 'transient', `OpenAI unreachable: ${String(error)}`, {
        cause: error,
      });
    }
    const body = (await res.json().catch(() => ({}))) as ResponsesBody;
    if (!res.ok) {
      const retry = Number(res.headers.get('retry-after'));
      throw httpError(
        this.id,
        res.status,
        body.error?.message ?? res.statusText,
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
    const body = await this.call('/responses', {
      method: 'POST',
      body: JSON.stringify({
        model: this.model,
        instructions: system,
        input: [{ role: 'user', content: user }],
        max_output_tokens: 16_000,
        text: {
          format: {
            type: 'json_schema',
            name: 'creative_output',
            schema: strictJsonSchema(schema),
            strict: true,
          },
        },
      }),
    });
    if (body.status === 'incomplete')
      throw new ProviderError(
        this.id,
        'invalid_request',
        `The answer was cut off (${body.incomplete_details?.reason ?? 'incomplete'}); try a shorter brief.`,
      );
    const parts = (body.output ?? [])
      .filter((o) => o.type === 'message')
      .flatMap((o) => o.content ?? []);
    const refusal = parts.find((p) => p.type === 'refusal');
    if (refusal)
      throw new ProviderError(
        this.id,
        'invalid_request',
        `The model declined: ${refusal.refusal ?? ''}`,
      );
    const text = parts
      .filter((p) => p.type === 'output_text')
      .map((p) => p.text ?? '')
      .join('');
    const input = body.usage?.input_tokens ?? 0;
    return {
      output: parseJson(this.id, schema, text),
      modelVersion: body.model ?? this.model,
      inputTokens: input,
      billedInputTokens: input,
      outputTokens: body.usage?.output_tokens ?? 0,
    };
  }

  async checkModel() {
    try {
      const m = (await this.call(`/models/${encodeURIComponent(this.model)}`)) as {
        id?: string;
        shutdown_date?: string | null;
      };
      return {
        ok: true,
        message: `Key accepted; ${m.id ?? this.model} is available${m.shutdown_date ? ` (shuts down ${m.shutdown_date})` : ''}.`,
      };
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error) };
    }
  }
}
