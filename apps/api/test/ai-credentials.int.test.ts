import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AiCredential } from '@autopilot/contracts';
import { activeAiCredential } from '@autopilot/domain';
import { createHarness, type Harness } from './harness.js';

interface List {
  items: AiCredential[];
  fallback: { provider: string; model: string } | null;
  storageReady: boolean;
}

describe('AI keys (PostgreSQL)', () => {
  let h: Harness;
  const CLAUDE_KEY = 'sk-ant-test-0123456789abcdef-WXYZ';
  const OPENAI_KEY = 'sk-proj-test-abcdefghijklmnop-9876';

  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(async () => {
    await h.close();
  });

  it('stores keys encrypted, never returns them, and switches the active entry', async () => {
    const first = await h.call<AiCredential>('owner', 'POST', '/v1/ai/credentials', {
      body: {
        provider: 'anthropic',
        label: 'Claude',
        model: 'claude-opus-5-5',
        apiKey: CLAUDE_KEY,
      },
    });
    expect(first.status).toBe(201);
    expect(first.body).toMatchObject({ keyHint: '…WXYZ', active: true, inputPricePerMTok: null });
    expect(JSON.stringify(first.body)).not.toContain(CLAUDE_KEY);

    // On disk the key is ciphertext only.
    for (const file of await readdir(h.secretsDir))
      expect(await readFile(join(h.secretsDir, file), 'utf8')).not.toContain(CLAUDE_KEY);

    // An unknown model needs prices, so its spend can be metered.
    const noPrice = await h.call<{ code: string }>('owner', 'POST', '/v1/ai/credentials', {
      body: { provider: 'openai', label: 'OpenAI', model: 'gpt-6.3-astra', apiKey: OPENAI_KEY },
    });
    expect(noPrice.status).toBe(400);
    expect(noPrice.body.code).toBe('PRICE_REQUIRED');
    const openai = await h.call<AiCredential>('owner', 'POST', '/v1/ai/credentials', {
      body: {
        provider: 'openai',
        label: 'OpenAI',
        model: 'gpt-6.3-astra',
        apiKey: OPENAI_KEY,
        inputPricePerMTok: 1.25,
        outputPricePerMTok: 10,
      },
    });
    expect(openai.body.active).toBe(false);

    // Same key, another model.
    const haiku = await h.call<AiCredential>('owner', 'POST', '/v1/ai/credentials', {
      body: {
        provider: 'anthropic',
        label: 'Claude Haiku',
        model: 'claude-haiku-5-5',
        copyKeyFrom: first.body.id,
      },
    });
    expect(haiku.body.keyHint).toBe('…WXYZ');
    const crossCopy = await h.call<{ code: string }>('owner', 'POST', '/v1/ai/credentials', {
      body: {
        provider: 'google',
        label: 'x',
        model: 'gemini-4-neon',
        copyKeyFrom: first.body.id,
        inputPricePerMTok: 1,
        outputPricePerMTok: 1,
      },
    });
    expect(crossCopy.body.code).toBe('PROVIDER_MISMATCH');

    const switched = await h.call<List>('owner', 'PUT', '/v1/ai/active-credential', {
      body: { credentialId: openai.body.id },
    });
    expect(switched.body.items.filter((c) => c.active).map((c) => c.id)).toEqual([openai.body.id]);
    expect(await activeAiCredential(h.db.pool, h.secrets)).toMatchObject({
      provider: 'openai',
      model: 'gpt-6.3-astra',
      apiKey: OPENAI_KEY,
      price: { input: 1.25, output: 10 },
    });

    const none = await h.call<List>('owner', 'PUT', '/v1/ai/active-credential', {
      body: { credentialId: null },
    });
    expect(none.body.items.some((c) => c.active)).toBe(false);
    expect(none.body.fallback).toEqual({ provider: 'anthropic', model: 'claude-opus-5-5' });
    expect(await activeAiCredential(h.db.pool, h.secrets)).toBeNull();
  });

  it('tests a key, records the result, and clears it when the model changes', async () => {
    const c = await h.call<AiCredential>('owner', 'POST', '/v1/ai/credentials', {
      body: {
        provider: 'google',
        label: 'Gemini',
        model: 'gemini-missing',
        apiKey: 'AIza-test-key-0000',
        inputPricePerMTok: 0.5,
        outputPricePerMTok: 3,
      },
    });
    const failed = await h.call<{ ok: boolean; message: string }>(
      'owner',
      'POST',
      `/v1/ai/credentials/${c.body.id}/test`,
    );
    expect(failed.body.ok).toBe(false);
    const fixed = await h.call<AiCredential>('owner', 'PATCH', `/v1/ai/credentials/${c.body.id}`, {
      body: { model: 'gemini-4-neon' },
    });
    expect(fixed.body).toMatchObject({
      model: 'gemini-4-neon',
      lastTestOk: null,
      inputPricePerMTok: 0.5,
    });
    const ok = await h.call<{ ok: boolean }>(
      'owner',
      'POST',
      `/v1/ai/credentials/${c.body.id}/test`,
    );
    expect(ok.body.ok).toBe(true);

    const replaced = await h.call<AiCredential>(
      'owner',
      'PATCH',
      `/v1/ai/credentials/${c.body.id}`,
      { body: { apiKey: 'AIza-new-key-1234' } },
    );
    expect(replaced.body.keyHint).toBe('…1234');
    expect(
      (await h.call<List>('owner', 'GET', '/v1/ai/credentials')).body.items.find(
        (x) => x.id === c.body.id,
      )?.lastTestOk,
    ).toBeNull();
  });

  it('is owner-only, and removing an entry destroys its key', async () => {
    for (const role of ['reviewer', 'automation', 'operator_agent'] as const)
      expect((await h.call(role, 'GET', '/v1/ai/credentials')).status).toBe(403);
    const c = await h.call<AiCredential>('owner', 'POST', '/v1/ai/credentials', {
      body: {
        provider: 'anthropic',
        label: 'Temp',
        model: 'claude-sonnet-5-5',
        apiKey: 'sk-ant-temp-key-REMOVE',
        activate: true,
      },
    });
    const before = (await readdir(h.secretsDir)).length;
    expect((await h.call('owner', 'DELETE', `/v1/ai/credentials/${c.body.id}`)).status).toBe(204);
    expect((await readdir(h.secretsDir)).length).toBe(before - 1);
    const list = (await h.call<List>('owner', 'GET', '/v1/ai/credentials')).body;
    expect(list.items.map((x) => x.id)).not.toContain(c.body.id);
    expect(list.items.some((x) => x.active)).toBe(false);
    const { rows } = await h.db.pool.query<{ details: Record<string, unknown> }>(
      `SELECT details FROM audit_logs WHERE action LIKE 'ai_credential.%'`,
    );
    expect(JSON.stringify(rows)).not.toContain('sk-ant');
  });

  it('OpenAI-compatible endpoints: base URL required and checked, key tied to its URL', async () => {
    const base = {
      provider: 'openai_compatible',
      label: 'OpenRouter',
      model: 'meta/llama-4',
      apiKey: 'or-key-0000-AAAA',
      inputPricePerMTok: 0.2,
      outputPricePerMTok: 0.6,
    };
    const missing = await h.call<{ code: string }>('owner', 'POST', '/v1/ai/credentials', {
      body: base,
    });
    expect(missing.body.code).toBe('ENDPOINT_REQUIRED');
    for (const [url, code] of [
      ['http://api:3000/v1', 'BLOCKED_ENDPOINT'],
      ['http://127.0.0.1:11434/v1', 'BLOCKED_ENDPOINT'],
      ['http://169.254.169.254/latest', 'BLOCKED_ENDPOINT'],
      ['https://user:pw@openrouter.ai/api/v1', 'BAD_ENDPOINT_URL'],
      ['ftp://openrouter.ai', 'BAD_ENDPOINT_URL'],
    ] as const) {
      const r = await h.call<{ code: string }>('owner', 'POST', '/v1/ai/credentials', {
        body: { ...base, baseUrl: url },
      });
      expect(r.body.code, url).toBe(code);
    }
    const wrongProvider = await h.call<{ code: string }>('owner', 'POST', '/v1/ai/credentials', {
      body: {
        provider: 'anthropic',
        label: 'x',
        model: 'claude-opus-5-5',
        apiKey: 'sk-ant-xxxxxxxx',
        baseUrl: 'https://evil.test',
      },
    });
    expect(wrongProvider.body.code).toBe('ENDPOINT_NOT_ALLOWED');

    const created = await h.call<AiCredential>('owner', 'POST', '/v1/ai/credentials', {
      body: { ...base, baseUrl: 'https://openrouter.ai/api/v1/' },
    });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({
      baseUrl: 'https://openrouter.ai/api/v1',
      structuredOutput: 'json_schema',
    });

    // The stored key can't be pointed at a new address without typing it again.
    const moved = await h.call<{ code: string }>(
      'owner',
      'PATCH',
      `/v1/ai/credentials/${created.body.id}`,
      { body: { baseUrl: 'https://attacker.test/v1' } },
    );
    expect(moved.body.code).toBe('KEY_REQUIRED');
    const copyElsewhere = await h.call<{ code: string }>('owner', 'POST', '/v1/ai/credentials', {
      body: {
        ...base,
        apiKey: undefined,
        copyKeyFrom: created.body.id,
        baseUrl: 'https://attacker.test/v1',
      },
    });
    expect(copyElsewhere.body.code).toBe('ENDPOINT_MISMATCH');
    const sameEndpoint = await h.call<AiCredential>('owner', 'POST', '/v1/ai/credentials', {
      body: {
        ...base,
        apiKey: undefined,
        label: 'OpenRouter Qwen',
        model: 'qwen/qwen-4',
        copyKeyFrom: created.body.id,
        baseUrl: 'https://openrouter.ai/api/v1',
        structuredOutput: 'json_object',
      },
    });
    expect(sameEndpoint.body).toMatchObject({ keyHint: '…AAAA', structuredOutput: 'json_object' });

    await h.call('owner', 'PUT', '/v1/ai/active-credential', {
      body: { credentialId: sameEndpoint.body.id },
    });
    expect(await activeAiCredential(h.db.pool, h.secrets)).toMatchObject({
      provider: 'openai_compatible',
      baseUrl: 'https://openrouter.ai/api/v1',
      structuredOutput: 'json_object',
      apiKey: 'or-key-0000-AAAA',
    });
  });
});
