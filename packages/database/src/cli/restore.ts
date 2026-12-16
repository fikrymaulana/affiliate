import { existsSync, readdirSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { loadConfig, loadDotEnv } from '@autopilot/config';
import { createLogger } from '@autopilot/observability';
import { createPool, defaultMigrationsDir, migrationStatus } from '../index.js';
import { BackupError, decryptFromFile, fileSha256, parseBackupKey, run, type BackupManifest } from '../backup.js';

// Restores an encrypted backup into NEW databases (never over an existing one) and, optionally,
// a new data directory; then verifies the restored migration ledger against the backup and the
// migration files. To replace a live database, restore beside it and switch over (see RUNBOOK).
loadDotEnv();
const config = loadConfig();
const logger = createLogger({ service: 'restore', level: config.logLevel });
const { values } = parseArgs({
  options: {
    from: { type: 'string' },
    database: { type: 'string' },
    'n8n-database': { type: 'string' },
    'data-dir': { type: 'string' },
    'local-tools': { type: 'boolean' },
  },
});
if (!values.from || !values.database) {
  console.error('Usage: pnpm restore --from <backup dir> --database <new db> [--n8n-database <new db>] [--data-dir <new dir>] [--local-tools]');
  process.exit(2);
}
const from = values.from;
const key = parseBackupKey(config.backup.encryptionKey);
const admin = createPool({ ...config.postgres, database: 'postgres' }, { max: 1, applicationName: 'restore' });
const SAFE_NAME = /^[a-z_][a-z0-9_]{0,62}$/;

function pgRestore(database: string) {
  const { user, host, port, password } = config.postgres;
  const args = ['-U', user, '-d', database, '--no-owner', '--exit-on-error'];
  return values['local-tools']
    ? run('pg_restore', ['-h', host, '-p', String(port), ...args], 'pipe-in', { PGPASSWORD: password })
    : run(config.backup.containerCli, ['exec', '-i', config.backup.pgContainer, 'pg_restore', ...args], 'pipe-in');
}

async function restoreDatabase(manifest: BackupManifest, artifact: string, database: string) {
  if (!SAFE_NAME.test(database)) throw new BackupError(`"${database}" is not a safe database name.`);
  if (!manifest.artifacts.some((a) => a.name === artifact)) throw new BackupError(`The backup has no ${artifact}.`);
  const { rows } = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [database]);
  if (rows.length) throw new BackupError(`Database ${database} already exists; restore into a new database.`);
  await admin.query(`CREATE DATABASE ${database}`);
  const proc = pgRestore(database);
  await Promise.all([decryptFromFile(join(from, artifact), proc.child.stdin as NonNullable<typeof proc.child.stdin>, key), proc.done]);
  logger.info({ artifact, database }, 'database restored');
}

try {
  const manifest = JSON.parse(await readFile(join(from, 'manifest.json'), 'utf8')) as BackupManifest;
  if (manifest.format !== 'affiliate-autopilot-backup/1') throw new BackupError('Unknown backup format.');
  for (const artifact of manifest.artifacts) {
    if ((await fileSha256(join(from, artifact.name))) !== artifact.sha256) {
      throw new BackupError(`${artifact.name} does not match its manifest checksum.`);
    }
  }

  await restoreDatabase(manifest, 'app.dump.enc', values.database);
  const restored = createPool({ ...config.postgres, database: values.database }, { max: 1, applicationName: 'restore-verify' });
  try {
    const { rows: ledger } = await restored.query<{ name: string; sha256: string }>('SELECT name, sha256 FROM schema_migrations ORDER BY name');
    const same = JSON.stringify(ledger.map((m) => ({ name: m.name, checksum: m.sha256 }))) === JSON.stringify(manifest.migrations);
    if (!same) throw new BackupError('The restored migration ledger differs from the backup manifest.');
    const status = await migrationStatus(restored, defaultMigrationsDir());
    logger.info({ applied: status.applied.length, pending: status.pending }, 'restored ledger verified against migration files');
  } finally {
    await restored.end();
  }

  if (values['n8n-database']) await restoreDatabase(manifest, 'n8n.dump.enc', values['n8n-database']);
  if (values['data-dir']) {
    const target = values['data-dir'];
    if (existsSync(target) && readdirSync(target).length) throw new BackupError(`${target} is not empty.`);
    await mkdir(target, { recursive: true, mode: 0o700 });
    const proc = run('tar', ['-C', target, '-xf', '-'], 'pipe-in');
    await Promise.all([decryptFromFile(join(from, 'data.tar.enc'), proc.child.stdin as NonNullable<typeof proc.child.stdin>, key), proc.done]);
    logger.info({ target }, 'data directory restored');
  }
  logger.info({ from, database: values.database }, 'restore complete');
} catch (error) {
  logger.error({ err: error }, 'restore failed');
  process.exitCode = 1;
} finally {
  await admin.end();
}
