import { describe, expect, it } from 'vitest';
import { ConfigError, describeConfig, loadConfig } from '../src/index.js';

const base = { POSTGRES_PASSWORD: 'pg-secret-value', REDIS_PASSWORD: 'redis-secret-value' };

describe('loadConfig', () => {
  it('applies safe defaults', () => {
    const config = loadConfig(base);
    expect(config.publishMode).toBe('disabled');
    expect(config.api).toEqual({ host: '127.0.0.1', port: 3000 });
    expect(config.postgres).toMatchObject({
      host: 'localhost',
      port: 5432,
      database: 'affiliate_autopilot',
    });
  });

  it('coerces numeric ports', () => {
    expect(loadConfig({ ...base, API_PORT: '8080' }).api.port).toBe(8080);
  });

  it('rejects missing secrets without echoing other values', () => {
    let error: unknown;
    try {
      loadConfig({ REDIS_PASSWORD: 'redis-secret-value', PUBLISH_MODE: 'everything' });
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(ConfigError);
    const message = (error as ConfigError).message;
    expect(message).toContain('POSTGRES_PASSWORD');
    expect(message).toContain('PUBLISH_MODE');
    expect(message).not.toContain('redis-secret-value');
    expect(message).not.toContain('everything');
  });

  it('rejects an unknown publish mode', () => {
    expect(() => loadConfig({ ...base, PUBLISH_MODE: 'auto' })).toThrow(ConfigError);
  });
});

describe('describeConfig', () => {
  it('redacts every credential', () => {
    const text = JSON.stringify(describeConfig(loadConfig(base)));
    expect(text).not.toContain('pg-secret-value');
    expect(text).not.toContain('redis-secret-value');
    expect(text).toContain('[REDACTED]');
  });
});

describe('provider settings', () => {
  it('enables mock providers by default outside production only', () => {
    expect(loadConfig({ ...base, NODE_ENV: 'development' }).mockProviders).toBe(true);
    expect(loadConfig({ ...base, NODE_ENV: 'production', DATA_DIR: '/data' }).mockProviders).toBe(
      false,
    );
  });

  it('refuses mock providers in production', () => {
    expect(() =>
      loadConfig({ ...base, NODE_ENV: 'production', MOCK_PROVIDERS: 'true', DATA_DIR: '/data' }),
    ).toThrow(/must not be enabled in production/);
  });

  it('redacts the secrets key', () => {
    const text = JSON.stringify(
      describeConfig(loadConfig({ ...base, SECRETS_ENCRYPTION_KEY: 'k'.repeat(64) })),
    );
    expect(text).not.toContain('k'.repeat(64));
  });
});
