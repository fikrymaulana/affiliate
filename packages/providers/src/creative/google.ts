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

const BASE = 'https://generativelanguage.googleapis.com/v1beta';

interface GenerateBody {
  modelVersion?: string;
  candidates?: {
    content?: { parts?: { text?: string; thought?: boolean }[] };
    finishReason?: string;
  }[];
  promptFeedback?: { blockReason?: string };
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    thoughtsTokenCount?: number;
  };
  error?: { message?: string; status?: string };
}

/**
 * Gemini writer over `models/{model}:generateContent` with a JSON-schema response, called with
 * plain fetch. Field names follow aistudio.google.com/docs (checked 2026-12-17); the docs call
 * generateContent the legacy API but keep it supported.
 */
export class GeminiCreativeWriter extends PromptedCreativeWriter {
  readonly id = 'google' as const;
  protected readonly evidenceUrl = 'https://aistudio.google.com/docs/structured-output.md';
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
        headers: { 'x-goog-api-key': this.apiKey, 'content-type': 'application/json' },
        signal: AbortSignal.timeout(180_000),
      });
    } catch (error) {
      throw new ProviderError(this.id, 'transient', `Gemini unreachable: ${String(error)}`, {
        cause: error,
      });
    }
    const body = (await res.json().catch(() => ({}))) as GenerateBody;
    if (!res.ok) {
      // The docs report a bad key as 400 API_KEY_INVALID in one place and 403 in another.
      const badKey = /API_KEY_INVALID|API key not valid/i.test(JSON.stringify(body));
      throw httpError(this.id, badKey ? 401 : res.status, body.error?.message ?? res.statusText);
    }
    return body;
  }

  protected async complete<T extends z.ZodType>(
    schema: T,
    system: string,
    user: string,
  ): Promise<Completion<z.infer<T>>> {
    const body = await this.call(`/models/${encodeURIComponent(this.model)}:generateContent`, {
      method: 'POST',
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: system }] },
        contents: [{ role: 'user', parts: [{ text: user }] }],
        generationConfig: {
          maxOutputTokens: 16_000,
          responseMimeType: 'application/json',
          responseJsonSchema: strictJsonSchema(schema),
        },
      }),
    });
    const blocked = body.promptFeedback?.blockReason;
    if (blocked)
      throw new ProviderError(this.id, 'invalid_request', `The prompt was blocked (${blocked}).`);
    const candidate = body.candidates?.[0];
    const reason = candidate?.finishReason;
    if (reason === 'MAX_TOKENS')
      throw new ProviderError(
        this.id,
        'invalid_request',
        'The answer was cut off; try a shorter brief.',
      );
    if (reason && reason !== 'STOP')
      throw new ProviderError(this.id, 'invalid_request', `The model stopped early (${reason}).`);
    const text = (candidate?.content?.parts ?? [])
      .filter((p) => !p.thought)
      .map((p) => p.text ?? '')
      .join('');
    const u = body.usageMetadata ?? {};
    const input = u.promptTokenCount ?? 0;
    return {
      output: parseJson(this.id, schema, text),
      modelVersion: body.modelVersion ?? this.model,
      inputTokens: input,
      billedInputTokens: input,
      // Thinking is billed as output.
      outputTokens: (u.candidatesTokenCount ?? 0) + (u.thoughtsTokenCount ?? 0),
    };
  }

  async checkModel() {
    try {
      const m = (await this.call(`/models/${encodeURIComponent(this.model)}`)) as {
        displayName?: string;
        supportedGenerationMethods?: string[];
      };
      if (m.supportedGenerationMethods && !m.supportedGenerationMethods.includes('generateContent'))
        return { ok: false, message: `${this.model} does not support generateContent.` };
      return { ok: true, message: `Key accepted; ${m.displayName ?? this.model} is available.` };
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error) };
    }
  }
}
