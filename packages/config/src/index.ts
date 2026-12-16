import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { z } from 'zod';

const port = z.coerce.number().int().min(1).max(65_535);

const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),

  API_HOST: z.string().min(1).default('127.0.0.1'),
  API_PORT: port.default(3000),

  POSTGRES_HOST: z.string().min(1).default('localhost'),
  POSTGRES_PORT: port.default(5432),
  POSTGRES_DB: z.string().min(1).default('affiliate_autopilot'),
  POSTGRES_USER: z.string().min(1).default('affiliate'),
  POSTGRES_PASSWORD: z.string().min(1),

  REDIS_HOST: z.string().min(1).default('localhost'),
  REDIS_PORT: port.default(6379),
  REDIS_PASSWORD: z.string().min(1),

  PUBLISH_MODE: z.enum(['disabled', 'draft', 'direct']).default('disabled'),
  /** Products fetched per pull provider per discovery run. */
  DISCOVERY_MAX_PRODUCTS: z.coerce.number().int().min(1).max(1000).default(100),
  /** Safety cap on publications submitted per account per 24 h (not a posting target). */
  PUBLISH_DAILY_CAP: z.coerce.number().int().min(1).max(50).default(3),
  FFMPEG_PATH: z.string().min(1).default('ffmpeg'),
  FFPROBE_PATH: z.string().min(1).default('ffprobe'),
  /** Comma-separated font files for rendered cards; default: installed system fonts. */
  RENDER_FONT_FILES: z.string().min(1).optional(),
  /** Local evidence and secret storage. Defaults to <repo>/.data. */
  DATA_DIR: z.string().min(1).optional(),
  /** Mock providers; default on outside production. Refused in production. */
  MOCK_PROVIDERS: z.enum(['true', 'false']).optional(),
  /** 32-byte key (hex or base64) for the encrypted secret store; needed once OAuth tokens exist. */
  SECRETS_ENCRYPTION_KEY: z.string().min(1).optional(),
  /** HMAC key for signed report links; at least 32 characters. Required in production. */
  REPORT_LINK_SECRET: z.string().min(32).optional(),
  /** Base URL that signed report links point at (as reached by the browser opening them). */
  PUBLIC_BASE_URL: z.url().optional(),
  /** API rate limits per minute (per client for reads/writes; per IP for public pages and failed auth). */
  RATE_LIMIT_READS_PER_MINUTE: z.coerce.number().int().min(1).default(600),
  RATE_LIMIT_WRITES_PER_MINUTE: z.coerce.number().int().min(1).default(120),
  RATE_LIMIT_PUBLIC_PER_MINUTE: z.coerce.number().int().min(1).default(60),
  RATE_LIMIT_AUTH_FAILURES_PER_MINUTE: z.coerce.number().int().min(1).default(20),
  /** Number of reverse-proxy hops to trust for the client IP (0 = none, the default). */
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(5).default(0),
  /** 32-byte key (hex or base64) that encrypts backups. Keep a copy outside the backed-up host. */
  BACKUP_ENCRYPTION_KEY: z.string().min(1).optional(),
  /** Where backups are written. Defaults to <repo>/.backups. */
  BACKUP_DIR: z.string().min(1).optional(),
  /** Postgres container whose pg_dump/pg_restore match the server version. */
  BACKUP_PG_CONTAINER: z.string().min(1).default('affiliate-postgres'),
  CONTAINER_CLI: z.enum(['podman', 'docker']).default('podman'),
  /** Runs processed at once per worker process. Renders are CPU-heavy: keep at most 2 per host. */
  /** Claude API key for the Creative Studio writer. Without it the studio can't write in production. */
  ANTHROPIC_API_KEY: z.preprocess((v) => (v === '' ? undefined : v), z.string().min(1).optional()),
  CREATIVE_MODEL: z
    .string()
    .regex(/^claude-[a-z0-9-]+$/)
    .default('claude-opus-5-5'),
  CREATIVE_EFFORT: z.enum(['low', 'medium', 'high']).default('medium'),
  /** Monthly cap on metered AI writing costs, in USD. Requests are refused once it is reached. */
  AI_MONTHLY_BUDGET_USD: z.coerce.number().min(0).max(10_000).default(10),
  WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(8).default(1),
});

export type PublishMode = z.infer<typeof EnvSchema>['PUBLISH_MODE'];

export interface PostgresConfig {
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
}

export interface RedisConfig {
  host: string;
  port: number;
  password: string;
}

export interface AppConfig {
  nodeEnv: 'development' | 'test' | 'production';
  logLevel: z.infer<typeof EnvSchema>['LOG_LEVEL'];
  api: { host: string; port: number };
  postgres: PostgresConfig;
  redis: RedisConfig;
  publishMode: PublishMode;
  dataDir: string;
  discoveryMaxProducts: number;
  publishDailyCap: number;
  media: { ffmpegPath: string; ffprobePath: string; fontFiles: string[] | undefined };
  mockProviders: boolean;
  secretsEncryptionKey: string | undefined;
  reportLinks: { secret: string | undefined; baseUrl: string };
  rateLimits: {
    readsPerMinute: number;
    writesPerMinute: number;
    publicPerMinute: number;
    authFailuresPerMinute: number;
  };
  trustProxyHops: number;
  workerConcurrency: number;
  creative: {
    anthropicApiKey: string | undefined;
    model: string;
    effort: 'low' | 'medium' | 'high';
    monthlyBudgetUsd: number;
  };
  backup: {
    encryptionKey: string | undefined;
    dir: string;
    pgContainer: string;
    containerCli: 'podman' | 'docker';
  };
}

