import type { OutgoingHttpHeaders } from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { PgApiClientStore, type ApiClientRole } from '@autopilot/database';
import { createTestDatabase, type TestDatabase } from '@autopilot/database/testing';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalFsBlobStore } from '@autopilot/storage';
import { EncryptedFileSecretStore } from '@autopilot/providers';
import type { PublishingSettings } from '@autopilot/domain';
import { buildApp } from '../src/app.js';
import { HttpMetrics } from '../src/metrics.js';
import type { RateLimitStore, RateLimits } from '../src/plugins/rate-limit.js';
import { captureLogger } from './helpers.js';
import { validateResponse } from './spec.js';

export interface CallOptions {
  body?: unknown;
  /** Explicit Idempotency-Key. Writes get a fresh random key when omitted; `null` sends none. */
  idempotencyKey?: string | null;
  /** Sends `body` as-is with this content type (e.g. text/csv) instead of JSON. */
  contentType?: string;
}

export interface CallResult<T = Record<string, unknown>> {
  status: number;
  body: T;
  headers: OutgoingHttpHeaders;
}

export interface Harness {
  db: TestDatabase;
  app: FastifyInstance;
  logs: string[];
  /** Directory of the local blob store used for import evidence. */
  blobDir: string;
  /** Encrypted secret store for AI keys (in a temporary directory). */
  secrets: EncryptedFileSecretStore;
  secretsDir: string;
  /** Calls the API as a role. Every response is validated against openapi.yaml. */
  call<T = Record<string, unknown>>(
    role: ApiClientRole,
    method: string,
    url: string,
    options?: CallOptions,
  ): Promise<CallResult<T>>;
  close(): Promise<void>;
}

/** The most recent unhandled server error in the captured log, to explain a 500 in a test. */
function serverError(lines: string[]): string {
  const line = [...lines].reverse().find((l) => l.includes('"unhandled error"'));
  if (!line) return '';
  const err = (JSON.parse(line) as { err?: { message?: string } }).err;
  return `\nserver error: ${err?.message ?? line}`;
}

/** A migrated database, the full API and one API key per role. */
export async function createHarness(
  options: {
    publishing?: Partial<PublishingSettings>;
    rateLimit?: { redis: RateLimitStore; limits: RateLimits };
    sessionTtlMs?: number;
  } = {},
): Promise<Harness> {
  const db = await createTestDatabase({ migrate: true });
  const store = new PgApiClientStore(db.pool);
  const keys = {} as Record<ApiClientRole, string>;
  for (const role of ['owner', 'reviewer', 'automation', 'operator_agent'] as const) {
    keys[role] = (await store.create(`${role}-test`, role)).key;
  }
  const blobDir = await mkdtemp(join(tmpdir(), 'aa-blobs-'));
  const secretsDir = await mkdtemp(join(tmpdir(), 'aa-secrets-'));
  const secrets = new EncryptedFileSecretStore({ dir: secretsDir, key: randomBytes(32) });
  const { lines, logger } = captureLogger();
  const app = await buildApp({
    logger,
    apiClients: store,
    health: { database: () => Promise.resolve(), redis: () => Promise.resolve() },
    ...(options.rateLimit ? { rateLimit: options.rateLimit } : {}),
    ...(options.sessionTtlMs ? { sessionTtlMs: options.sessionTtlMs } : {}),
    domain: {
      pool: db.pool,
      settings: {
        blobs: new LocalFsBlobStore(blobDir),
        secrets,
        aiFallback: { provider: 'anthropic', model: 'claude-opus-5-5' },
        // No network in tests: a model ID containing "missing" fails the check.
        aiCheck: (c) =>
          Promise.resolve(
            c.model.includes('missing')
              ? { ok: false, message: `Not found (check the model ID): ${c.model}` }
              : { ok: true, message: `Key accepted; ${c.model} is available.` },
          ),
        metrics: { http: new HttpMetrics() },
        reportLinks: {
          secret: 'test-report-link-secret-0123456789abcdef',
          baseUrl: 'http://localhost:3000',
        },
        publishing: {
          production: false,
          environmentMode: 'disabled',
          dailyCap: 3,
          resolveProvider: () => null,
          ...options.publishing,
        },
      },
    },
  });
  await app.ready();

  return {
    db,
    app,
    logs: lines,
    blobDir,
    secrets,
    secretsDir,
    async call<T>(role: ApiClientRole, method: string, url: string, options: CallOptions = {}) {
      const headers: Record<string, string> = { authorization: `Bearer ${keys[role]}` };
      if (method !== 'GET' && options.idempotencyKey !== null) {
        headers['idempotency-key'] = options.idempotencyKey ?? `test-${randomUUID()}`;
      }
      if (options.contentType) headers['content-type'] = options.contentType;
      const res = await app.inject({
        method: method as 'GET',
        url,
        headers,
        ...(options.body !== undefined
          ? { payload: options.body as Record<string, unknown> | string }
          : {}),
      });
      const contentType = String(res.headers['content-type'] ?? 'application/json');
      const json = contentType.startsWith('application/json');
      const body = !res.body ? ({} as T) : json ? res.json<T>() : (res.body as T);
      const problems = validateResponse(method, url, res.statusCode, body, contentType);
      if (problems.length) {
        throw new Error(
          `${method} ${url} → ${res.statusCode} violates openapi.yaml:\n  ${problems.join('\n  ')}\nbody: ${res.body}${serverError(lines)}`,
        );
      }
      return { status: res.statusCode, body, headers: res.headers };
    },
    async close() {
      await app.close();
      await db.drop();
      await rm(blobDir, { recursive: true, force: true });
      await rm(secretsDir, { recursive: true, force: true });
    },
  };
}
