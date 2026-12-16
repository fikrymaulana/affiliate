import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { loadConfig, loadDotEnv } from '@autopilot/config';
import { createLogger } from '@autopilot/observability';
import { createPool } from '../index.js';
import { encryptToFile, parseBackupKey, run, type BackupManifest } from '../backup.js';

// Encrypted backup of the application database, the n8n database and DATA_DIR (import evidence,
// encrypted provider secrets). pg_dump runs in the Postgres container by default, so the dump
// matches the server version; --local-tools uses the pg_dump on PATH instead.
loadDotEnv();
const config = loadConfig();
const logger = createLogger({ service: 'backup', level: config.logLevel });
const { values } = parseArgs({
  options: {
    out: { type: 'string' },
    'local-tools': { type: 'boolean' },
    // Compose deployments keep DATA_DIR in a volume: archive it inside the container that mounts it.
    'data-container': { type: 'string' },
    'data-path': { type: 'string', default: '/data' },
  },
});
const key = parseBackupKey(config.backup.encryptionKey);
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const dir = values.out ?? join(config.backup.dir, stamp);
const pool = createPool(config.postgres, { max: 1, applicationName: 'backup' });

function dump(database: string) {
  const { user, host, port, password } = config.postgres;
  return values['local-tools']
    ? run('pg_dump', ['-h', host, '-p', String(port), '-U', user, '-d', database, '-Fc', '--no-owner'], 'pipe-out', { PGPASSWORD: password })
    : run(config.backup.containerCli, ['exec', config.backup.pgContainer, 'pg_dump', '-U', user, '-d', database, '-Fc', '--no-owner'], 'pipe-out');
}

try {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const manifest: BackupManifest = { format: 'affiliate-autopilot-backup/1', createdAt: new Date().toISOString(), artifacts: [], migrations: [] };
  const { rows: ledger } = await pool.query<{ name: string; sha256: string }>('SELECT name, sha256 FROM schema_migrations ORDER BY name');
  manifest.migrations = ledger.map((m) => ({ name: m.name, checksum: m.sha256 }));
  const { rows: dbs } = await pool.query<{ datname: string }>(`SELECT datname FROM pg_database WHERE datname = ANY($1)`, [[config.postgres.database, 'n8n']]);

  for (const [name, database] of [['app.dump.enc', config.postgres.database], ['n8n.dump.enc', 'n8n']] as const) {
    if (!dbs.some((d) => d.datname === database)) continue;
    const proc = dump(database);
    const [result] = await Promise.all([encryptToFile(proc.child.stdout as NonNullable<typeof proc.child.stdout>, join(dir, name), key), proc.done]);
    manifest.artifacts.push({ name, kind: 'postgres', source: database, ...result });
    logger.info({ artifact: name, database, bytes: result.bytes }, 'database dumped');
  }
  const dataContainer = values['data-container'];
  if (dataContainer || existsSync(config.dataDir)) {
    const proc = dataContainer
      ? run(config.backup.containerCli, ['exec', dataContainer, 'tar', '-C', values['data-path'] ?? '/data', '-cf', '-', '.'], 'pipe-out')
      : run('tar', ['-C', config.dataDir, '-cf', '-', '.'], 'pipe-out');
    const [result] = await Promise.all([encryptToFile(proc.child.stdout as NonNullable<typeof proc.child.stdout>, join(dir, 'data.tar.enc'), key), proc.done]);
    manifest.artifacts.push({ name: 'data.tar.enc', kind: 'files', source: dataContainer ? `${dataContainer}:${values['data-path'] ?? '/data'}` : 'DATA_DIR', ...result });
    logger.info({ artifact: 'data.tar.enc', bytes: result.bytes }, 'data directory archived');
  }
  await writeFile(join(dir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
  logger.info({ dir, artifacts: manifest.artifacts.length, migrations: manifest.migrations.length }, 'backup complete');
} catch (error) {
  logger.error({ err: error }, 'backup failed');
  process.exitCode = 1;
} finally {
  await pool.end();
}
