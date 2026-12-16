import { loadConfig, loadDotEnv } from '@autopilot/config';
import { createLogger } from '@autopilot/observability';
import { createPool, defaultMigrationsDir, migrationStatus, runMigrations } from '../index.js';

loadDotEnv();
const config = loadConfig();
const logger = createLogger({ service: 'migrator', level: config.logLevel });
const pool = createPool(config.postgres, { max: 2, applicationName: 'migrator' });
const command = process.argv[2] ?? 'up';
const dir = defaultMigrationsDir();

try {
  if (command === 'up') {
    const applied = await runMigrations(pool, dir, logger);
    logger.info({ applied }, applied.length ? 'migrations applied' : 'database is up to date');
  } else if (command === 'status') {
    const status = await migrationStatus(pool, dir);
    for (const row of status.applied) console.log(`applied  ${row.name}  ${row.appliedAt.toISOString()}`);
    for (const name of status.pending) console.log(`pending  ${name}`);
  } else {
    console.error(`unknown command "${command}"; expected "up" or "status"`);
    process.exitCode = 2;
  }
} catch (error) {
  logger.error({ err: error }, 'migration failed');
  process.exitCode = 1;
} finally {
  await pool.end();
}
