import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { createLogger, redactUrl } from '../src/index.js';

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
    ['authorization header', { headers: { authorization: `Bearer ${secret}` } }],
    ['cookie header', { headers: { cookie: `session=${secret}` } }],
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

  it('logs requests as method, redacted URL and address only, never headers', () => {
    const { lines, logger } = capture();
    logger.info(
      {
        req: {
          method: 'GET',
          url: `/v1/report-views/r1?exp=1&sig=${secret}`,
          ip: '10.0.0.7',
          headers: { authorization: `Bearer ${secret}` },
        },
      },
      'incoming request',
    );
    expect(lines[0]).not.toContain(secret);
    expect(JSON.parse(lines[0] ?? '{}')).toMatchObject({
      req: {
        method: 'GET',
        url: '/v1/report-views/r1?exp=1&sig=[REDACTED]',
        remoteAddress: '10.0.0.7',
      },
    });
  });

  it('emits structured JSON with service and ISO timestamp', () => {
    const { lines, logger } = capture();
    logger.info({ traceId: 't-1' }, 'hello');
    const entry = JSON.parse(lines[0] ?? '{}') as Record<string, unknown>;
    expect(entry).toMatchObject({ level: 'info', service: 'test', traceId: 't-1', msg: 'hello' });
    expect(typeof entry.time).toBe('string');
  });
});

describe('redactUrl', () => {
  it('hides credential query values and keeps everything else', () => {
    expect(redactUrl('/v1/report-views/abc?exp=1765000000&sig=SECRETsig_-1')).toBe(
      '/v1/report-views/abc?exp=1765000000&sig=[REDACTED]',
    );
    expect(redactUrl('/cb?code=xyz&state=ok&access_token=t1#frag')).toBe(
      '/cb?code=[REDACTED]&state=ok&access_token=[REDACTED]#frag',
    );
    expect(redactUrl('/v1/products?market=ID&limit=5')).toBe('/v1/products?market=ID&limit=5');
  });
});