export class ConfigError extends Error {
  readonly issues: string[];

  constructor(issues: string[]) {
    super(`Invalid configuration:\n  - ${issues.join('\n  - ')}`);
    this.name = 'ConfigError';
    this.issues = issues;
  }
}

/**
 * Parses configuration from an environment map. Error messages name the offending
 * variable but never echo its value, so a misconfigured secret is not printed.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    throw new ConfigError(
      parsed.error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`),
    );
  }
  const e = parsed.data;
  const mockProviders =
    e.MOCK_PROVIDERS === undefined ? e.NODE_ENV !== 'production' : e.MOCK_PROVIDERS === 'true';
  if (mockProviders && e.NODE_ENV === 'production') {
    throw new ConfigError(['MOCK_PROVIDERS: mock providers must not be enabled in production']);
  }
  if (!e.REPORT_LINK_SECRET && e.NODE_ENV === 'production') {
    throw new ConfigError(['REPORT_LINK_SECRET: required in production']);
  }
  return {
    nodeEnv: e.NODE_ENV,
    logLevel: e.LOG_LEVEL,
    api: { host: e.API_HOST, port: e.API_PORT },
    postgres: {
      host: e.POSTGRES_HOST,
      port: e.POSTGRES_PORT,
      database: e.POSTGRES_DB,
      user: e.POSTGRES_USER,
      password: e.POSTGRES_PASSWORD,
    },
    redis: { host: e.REDIS_HOST, port: e.REDIS_PORT, password: e.REDIS_PASSWORD },
    publishMode: e.PUBLISH_MODE,
    dataDir: e.DATA_DIR ?? join(findRepoRoot(), '.data'),
    mockProviders,
    discoveryMaxProducts: e.DISCOVERY_MAX_PRODUCTS,
    publishDailyCap: e.PUBLISH_DAILY_CAP,
    media: {
      ffmpegPath: e.FFMPEG_PATH,
      ffprobePath: e.FFPROBE_PATH,
      fontFiles: e.RENDER_FONT_FILES?.split(',')
        .map((f) => f.trim())
        .filter(Boolean),
    },
    secretsEncryptionKey: e.SECRETS_ENCRYPTION_KEY,
    reportLinks: {
      secret: e.REPORT_LINK_SECRET,
      baseUrl: (e.PUBLIC_BASE_URL ?? `http://localhost:${e.API_PORT}`).replace(/\/+$/, ''),
    },
    rateLimits: {
      readsPerMinute: e.RATE_LIMIT_READS_PER_MINUTE,
      writesPerMinute: e.RATE_LIMIT_WRITES_PER_MINUTE,
      publicPerMinute: e.RATE_LIMIT_PUBLIC_PER_MINUTE,
      authFailuresPerMinute: e.RATE_LIMIT_AUTH_FAILURES_PER_MINUTE,
    },
    trustProxyHops: e.TRUST_PROXY_HOPS,
    workerConcurrency: e.WORKER_CONCURRENCY,
    creative: {
      anthropicApiKey: e.ANTHROPIC_API_KEY,
      model: e.CREATIVE_MODEL,
      effort: e.CREATIVE_EFFORT,
      monthlyBudgetUsd: e.AI_MONTHLY_BUDGET_USD,
    },
    backup: {
      encryptionKey: e.BACKUP_ENCRYPTION_KEY,
      dir: e.BACKUP_DIR ?? join(findRepoRoot(), '.backups'),
      pgContainer: e.BACKUP_PG_CONTAINER,
      containerCli: e.CONTAINER_CLI,
    },
  };
}

/** Configuration safe to log: every credential is replaced. */
export function describeConfig(config: AppConfig): Record<string, unknown> {
  return {
    ...config,
    postgres: { ...config.postgres, password: '[REDACTED]' },
    redis: { ...config.redis, password: '[REDACTED]' },
    secretsEncryptionKey: config.secretsEncryptionKey ? '[REDACTED]' : undefined,
    reportLinks: {
      ...config.reportLinks,
      secret: config.reportLinks.secret ? '[REDACTED]' : undefined,
    },
    backup: {
      ...config.backup,
      encryptionKey: config.backup.encryptionKey ? '[REDACTED]' : undefined,
    },
    creative: {
      ...config.creative,
      anthropicApiKey: config.creative.anthropicApiKey ? '[REDACTED]' : undefined,
    },
  };
}

/** Walks up from `start` to the directory containing pnpm-workspace.yaml. */
export function findRepoRoot(start: string = process.cwd()): string {
  let dir = resolve(start);
  for (;;) {
    if (existsSync(join(dir, 'pnpm-workspace.yaml'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) throw new Error(`pnpm-workspace.yaml not found above ${start}`);
    dir = parent;
  }
}

/**
 * Loads the repository `.env` into process.env for local development. Variables already set
 * in the environment win. Does nothing in production, where configuration is injected.
 */
export function loadDotEnv(env: NodeJS.ProcessEnv = process.env): void {
  if (env.NODE_ENV === 'production') return;
  let root: string;
  try {
    root = findRepoRoot();
  } catch {
    return;
  }
  const file = join(root, '.env');
  if (existsSync(file)) process.loadEnvFile(file);
}

export { describeWebConfig, loadWebConfig } from './web.js';
export type { WebConfig } from './web.js';
