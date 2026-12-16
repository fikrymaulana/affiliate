import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { ErrorBody, Health } from '@autopilot/contracts';
import { AppError } from '@autopilot/observability';
import { buildApp } from '../src/app.js';
import {
  captureLogger,
  fakeStore,
  OWNER_KEY,
  REVIEWER_KEY,
  REVOKED_KEY,
  testApp,
} from './helpers.js';

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

const testRoutes = (v1: FastifyInstance) => {
  v1.get('/owner-only', { config: { roles: ['owner'] } }, (request) => ({
    principal: request.principal?.name,
  }));
  v1.get('/boom', { config: { roles: ['owner'] } }, () => {
    throw new Error('connection to db-host failed with password hunter2');
  });
  v1.get('/conflict', { config: { roles: ['owner'] } }, () => {
    throw new AppError('IDEMPOTENCY_CONFLICT', 'Key reused with a different body.', {
      statusCode: 409,
    });
  });
  v1.post('/echo', { config: { roles: ['owner'] } }, (request) => request.body);
};

describe('GET /v1/health', () => {
  it('is public and reports ok', async () => {
    ({ app } = await testApp());
    const res = await app.inject({ method: 'GET', url: '/v1/health' });
    expect(res.statusCode).toBe(200);
    const body = Health.parse(res.json());
    expect(body).toMatchObject({ status: 'ok', checks: { database: 'ok', redis: 'ok' } });
  });

  it('returns 503 degraded when a dependency is down', async () => {
    ({ app } = await testApp({
      health: { database: () => Promise.reject(new Error('down')), redis: () => Promise.resolve() },
    }));
    const res = await app.inject({ method: 'GET', url: '/v1/health' });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({
      status: 'degraded',
      checks: { database: 'down', redis: 'ok' },
    });
  });
});

describe('request IDs', () => {
  it('generates one when absent and returns it', async () => {
    ({ app } = await testApp());
    const res = await app.inject({ method: 'GET', url: '/v1/health' });
    expect(res.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('propagates a safe caller-supplied ID', async () => {
    ({ app } = await testApp());
    const res = await app.inject({
      method: 'GET',
      url: '/v1/health',
      headers: { 'x-request-id': 'n8n-run-12345' },
    });
    expect(res.headers['x-request-id']).toBe('n8n-run-12345');
  });

  it('replaces an unsafe caller-supplied ID', async () => {
    ({ app } = await testApp());
    const res = await app.inject({
      method: 'GET',
      url: '/v1/health',
      headers: { 'x-request-id': 'bad id\nwith newline' },
    });
    expect(res.headers['x-request-id']).not.toContain('bad');
  });
});

describe('authentication and roles', () => {
  it.each([
    ['no header', undefined],
    ['wrong scheme', 'Basic abc'],
    ['unknown key', 'Bearer nope'],
    ['revoked key', `Bearer ${REVOKED_KEY}`],
  ])('rejects %s with 401', async (_label, authorization) => {
    ({ app } = await testApp({ routes: testRoutes }));
    const res = await app.inject({
      method: 'GET',
      url: '/v1/owner-only',
      headers: authorization ? { authorization } : {},
    });
    expect(res.statusCode).toBe(401);
    expect(res.headers['www-authenticate']).toBe('Bearer');
    expect(ErrorBody.parse(res.json()).code).toBe('UNAUTHENTICATED');
  });

  it('rejects a role that is not allowed with 403', async () => {
    ({ app } = await testApp({ routes: testRoutes }));
    const res = await app.inject({
      method: 'GET',
      url: '/v1/owner-only',
      headers: { authorization: `Bearer ${REVIEWER_KEY}` },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ code: 'FORBIDDEN', retryable: false });
  });

  it('allows a permitted role and exposes the principal', async () => {
    ({ app } = await testApp({ routes: testRoutes }));
    const res = await app.inject({
      method: 'GET',
      url: '/v1/owner-only',
      headers: { authorization: `Bearer ${OWNER_KEY}` },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ principal: 'owner' });
  });

  it('refuses to start when a route declares neither public nor roles', async () => {
    const { logger } = captureLogger();
    await expect(
      buildApp({
        logger,
        apiClients: fakeStore(),
        health: { database: () => Promise.resolve(), redis: () => Promise.resolve() },
        routes: (v1) => {
          v1.get('/unguarded', () => 'oops');
        },
      }),
    ).rejects.toThrow(/must declare config.public or config.roles/);
  });
});

describe('error handling', () => {
  const owner = { authorization: `Bearer ${OWNER_KEY}` };

  it('maps AppError to its status and code', async () => {
    ({ app } = await testApp({ routes: testRoutes }));
    const res = await app.inject({ method: 'GET', url: '/v1/conflict', headers: owner });
    expect(res.statusCode).toBe(409);
    const body = ErrorBody.parse(res.json());
    expect(body).toMatchObject({ code: 'IDEMPOTENCY_CONFLICT', retryable: false });
    expect(body.correlationId).toBe(res.headers['x-request-id']);
  });

  it('hides unexpected error details from the client', async () => {
    ({ app } = await testApp({ routes: testRoutes }));
    const res = await app.inject({ method: 'GET', url: '/v1/boom', headers: owner });
    expect(res.statusCode).toBe(500);
    expect(res.json()).toMatchObject({
      code: 'INTERNAL_ERROR',
      message: 'An unexpected error occurred.',
    });
    expect(res.body).not.toContain('hunter2');
  });

  it('reports malformed JSON as a 400 in the Error shape', async () => {
    ({ app } = await testApp({ routes: testRoutes }));
    const res = await app.inject({
      method: 'POST',
      url: '/v1/echo',
      headers: { ...owner, 'content-type': 'application/json' },
      payload: '{"broken":',
    });
    expect(res.statusCode).toBe(400);
    expect(ErrorBody.parse(res.json()).code).toBe('BAD_REQUEST');
  });

  it('returns 404 in the Error shape for unknown authenticated routes', async () => {
    ({ app } = await testApp());
    const res = await app.inject({ method: 'GET', url: '/v1/nope', headers: owner });
    expect(res.statusCode).toBe(404);
    expect(ErrorBody.parse(res.json()).code).toBe('NOT_FOUND');
  });
});

describe('logging', () => {
  it('never writes the API key to the log', async () => {
    let lines: string[];
    ({ app, lines } = await testApp({ routes: testRoutes }));
    await app.inject({
      method: 'GET',
      url: '/v1/owner-only',
      headers: { authorization: `Bearer ${OWNER_KEY}` },
    });
    await app.inject({
      method: 'GET',
      url: '/v1/owner-only',
      headers: { authorization: `Bearer ${REVIEWER_KEY}` },
    });
    expect(lines.length).toBeGreaterThan(0);
    const all = lines.join('');
    expect(all).not.toContain(OWNER_KEY);
    expect(all).not.toContain(REVIEWER_KEY);
  });

  it('tags request logs with the correlation ID', async () => {
    let lines: string[];
    ({ app, lines } = await testApp());
    await app.inject({
      method: 'GET',
      url: '/v1/health',
      headers: { 'x-request-id': 'trace-abc-123' },
    });
    expect(lines.some((line) => line.includes('"correlationId":"trace-abc-123"'))).toBe(true);
  });
});
