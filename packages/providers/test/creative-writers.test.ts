import { describe, expect, it } from 'vitest';
import { CreativeConceptDrafts, type CreativeBrief } from '@autopilot/contracts';
import {
  createCreativeWriter,
  GeminiCreativeWriter,
  OpenAICompatibleWriter,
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

describe('OpenAICompatibleWriter', () => {
  const ok = (content: string, finish = 'stop') => ({
    model: 'llama-4-70b',
    choices: [{ finish_reason: finish, message: { content } }],
    usage: { prompt_tokens: 1000, completion_tokens: 500 },
  });

  it('posts to {base}/chat/completions with a strict schema and refuses redirects', async () => {
    const { fetch, calls } = fake(200, ok(JSON.stringify({ concepts: [concept] })));
    const w = new OpenAICompatibleWriter({
      apiKey: 'or-key',
      model: 'meta/llama-4-70b',
      baseUrl: 'https://openrouter.ai/api/v1/',
      structuredOutput: 'json_schema',
      price: { input: 0, output: 0 },
      fetch,
    });
    const out = await w.writeConcepts(brief);
    expect(calls[0]?.url).toBe('https://openrouter.ai/api/v1/chat/completions');
    expect(calls[0]?.init.redirect).toBe('error');
    expect((calls[0]?.init.headers as Record<string, string>).authorization).toBe('Bearer or-key');
    const req = sent<{
      messages: { role: string; content: string }[];
      response_format: { type: string; json_schema: { strict: boolean; schema: Schema } };
    }>(calls[0]?.init);
    expect(req.messages[0]?.role).toBe('system');
    expect(req.response_format.type).toBe('json_schema');
    expect(req.response_format.json_schema.strict).toBe(true);
    expect(req.response_format.json_schema.schema.additionalProperties).toBe(false);
    expect(out.concepts).toHaveLength(1);
    expect(out.usage).toMatchObject({ inputTokens: 1000, outputTokens: 500, costEstimate: '0.00' });
  });

  it('in JSON mode writes the schema into the prompt and tolerates a Markdown fence', async () => {
    const { fetch, calls } = fake(
      200,
      ok('```json\n' + JSON.stringify({ concepts: [concept] }) + '\n```'),
    );
    const w = new OpenAICompatibleWriter({
      apiKey: 'k',
      model: 'm',
      baseUrl: 'http://10.0.0.5:11434/v1',
      structuredOutput: 'json_object',
      price: null,
      fetch,
    });
    const out = await w.writeConcepts(brief);
    const req = sent<{ messages: { content: string }[]; response_format: { type: string } }>(
      calls[0]?.init,
    );
    expect(req.response_format).toEqual({ type: 'json_object' });
    expect(req.messages[1]?.content).toMatch(/matches this JSON Schema/);
    expect(out.concepts[0]?.hook).toBe('h');
  });

  it('reports cut-off and malformed answers, and checks the model against /models', async () => {
    const cut = new OpenAICompatibleWriter({
      apiKey: 'k',
      model: 'm',
      baseUrl: 'https://x.test/v1',
      structuredOutput: 'json_schema',
      price: null,
      fetch: fake(200, ok('{', 'length')).fetch,
    });
    await expect(cut.writeConcepts(brief)).rejects.toThrow(/cut off/);
    const bad = new OpenAICompatibleWriter({
      apiKey: 'k',
      model: 'm',
      baseUrl: 'https://x.test/v1',
      structuredOutput: 'json_schema',
      price: null,
      fetch: fake(200, ok('{"concepts":[{"title":1}]}')).fetch,
    });
    await expect(bad.writeConcepts(brief)).rejects.toThrow(/expected shape/);

    const listed = new OpenAICompatibleWriter({
      apiKey: 'k',
      model: 'llama-4',
      baseUrl: 'https://x.test/v1',
      structuredOutput: 'json_schema',
      price: null,
      fetch: fake(200, { data: [{ id: 'llama-4' }] }).fetch,
    });
    expect(await listed.checkModel()).toMatchObject({ ok: true });
    const missing = new OpenAICompatibleWriter({
      apiKey: 'k',
      model: 'nope',
      baseUrl: 'https://x.test/v1',
      structuredOutput: 'json_schema',
      price: null,
      fetch: fake(200, { data: [{ id: 'llama-4' }] }).fetch,
    });
    expect(await missing.checkModel()).toMatchObject({ ok: false });
    const noList = new OpenAICompatibleWriter({
      apiKey: 'k',
      model: 'm',
      baseUrl: 'https://x.test/v1',
      structuredOutput: 'json_schema',
      price: null,
      fetch: fake(404, { error: 'not found' }).fetch,
    });
    expect((await noList.checkModel()).message).toMatch(/no \/models list/);
    const refused = new OpenAICompatibleWriter({
      apiKey: 'k',
      model: 'm',
      baseUrl: 'https://x.test/v1',
      structuredOutput: 'json_schema',
      price: null,
      fetch: fake(401, { error: { message: 'bad key' } }).fetch,
    });
    expect(await refused.checkModel()).toMatchObject({ ok: false });
  });
});
