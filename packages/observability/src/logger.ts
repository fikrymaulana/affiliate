import { pino, type DestinationStream, type Logger } from 'pino';

export type { Logger };

const SECRET_KEYS = [
  'password',
  'passwd',
  'secret',
  'token',
  'accessToken',
  'access_token',
  'refreshToken',
  'refresh_token',
  'apiKey',
  'api_key',
  'key_hash',
  'keyHash',
  'authorization',
  'cookie',
  'clientSecret',
  'client_secret',
  'connectionString',
];

/**
 * Pino redaction paths. Covers HTTP headers plus secret-named keys at the top level and up to
 * three levels deep, which is where request/response/error payloads put them.
 */
export const REDACT_PATHS: string[] = [
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["x-api-key"]',
  'res.headers["set-cookie"]',
  'headers.authorization',
  'headers.cookie',
  ...SECRET_KEYS.flatMap((key) => [key, `*.${key}`, `*.*.${key}`, `*.*.*.${key}`]),
];

export interface LoggerOptions {
  level?: string;
  service: string;
  destination?: DestinationStream;
}

/** Query parameters that carry credentials (signed report links, OAuth callbacks). */
const SECRET_QUERY =
  /([?&](?:sig|signature|token|access_token|refresh_token|code|key|api_key|apikey)=)[^&#]*/gi;

/** A URL safe to log: credential-bearing query values are replaced. */
export function redactUrl(url: string): string {
  return url.replace(SECRET_QUERY, '$1[REDACTED]');
}

interface RequestLike {
  method?: string;
  url?: string;
  host?: string;
  ip?: string;
  hostname?: string;
  socket?: { remoteAddress?: string; remotePort?: number };
}

/** Request serializer: method, redacted URL and client address; never headers or body. */
function serializeRequest(req: RequestLike) {
  return {
    method: req.method,
    url: req.url === undefined ? undefined : redactUrl(req.url),
    host: req.host ?? req.hostname,
    remoteAddress: req.ip ?? req.socket?.remoteAddress,
    remotePort: req.socket?.remotePort,
  };
}

/** Structured JSON logger with secret redaction. Every line carries `service`. */
export function createLogger(options: LoggerOptions): Logger {
  return pino(
    {
      level: options.level ?? 'info',
      base: { service: options.service },
      timestamp: pino.stdTimeFunctions.isoTime,
      redact: { paths: REDACT_PATHS, censor: '[REDACTED]' },
      serializers: { req: serializeRequest },
      formatters: { level: (label) => ({ level: label }) },
    },
    options.destination,
  );
}
