import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { createPool } from '@autopilot/database';
import {
  callWithRetry,
  CircuitBreaker,
  createProviderRegistry,
  DECLARED_CAPABILITIES,
  EncryptedFileSecretStore,
  MockProviderInProductionError,
  parseSecretKey,
  ProviderError,
  requireCapability,
  SecretStoreError,
} from '../src/index.js';

const noSleep = () => Promise.resolve();
const fail = (kind: ConstructorParameters<typeof ProviderError>[1], retryAfterMs?: number) =>
  new ProviderError('p', kind, kind, retryAfterMs === undefined ? {} : { retryAfterMs });

describe('callWithRetry', () => {
  it('retries transient and rate-limited failures, honouring retry-after', async () => {
    const delays: number[] = [];
    let calls = 0;
    const result = await callWithRetry(
      () => {
        calls += 1;
        if (calls === 1) return Promise.reject(fail('transient'));
        if (calls === 2) return Promise.reject(fail('rate_limited', 1_234));
        return Promise.resolve('ok');
      },
      { sleep: noSleep, onRetry: (_e, _a, delay) => delays.push(delay) },
    );
    expect(result).toBe('ok');
    expect(delays).toEqual([500, 1_234]);
  });

  it.each([
    'unauthorized',
    'scope_not_approved',
    'not_supported',
    'invalid_request',
    'uncertain',
  ] as const)('never retries %s', async (kind) => {
    let calls = 0;
    await expect(
      callWithRetry(
        () => {
          calls += 1;
          return Promise.reject(fail(kind));
        },
        { sleep: noSleep },
      ),
    ).rejects.toMatchObject({ kind });
    expect(calls).toBe(1);
  });

  it('gives up after maxAttempts and rethrows', async () => {
    let calls = 0;
    await expect(
      callWithRetry(
        () => {
          calls += 1;
          return Promise.reject(fail('transient'));
        },
        { sleep: noSleep, policy: { maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 10 } },
      ),
    ).rejects.toMatchObject({ kind: 'transient' });
    expect(calls).toBe(3);
  });

  it('does not block on a retry-after longer than the policy allows', async () => {
    let calls = 0;
    await expect(
      callWithRetry(
        () => {
          calls += 1;
          return Promise.reject(fail('rate_limited', 3_600_000));
        },
        { sleep: noSleep },
      ),
    ).rejects.toMatchObject({ kind: 'rate_limited' });
    expect(calls).toBe(1);
  });

  it('does not retry errors that are not ProviderErrors', async () => {
    let calls = 0;
    await expect(
      callWithRetry(
        () => {
          calls += 1;
          return Promise.reject(new Error('bug'));
        },
        { sleep: noSleep },
      ),
    ).rejects.toThrow('bug');
    expect(calls).toBe(1);
  });
});

describe('CircuitBreaker', () => {
  it('opens after consecutive retryable failures, fails fast, then half-opens', async () => {
    let clock = 0;
    const breaker = new CircuitBreaker({
      provider: 'p',
      failureThreshold: 2,
      resetAfterMs: 1_000,
      now: () => clock,
    });
    for (let i = 0; i < 2; i += 1)
      await expect(breaker.run(() => Promise.reject(fail('transient')))).rejects.toThrow();
    expect(breaker.status).toBe('open');

    let called = false;
    await expect(
      breaker.run(() => {
        called = true;
        return Promise.resolve(1);
      }),
    ).rejects.toMatchObject({ kind: 'transient', retryAfterMs: 1_000 });
    expect(called).toBe(false);

    clock = 1_000;
    await expect(breaker.run(() => Promise.resolve('recovered'))).resolves.toBe('recovered');
    expect(breaker.status).toBe('closed');
  });

  it('re-opens if the half-open trial fails', async () => {
    let clock = 0;
    const breaker = new CircuitBreaker({
      provider: 'p',
      failureThreshold: 1,
      resetAfterMs: 100,
      now: () => clock,
    });
    await expect(breaker.run(() => Promise.reject(fail('transient')))).rejects.toThrow();
    clock = 100;
    await expect(breaker.run(() => Promise.reject(fail('transient')))).rejects.toThrow();
    expect(breaker.status).toBe('open');
  });

  it('does not count non-retryable errors as provider failures', async () => {
    const breaker = new CircuitBreaker({ provider: 'p', failureThreshold: 1 });
    await expect(breaker.run(() => Promise.reject(fail('unauthorized')))).rejects.toThrow();
    await expect(breaker.run(() => Promise.reject(fail('invalid_request')))).rejects.toThrow();
    expect(breaker.status).toBe('closed');
  });
});

