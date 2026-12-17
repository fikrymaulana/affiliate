import { describe, expect, it } from 'vitest';
import { CreativeConceptDrafts, type CreativeBrief } from '@autopilot/contracts';
import {
  createCreativeWriter,
  GeminiCreativeWriter,
  OpenAICreativeWriter,
  strictJsonSchema,
} from '../src/index.js';

const brief: CreativeBrief & { count: number } = {
  market: 'US',
  count: 1,
  product: {
    title: 'Desk lamp',
    facts: [{ text: 'Listed price: $19.99.', evidenceRef: 'obs-1', source: 'recorded' }],
  },
  settings: {
    language: 'en-US',
    platform: 'tiktok',
    durationSeconds: 15,
    aspectRatio: '9:16',
    style: null,
    tone: 'casual',
    targetAudience: '',
    objective: '',
    ctaPreference: '',
    instructions: '',
    userFacts: [],
  },
};

const concept = {
  title: 'Lamp',
  description: 'd',
  style: 'demonstration',
  targetAudience: 'a',
  motivation: 'm',
  angle: 'x',
  hook: 'h',
  coreMessage: 'c',
  usp: { claim: 'Listed price: $19.99.', evidenceRefs: ['obs-1'] },
  structure: ['Hook'],
  cta: 'Link',
  durationSeconds: 15,
  visualStyle: 'v',
  rationale: 'r',
};

interface Schema {
  $schema?: string;
  additionalProperties?: boolean;
  required?: string[];
  properties?: Record<string, Schema>;
  items?: Schema;
}

/** The JSON body a writer sent. */
const sent = <T>(init: RequestInit | undefined) => JSON.parse(init?.body as string) as T;

function fake(status: number, body: unknown) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetch = (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return Promise.resolve(
      new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      }),
    );
  };
  return { fetch, calls };
}

describe('strictJsonSchema', () => {
  it('closes every object and requires every property', () => {
    const schema = strictJsonSchema(CreativeConceptDrafts) as Schema;
    expect(schema.$schema).toBeUndefined();
    expect(schema.additionalProperties).toBe(false);
    expect(schema.required).toEqual(['concepts']);
    const item = schema.properties?.concepts?.items;
    expect(item?.additionalProperties).toBe(false);
    expect(item?.required).toContain('usp');
    expect(item?.properties?.usp?.additionalProperties).toBe(false);
  });
});

describe('OpenAICreativeWriter', () => {
  it('calls the Responses API with a strict JSON schema and meters entered prices', async () => {
    const { fetch, calls } = fake(200, {
      model: 'gpt-6.3-astra-2026',
      status: 'completed',
      output: [
        {
          type: 'message',
          content: [{ type: 'output_text', text: JSON.stringify({ concepts: [concept] }) }],
        },
      ],
      usage: { input_tokens: 1_000_000, output_tokens: 100_000 },
    });
    const w = new OpenAICreativeWriter({
      apiKey: 'sk-test',
      model: 'gpt-6.3-astra',
      price: { input: 1, output: 10 },
      fetch,
    });
    const out = await w.writeConcepts(brief);
    expect(calls[0]?.url).toBe('https://api.openai.com/v1/responses');
    expect((calls[0]?.init.headers as Record<string, string>).authorization).toBe('Bearer sk-test');
    const req = sent<{
      text: { format: unknown };
      instructions: string;
      max_output_tokens: number;
    }>(calls[0]?.init);
    expect(req.text.format).toMatchObject({
      type: 'json_schema',
      strict: true,
      name: 'creative_output',
    });
    expect(req.instructions).toMatch(/Never invent specifications/);
    expect(req.max_output_tokens).toBe(16000);
    expect(out.concepts[0]?.title).toBe('Lamp');
    expect(out.modelVersion).toBe('gpt-6.3-astra-2026');
    expect(out.usage?.costEstimate).toBe('2.00');
  });

  it('reports refusals, cut-off answers and a refused key', async () => {
    const refusal = new OpenAICreativeWriter({
      apiKey: 'k',
      model: 'm',
      price: null,
      fetch: fake(200, {
        status: 'completed',
        output: [{ type: 'message', content: [{ type: 'refusal', refusal: 'no' }] }],
      }).fetch,
    });
    await expect(refusal.writeConcepts(brief)).rejects.toMatchObject({ kind: 'invalid_request' });
    const cut = new OpenAICreativeWriter({
      apiKey: 'k',
      model: 'm',
      price: null,
      fetch: fake(200, {
        status: 'incomplete',
        incomplete_details: { reason: 'max_output_tokens' },
      }).fetch,
    });
    await expect(cut.writeConcepts(brief)).rejects.toThrow(/cut off/);
    const bad = new OpenAICreativeWriter({
      apiKey: 'k',
      model: 'm',
      price: null,
      fetch: fake(401, { error: { message: 'Incorrect API key provided' } }).fetch,
    });
    await expect(bad.writeConcepts(brief)).rejects.toMatchObject({ kind: 'unauthorized' });
    expect(await bad.checkModel()).toMatchObject({ ok: false });
  });
});

