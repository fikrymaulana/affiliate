import pg from 'pg';
import type { PostgresConfig } from '@autopilot/config';

export type Pool = pg.Pool;
export type PoolClient = pg.PoolClient;

// DATE columns stay ISO strings. The default parser builds a local-midnight Date, which shifts
// the calendar day when serialized in a timezone west of the server.
pg.types.setTypeParser(pg.types.builtins.DATE, (value) => value);

export interface PoolOptions {
  database?: string;
  max?: number;
  applicationName?: string;
}

export function createPool(config: PostgresConfig, options: PoolOptions = {}): pg.Pool {
  return new pg.Pool({
    host: config.host,
    port: config.port,
    database: options.database ?? config.database,
    user: config.user,
    password: config.password,
    max: options.max ?? 10,
    application_name: options.applicationName ?? 'affiliate-autopilot',
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 30_000,
  });
}

/** Cheap liveness probe used by health checks. */
export async function pingDatabase(pool: pg.Pool): Promise<void> {
  await pool.query('SELECT 1');
}
