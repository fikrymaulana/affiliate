import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { tmpdir } from 'node:os';
import { createPool } from '@autopilot/database';
import { LocalFsBlobStore } from '@autopilot/storage';
import { buildApp } from '../src/app.js';
import { captureLogger, fakeStore } from './helpers.js';
import { operations } from './spec.js';

/** Spec operations whose behaviour belongs to a later phase, with the phase that adds them. */
const DEFERRED: Record<string, string> = {};

const toSpecPath = (url: string) => url.replace(/:([A-Za-z]+)/g, '{$1}');

describe('registered routes match openapi.yaml', () => {
  let app: FastifyInstance;
  // The pool connects lazily; registering routes never queries the database.
  const pool = createPool({ host: '127.0.0.1', port: 1, database: 'x', user: 'x', password: 'x' });

  beforeAll(async () => {
    app = await buildApp({
      logger: captureLogger().logger,
      apiClients: fakeStore(),
      health: { database: () => Promise.resolve(), redis: () => Promise.resolve() },
      domain: {
        pool,
        settings: {
          blobs: new LocalFsBlobStore(tmpdir()),
          reportLinks: {
            secret: 'test-report-link-secret-0123456789abcdef',
            baseUrl: 'http://localhost:3000',
          },
          publishing: {
            production: false,
            environmentMode: 'disabled' as const,
            dailyCap: 3,
            resolveProvider: () => null,
          },
        },
      },
    });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
    await pool.end();
  });

  it('registers every implemented route under its spec path with the spec roles', () => {
    expect(app.registeredRoutes.length).toBeGreaterThan(40);
    for (const route of app.registeredRoutes) {
      const op = operations.find(
        (o) => o.method === route.method && o.path === toSpecPath(route.url),
      );
      expect(op, `${route.method} ${route.url} is not in openapi.yaml`).toBeDefined();
      expect([...route.roles].sort(), `${route.method} ${route.url} roles`).toEqual(
        [...(op?.roles ?? [])].sort(),
      );
    }
  });

  it('implements every spec operation except the documented deferrals', () => {
    const implemented = new Set(
      app.registeredRoutes.map((r) => `${r.method} ${toSpecPath(r.url)}`),
    );
    implemented.add('GET /health');
    implemented.add('GET /report-views/{reportId}');
    // Raw routes (non-JSON or authentication responses), covered by their own tests.
    implemented.add('GET /videos/{videoId}/file');
    implemented.add('GET /creative/assets/{assetId}/file');
    implemented.add('POST /sessions');
    implemented.add('DELETE /sessions/current');
    const missing = operations
      .map((op) => `${op.method} ${op.path}`)
      .filter((key) => !implemented.has(key) && !(key in DEFERRED));
    expect(missing).toEqual([]);
  });

  it('does not list implemented operations as deferred', () => {
    const implemented = new Set(
      app.registeredRoutes.map((r) => `${r.method} ${toSpecPath(r.url)}`),
    );
    expect(Object.keys(DEFERRED).filter((key) => implemented.has(key))).toEqual([]);
  });

  it('documents rate limiting (429) on every operation except /health', () => {
    const missing = operations
      .filter((op) => op.path !== '/health' && !op.responses['429'])
      .map((op) => `${op.method} ${op.path}`);
    expect(missing).toEqual([]);
  });

  it('never lets operator_agent write', () => {
    const writes = app.registeredRoutes.filter((r) => r.method !== 'GET');
    expect(writes.filter((r) => r.roles.includes('operator_agent'))).toEqual([]);
  });
});
