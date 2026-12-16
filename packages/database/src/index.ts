import { join } from 'node:path';
import { findRepoRoot } from '@autopilot/config';

export { createPool, pingDatabase } from './pool.js';
export type { Pool, PoolClient, PoolOptions } from './pool.js';
export {
  migrationBody,
  migrationStatus,
  MigrationError,
  readMigrations,
  runMigrations,
} from './migrator.js';
export type { MigrationFile, MigrationStatus } from './migrator.js';
export {
  decodeCursor,
  encodeCursor,
  keyset,
  sortKey,
  SqlFilter,
  toPage,
  withTransaction,
} from './sql.js';
export type { KeysetOptions, KeysetRow, Page, PageRequest, Queryable, TransactionSource } from './sql.js';
export { combineSwitches, getEffectiveSwitches } from './control-switches.js';
export type { EffectiveSwitches, SwitchRow, SwitchScope } from './control-switches.js';
export {
  generateApiKey,
  hashSecret,
  parseApiKey,
  PgApiClientStore,
  secretMatches,
} from './api-clients.js';
export type { ApiClient, ApiClientRole, ApiClientStore, ParsedApiKey } from './api-clients.js';
export {
  checkPasswordPolicy,
  hashPassword,
  MIN_PASSWORD_LENGTH,
  normalizeUsername,
  PasswordPolicyError,
  PgDashboardUserStore,
  SESSION_TTL_MS,
  validUsername,
  verifyPassword,
} from './dashboard-users.js';
export type { DashboardRole, DashboardSession, DashboardUser } from './dashboard-users.js';

/** `MIGRATIONS_DIR` if set (container images), else `<repo>/database/migrations`. */
export function defaultMigrationsDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.MIGRATIONS_DIR ?? join(findRepoRoot(), 'database', 'migrations');
}
