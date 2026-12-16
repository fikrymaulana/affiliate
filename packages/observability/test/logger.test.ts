import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { createLogger } from '../src/index.js';

function capture() {
  const lines: string[] = [];
  const destination = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      lines.push(chunk.toString());
      callback();
    },
  });
  return { lines, logger: createLogger({ service: 'test', level: 'trace', destination }) };
}

describe('createLogger redaction', () => {
  const secret = 'sk_live_9f8e7d6c5b4a';

  it.each([
    ['authorization header', { req: { headers: { authorization: `Bearer ${secret}` } } }],
    ['cookie header', { req: { headers: { cookie: `session=${secret}` } } }],
    ['top-level password', { password: secret }],
    ['nested token', { provider: { accessToken: secret } }],
    ['deeply nested secret', { a: { b: { client_secret: secret } } }],
    ['three levels deep', { a: { b: { c: { refresh_token: secret } } } }],
    ['api key hash', { client: { key_hash: secret } }],
    ['connection string', { db: { connectionString: `postgres://u:${secret}@h/db` } }],
  ])('redacts %s', (_label, payload) => {
    const { lines, logger } = capture();
    logger.info(payload, 'event');
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain(secret);
    expect(lines[0]).toContain('[REDACTED]');
  });

  it('emits structured JSON with service and ISO timestamp', () => {
    const { lines, logger } = capture();
    logger.info({ traceId: 't-1' }, 'hello');
    const entry = JSON.parse(lines[0] ?? '{}') as Record<string, unknown>;
    expect(entry).toMatchObject({ level: 'info', service: 'test', traceId: 't-1', msg: 'hello' });
    expect(typeof entry.time).toBe('string');
  });
});
