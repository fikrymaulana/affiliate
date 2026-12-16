import { cp, mkdtemp, rm, writeFile, appendFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  defaultMigrationsDir,
  getEffectiveSwitches,
  MigrationError,
  migrationStatus,
  parseApiKey,
  PgApiClientStore,
  readMigrations,
  runMigrations,
} from '../src/index.js';
import { createTestDatabase, type TestDatabase } from '../src/testing.js';

describe('migration runner (PostgreSQL)', () => {
  let db: TestDatabase;
  let tempDir: string | undefined;

  beforeAll(async () => {
    db = await createTestDatabase();
  });
  afterAll(async () => {
    await db.drop();
  });
  afterEach(async () => {
    if (tempDir) await rm(tempDir, { recursive: true, force: true });
    tempDir = undefined;
  });

  it('applies every migration to an empty database', async () => {
    const applied = await runMigrations(db.pool, defaultMigrationsDir());
    const expected = (await readMigrations(defaultMigrationsDir())).map((file) => file.name);
    expect(expected.length).toBeGreaterThanOrEqual(5);
    expect(applied).toEqual(expected);
    const { rows } = await db.pool.query<{ code: string }>('SELECT code FROM markets ORDER BY code');
    expect(rows.map((row) => row.code)).toEqual(['ID', 'US']);
  });

  it('is a no-op when up to date', async () => {
    expect(await runMigrations(db.pool, defaultMigrationsDir())).toEqual([]);
    expect((await migrationStatus(db.pool, defaultMigrationsDir())).pending).toEqual([]);
  });

  it('refuses to run when an applied migration was edited', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'aa-migrations-'));
    await cp(defaultMigrationsDir(), tempDir, { recursive: true });
    await appendFile(join(tempDir, '002_operations_analytics.sql'), '\n-- edited\n');
    await expect(runMigrations(db.pool, tempDir)).rejects.toThrow(/was modified after it was applied/);
  });

  it('refuses to run when an applied migration is missing', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'aa-migrations-'));
    await cp(defaultMigrationsDir(), tempDir, { recursive: true });
    await rm(join(tempDir, '003_publication_account_fk.sql'));
    await expect(runMigrations(db.pool, tempDir)).rejects.toThrow(MigrationError);
  });

  it('rolls back a failing migration and does not record it', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'aa-migrations-'));
    await cp(defaultMigrationsDir(), tempDir, { recursive: true });
    await writeFile(
      join(tempDir, '999_broken.sql'),
      'BEGIN;\nCREATE TABLE should_not_exist (id int);\nSELECT * FROM no_such_table;\nCOMMIT;\n',
    );
    await expect(runMigrations(db.pool, tempDir)).rejects.toThrow(/999_broken\.sql failed/);
    const { rows } = await db.pool.query(
      "SELECT 1 FROM pg_tables WHERE tablename = 'should_not_exist'",
    );
    expect(rows).toHaveLength(0);
    expect((await migrationStatus(db.pool, tempDir)).pending).toEqual(['999_broken.sql']);
  });
});

describe('concurrent migration runners', () => {
  let db: TestDatabase;
  beforeAll(async () => {
    db = await createTestDatabase();
  });
  afterAll(async () => {
    await db.drop();
  });

  it('apply each migration exactly once', async () => {
    const [a, b] = await Promise.all([
      runMigrations(db.pool, defaultMigrationsDir()),
      runMigrations(db.pool, defaultMigrationsDir()),
    ]);
    const total = (await readMigrations(defaultMigrationsDir())).length;
    expect([...a, ...b].sort()).toHaveLength(total);
    const { rows } = await db.pool.query('SELECT name FROM schema_migrations');
    expect(rows).toHaveLength(total);
  });
});

describe('repositories (PostgreSQL)', () => {
  let db: TestDatabase;
  beforeAll(async () => {
    db = await createTestDatabase({ migrate: true });
  });
  afterAll(async () => {
    await db.drop();
  });

  it('seeded control switches keep publishing disabled and jobs enabled', async () => {
    const { rows } = await db.pool.query<{ id: string }>("SELECT id FROM markets WHERE code = 'ID'");
    const switches = await getEffectiveSwitches(db.pool, { marketId: rows[0]?.id ?? '' });
    expect(switches).toEqual({ jobsEnabled: true, publishingEnabled: false });
  });

  it('global jobs switch pauses every market', async () => {
    await db.pool.query("UPDATE control_switches SET jobs_enabled = false WHERE scope = 'global'");
    const { rows } = await db.pool.query<{ id: string }>("SELECT id FROM markets WHERE code = 'US'");
    expect((await getEffectiveSwitches(db.pool, { marketId: rows[0]?.id ?? '' })).jobsEnabled).toBe(
      false,
    );
    await db.pool.query("UPDATE control_switches SET jobs_enabled = true WHERE scope = 'global'");
  });

  it('API client store authenticates active keys only and stores no plaintext', async () => {
    const store = new PgApiClientStore(db.pool);
    const { client, key } = await store.create('n8n', 'automation');
    expect(await store.authenticate(key)).toMatchObject({ id: client.id, role: 'automation' });

    const { rows } = await db.pool.query<{ key_hash: string }>(
      'SELECT key_hash FROM api_clients WHERE id = $1',
      [client.id],
    );
    const secret = parseApiKey(key)?.secret ?? 'missing';
    expect(rows[0]?.key_hash).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(rows)).not.toContain(secret);

    expect(await store.authenticate(key.slice(0, -1) + (key.endsWith('A') ? 'B' : 'A'))).toBeNull();
    expect(await store.revoke('n8n')).toBe(true);
    expect(await store.authenticate(key)).toBeNull();
  });

  it('rejects an unknown role', async () => {
    const store = new PgApiClientStore(db.pool);
    await expect(store.create('bad', 'admin' as never)).rejects.toThrow(/check constraint/);
  });
});
