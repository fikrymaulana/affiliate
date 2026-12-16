import { Writable } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import type { ApiClient, ApiClientStore } from '@autopilot/database';
import { createLogger, type Logger } from '@autopilot/observability';
import { buildApp, type AppDependencies } from '../src/app.js';

export function captureLogger(): { lines: string[]; logger: Logger } {
  const lines: string[] = [];
  const destination = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      lines.push(chunk.toString());
      callback();
    },
  });
  return { lines, logger: createLogger({ service: 'api-test', level: 'trace', destination }) };
}

/** In-memory key store: maps a full key string to a client. */
export class FakeApiClientStore implements ApiClientStore {
  private readonly keys: Record<string, ApiClient>;

  constructor(keys: Record<string, ApiClient>) {
    this.keys = keys;
  }
  authenticate(key: string): Promise<ApiClient | null> {
    const client = this.keys[key];
    return Promise.resolve(client?.status === 'active' ? client : null);
  }
}

export const OWNER_KEY = 'owner-test-key';
export const REVIEWER_KEY = 'reviewer-test-key';
export const REVOKED_KEY = 'revoked-test-key';

export function fakeStore(): FakeApiClientStore {
  return new FakeApiClientStore({
    [OWNER_KEY]: {
      id: '00000000-0000-0000-0000-000000000001',
      name: 'owner',
      role: 'owner',
      status: 'active',
    },
    [REVIEWER_KEY]: {
      id: '00000000-0000-0000-0000-000000000002',
      name: 'reviewer',
      role: 'reviewer',
      status: 'active',
    },
    [REVOKED_KEY]: {
      id: '00000000-0000-0000-0000-000000000003',
      name: 'old',
      role: 'owner',
      status: 'revoked',
    },
  });
}

export async function testApp(overrides: Partial<AppDependencies> = {}) {
  const { lines, logger } = captureLogger();
  const app: FastifyInstance = await buildApp({
    logger,
    apiClients: fakeStore(),
    health: { database: () => Promise.resolve(), redis: () => Promise.resolve() },
    ...overrides,
  });
  await app.ready();
  return { app, lines };
}
