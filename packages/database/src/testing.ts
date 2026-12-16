import { randomBytes } from 'node:crypto';
import { loadConfig, loadDotEnv, type AppConfig } from '@autopilot/config';
import { defaultMigrationsDir } from './index.js';
import { runMigrations } from './migrator.js';
import { createPool, type Pool } from './pool.js';

export interface TestDatabase {
  name: string;
  pool: Pool;
  config: AppConfig;
  drop(): Promise<void>;
}

/**
 * Creates an isolated, uniquely named database on the local Postgres (from .env) for one
 * integration test file, optionally migrated. Requires `podman compose up -d`.
 */
export async function createTestDatabase(options: { migrate?: boolean } = {}): Promise<TestDatabase> {
  loadDotEnv();
  const config = loadConfig();
  const name = `aa_test_${randomBytes(6).toString('hex')}`;
  const admin = createPool(config.postgres, { database: 'postgres', max: 1 });
  try {
    await admin.query(`CREATE DATABASE ${name}`);
  } finally {
    await admin.end();
  }
  const pool = createPool(config.postgres, { database: name, max: 5 });
  if (options.migrate) await runMigrations(pool, defaultMigrationsDir());
  return {
    name,
    pool,
    config: { ...config, postgres: { ...config.postgres, database: name } },
    async drop() {
      await pool.end();
      const cleanup = createPool(config.postgres, { database: 'postgres', max: 1 });
      try {
        await cleanup.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      } finally {
        await cleanup.end();
      }
    },
  };
}
