import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { tmpdir } from 'node:os';
import { createPool } from '@autopilot/database';
import { LocalFsBlobStore } from '@autopilot/storage';
import { buildApp } from '../src/app.js';
import { captureLogger, fakeStore } from './helpers.js';
import { operations } from './spec.js';

/** Spec operations whose behaviour belongs to a later phase, with the phase that adds them. */
const DEFERRED: Record<string, string> = {
  'POST /products/{productId}/score': 'Phase 4 (scoring)',
  'POST /campaigns/{campaignId}/plan': 'Phase 4 (planning)',
  'GET /jobs/{jobId}': 'Phase 4 (job status)',
  'POST /content/{contentId}/render': 'Phase 5 (rendering)',
  'POST /content/{contentId}/compliance': 'Phase 5 (compliance engine)',
  'POST /publications/{publicationId}/execute': 'Phase 6 (publishing gate)',
  'POST /publications/{publicationId}/reconcile': 'Phase 6 (reconciliation)',
  'POST /publications/{publicationId}/creator-action': 'Phase 6 (draft workflow)',
  'GET /analytics/summary': 'Phase 6 (derived metrics)',
  'POST /reports': 'Phase 7 (report generation)',
};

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
        settings: { catalog: { freshnessHours: 72 }, blobs: new LocalFsBlobStore(tmpdir()) },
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

  it('never lets operator_agent write', () => {
    const writes = app.registeredRoutes.filter((r) => r.method !== 'GET');
    expect(writes.filter((r) => r.roles.includes('operator_agent'))).toEqual([]);
  });
});