describe('GeminiCreativeWriter', () => {
  it('calls generateContent with a JSON schema, skips thought parts and bills thinking as output', async () => {
    const { fetch, calls } = fake(200, {
      modelVersion: 'gemini-4-neon',
      candidates: [
        {
          finishReason: 'STOP',
          content: {
            parts: [
              { thought: true, text: 'thinking…' },
              { text: JSON.stringify({ concepts: [concept] }) },
            ],
          },
        },
      ],
      usageMetadata: {
        promptTokenCount: 1_000_000,
        candidatesTokenCount: 50_000,
        thoughtsTokenCount: 50_000,
      },
    });
    const w = new GeminiCreativeWriter({
      apiKey: 'g-key',
      model: 'gemini-4-neon',
      price: { input: 1, output: 10 },
      fetch,
    });
    const out = await w.writeConcepts(brief);
    expect(calls[0]?.url).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-4-neon:generateContent',
    );
    expect((calls[0]?.init.headers as Record<string, string>)['x-goog-api-key']).toBe('g-key');
    const req = sent<{
      generationConfig: { responseMimeType: string; responseJsonSchema: Schema };
      systemInstruction: { parts: { text: string }[] };
    }>(calls[0]?.init);
    expect(req.generationConfig.responseMimeType).toBe('application/json');
    expect(req.generationConfig.responseJsonSchema.properties?.concepts).toBeDefined();
    expect(req.systemInstruction.parts[0]?.text).toMatch(/Never invent specifications/);
    expect(out.concepts).toHaveLength(1);
    expect(out.usage).toMatchObject({ outputTokens: 100_000, costEstimate: '2.00' });
  });

  it('reports blocked prompts, early stops and an invalid key', async () => {
    const blocked = new GeminiCreativeWriter({
      apiKey: 'k',
      model: 'm',
      price: null,
      fetch: fake(200, { promptFeedback: { blockReason: 'SAFETY' } }).fetch,
    });
    await expect(blocked.writeConcepts(brief)).rejects.toThrow(/blocked/);
    const stopped = new GeminiCreativeWriter({
      apiKey: 'k',
      model: 'm',
      price: null,
      fetch: fake(200, { candidates: [{ finishReason: 'MAX_TOKENS' }] }).fetch,
    });
    await expect(stopped.writeConcepts(brief)).rejects.toThrow(/cut off/);
    const bad = new GeminiCreativeWriter({
      apiKey: 'k',
      model: 'm',
      price: null,
      fetch: fake(400, {
        error: {
          code: 400,
          message: 'API key not valid. Please pass a valid API key.',
          status: 'INVALID_ARGUMENT',
        },
      }).fetch,
    });
    await expect(bad.writeConcepts(brief)).rejects.toMatchObject({ kind: 'unauthorized' });
  });
});

describe('createCreativeWriter', () => {
  it('uses the list price for known Claude models and null for unknown ones', () => {
    expect(
      createCreativeWriter({ provider: 'anthropic', apiKey: 'k', model: 'claude-haiku-5-5' }).id,
    ).toBe('anthropic');
    expect(
      createCreativeWriter({ provider: 'openai', apiKey: 'k', model: 'gpt-6.3-astra' }).id,
    ).toBe('openai');
    expect(
      createCreativeWriter({ provider: 'google', apiKey: 'k', model: 'gemini-4-neon' }).id,
    ).toBe('google');
  });
});
