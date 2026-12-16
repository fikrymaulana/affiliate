import { z } from 'zod';
import { ConfigError } from './index.js';

const WebEnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  WEB_HOST: z.string().min(1).default('127.0.0.1'),
  WEB_PORT: z.coerce.number().int().min(1).max(65_535).default(3001),
  /** The API as the dashboard server reaches it (not the browser): no trailing /v1. */
  WEB_API_URL: z.url().default('http://127.0.0.1:3000'),
  /** Encrypts the session cookie; at least 32 characters. Required in production. */
  WEB_SESSION_SECRET: z.string().min(32).optional(),
  /** Secure, `__Host-` cookie. Defaults to on in production; turn off only for plain-http dev. */
  WEB_SECURE_COOKIE: z.enum(['true', 'false']).optional(),
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(5).default(0),
});

export interface WebConfig {
  nodeEnv: 'development' | 'test' | 'production';
  logLevel: z.infer<typeof WebEnvSchema>['LOG_LEVEL'];
  host: string;
  port: number;
  apiUrl: string;
  sessionSecret: string | undefined;
  secureCookie: boolean;
  trustProxyHops: number;
}

/**
 * Configuration for the dashboard server. It is deliberately separate from `loadConfig`: the
 * dashboard reaches data only through the API, so it never receives database or Redis secrets.
 */
export function loadWebConfig(env: NodeJS.ProcessEnv = process.env): WebConfig {
  const parsed = WebEnvSchema.safeParse(env);
  if (!parsed.success) {
    throw new ConfigError(
      parsed.error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`),
    );
  }
  const e = parsed.data;
  if (!e.WEB_SESSION_SECRET && e.NODE_ENV === 'production') {
    throw new ConfigError(['WEB_SESSION_SECRET: required in production']);
  }
  return {
    nodeEnv: e.NODE_ENV,
    logLevel: e.LOG_LEVEL,
    host: e.WEB_HOST,
    port: e.WEB_PORT,
    apiUrl: e.WEB_API_URL.replace(/\/+$/, ''),
    sessionSecret: e.WEB_SESSION_SECRET,
    secureCookie:
      e.WEB_SECURE_COOKIE === undefined
        ? e.NODE_ENV === 'production'
        : e.WEB_SECURE_COOKIE === 'true',
    trustProxyHops: e.TRUST_PROXY_HOPS,
  };
}

/** Web configuration safe to log. */
export function describeWebConfig(config: WebConfig): Record<string, unknown> {
  return { ...config, sessionSecret: config.sessionSecret ? '[REDACTED]' : undefined };
}