describe('requireCapability', () => {
  const cap = (
    status:
      'available' | 'requires_authorization' | 'requires_approval' | 'not_supported' | 'unknown',
  ) => [
    {
      name: 'affiliate.orders' as const,
      status,
      market: 'ID' as const,
      checkedAt: '2026-12-16T00:00:00Z',
    },
  ];
  it.each([
    ['requires_authorization', 'unauthorized'],
    ['requires_approval', 'scope_not_approved'],
    ['not_supported', 'not_supported'],
    ['unknown', 'not_supported'],
  ] as const)('maps %s to a %s error', (status, kind) => {
    expect(() => requireCapability('p', cap(status), 'affiliate.orders')).toThrow(
      expect.objectContaining({ kind }),
    );
  });
  it('passes only when available', () => {
    expect(() => requireCapability('p', cap('available'), 'affiliate.orders')).not.toThrow();
    expect(() => requireCapability('p', [], 'affiliate.orders')).toThrow(ProviderError);
  });
});

describe('provider registry', () => {
  const pool = createPool({ host: '127.0.0.1', port: 1, database: 'x', user: 'x', password: 'x' });

  it('refuses mock providers in production', () => {
    expect(() =>
      createProviderRegistry({ pool, nodeEnv: 'production', mockProviders: true }),
    ).toThrow(MockProviderInProductionError);
  });

  it('contains only the manual providers when mocks are off', () => {
    const registry = createProviderRegistry({ pool, nodeEnv: 'production', mockProviders: false });
    const ids = Object.values(registry).flatMap((list: { id: string }[]) => list.map((p) => p.id));
    expect(new Set(ids)).toEqual(new Set(['manual']));
  });

  it('declares unverified integrations without claiming access', () => {
    expect(DECLARED_CAPABILITIES.every((d) => d.status !== 'available')).toBe(true);
    expect(DECLARED_CAPABILITIES.every((d) => d.evidenceUrl.startsWith('https://'))).toBe(true);
    const association = DECLARED_CAPABILITIES.find((d) => d.name === 'publish.product_association');
    expect(association?.status).toBe('not_supported');
  });
});

describe('EncryptedFileSecretStore', () => {
  let dir: string | undefined;
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  async function store(key = randomBytes(32)) {
    dir ??= await mkdtemp(join(tmpdir(), 'aa-secrets-'));
    return new EncryptedFileSecretStore({ dir, key });
  }

  it('round-trips a secret, stores no plaintext, and restricts file permissions', async () => {
    const s = await store();
    const ref = await s.put('oauth-token-value-123', 'tiktok account x');
    expect(ref).toMatch(/^local:[0-9a-f-]{36}$/);
    expect(await s.get(ref)).toBe('oauth-token-value-123');
    const [file] = await readdir(dir ?? '');
    const path = join(dir ?? '', file ?? '');
    expect(await readFile(path, 'utf8')).not.toContain('oauth-token-value-123');
    expect((await stat(path)).mode & 0o777).toBe(0o600);
  });

  it('rejects a different key', async () => {
    const ref = await (await store()).put('secret');
    await expect((await store(randomBytes(32))).get(ref)).rejects.toThrow(/different key/);
  });

  it('detects tampering and swapped files', async () => {
    const s = await store();
    const a = await s.put('secret-a');
    const b = await s.put('secret-b');
    const pathOf = (ref: string) => join(dir ?? '', `${ref.slice('local:'.length)}.json`);
    await writeFile(pathOf(b), await readFile(pathOf(a), 'utf8'));
    await expect(s.get(b)).rejects.toThrow(SecretStoreError);
    const tampered = JSON.parse(await readFile(pathOf(a), 'utf8')) as { ciphertext: string };
    tampered.ciphertext = Buffer.from('xxxx').toString('base64');
    await writeFile(pathOf(a), JSON.stringify(tampered));
    await expect(s.get(a)).rejects.toThrow(/authentication/);
  });

  it('rejects malformed references and missing secrets', async () => {
    const s = await store();
    await expect(s.get('local:../../etc/passwd')).rejects.toThrow(/Invalid secret reference/);
    await expect(s.get('local:00000000-0000-4000-8000-000000000000')).rejects.toThrow(/not found/);
  });

  it('parses hex and base64 keys of exactly 32 bytes', () => {
    const key = randomBytes(32);
    expect(parseSecretKey(key.toString('hex'))).toEqual(key);
    expect(parseSecretKey(key.toString('base64'))).toEqual(key);
    expect(() => parseSecretKey('short')).toThrow(SecretStoreError);
  });
});
