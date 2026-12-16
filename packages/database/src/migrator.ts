import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Logger } from '@autopilot/observability';
import type { Pool } from './pool.js';

// Arbitrary constant shared by every process that runs migrations against this database.
const MIGRATION_LOCK_KEY = 728_301_442;

export interface MigrationFile {
  name: string;
  sha256: string;
  body: string;
}

export interface MigrationStatus {
  applied: { name: string; appliedAt: Date }[];
  pending: string[];
}

export class MigrationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MigrationError';
  }
}

// Optional leading comments, BEGIN;, body, COMMIT;, optional trailing comments.
const WRAPPED = /^((?:\s*--[^\n]*\n)*)\s*BEGIN;[ \t]*\n([\s\S]*?)\n\s*COMMIT;(?:\s*--[^\n]*)*\s*$/;
// `END;` is deliberately not matched: it also closes PL/pgSQL blocks inside function bodies.
const TRANSACTION_CONTROL = /^\s*(BEGIN|COMMIT|ROLLBACK|START\s+TRANSACTION)\s*;/im;

/**
 * Returns the SQL to execute for a migration file. Files may wrap themselves in a single
 * top-level `BEGIN; … COMMIT;` (001–004 do); the wrapper is removed so the runner can apply the
 * body and record it in the ledger in one transaction. Any other transaction control is rejected.
 */
export function migrationBody(name: string, sql: string): string {
  const match = WRAPPED.exec(sql);
  const body = match ? `${match[1] ?? ''}${match[2] ?? ''}` : sql;
  if (TRANSACTION_CONTROL.test(body)) {
    throw new MigrationError(
      `${name}: transaction control is only allowed as a single outer BEGIN;/COMMIT; wrapper`,
    );
  }
  return body;
}

export async function readMigrations(dir: string): Promise<MigrationFile[]> {
  const names = (await readdir(dir)).filter((file) => file.endsWith('.sql')).sort();
  return Promise.all(
    names.map(async (name) => {
      const sql = await readFile(join(dir, name), 'utf8');
      return {
        name,
        sha256: createHash('sha256').update(sql).digest('hex'),
        body: migrationBody(name, sql),
      };
    }),
  );
}

interface LedgerRow {
  name: string;
  sha256: string;
  applied_at: Date;
}

async function ensureLedger(pool: Pool): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      name TEXT PRIMARY KEY,
      sha256 CHAR(64) NOT NULL,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`);
}

function compare(files: MigrationFile[], ledger: LedgerRow[]): MigrationFile[] {
  const byName = new Map(files.map((file) => [file.name, file]));
  for (const row of ledger) {
    const file = byName.get(row.name);
    if (!file) {
      throw new MigrationError(`${row.name} is applied but missing from the migrations directory`);
    }
    if (file.sha256 !== row.sha256) {
      throw new MigrationError(
        `${row.name} was modified after it was applied; add a new migration instead of editing it`,
      );
    }
  }
  const applied = new Set(ledger.map((row) => row.name));
  return files.filter((file) => !applied.has(file.name));
}

async function readLedger(pool: Pool): Promise<LedgerRow[]> {
  const { rows } = await pool.query<LedgerRow>(
    'SELECT name, sha256, applied_at FROM schema_migrations ORDER BY name',
  );
  return rows;
}

export async function migrationStatus(pool: Pool, dir: string): Promise<MigrationStatus> {
  await ensureLedger(pool);
  const ledger = await readLedger(pool);
  const pending = compare(await readMigrations(dir), ledger);
  return {
    applied: ledger.map((row) => ({ name: row.name, appliedAt: row.applied_at })),
    pending: pending.map((file) => file.name),
  };
}

/**
 * Applies pending migrations in lexical order. Each file and its ledger row commit together.
 * A session advisory lock serializes concurrent runners; checksums detect edited migrations.
 */
export async function runMigrations(pool: Pool, dir: string, logger?: Logger): Promise<string[]> {
  const files = await readMigrations(dir);
  const client = await pool.connect();
  try {
    await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_KEY]);
    await ensureLedger(pool);
    const pending = compare(files, await readLedger(pool));
    for (const file of pending) {
      logger?.info({ migration: file.name }, 'applying migration');
      try {
        await client.query('BEGIN');
        await client.query(file.body);
        await client.query('INSERT INTO schema_migrations (name, sha256) VALUES ($1, $2)', [
          file.name,
          file.sha256,
        ]);
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw new MigrationError(
          `${file.name} failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    return pending.map((file) => file.name);
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_KEY]).catch(() => undefined);
    client.release();
  }
}
