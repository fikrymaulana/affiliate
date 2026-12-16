import { parseArgs } from 'node:util';
import { loadConfig, loadDotEnv } from '@autopilot/config';
import { ApiRole } from '@autopilot/contracts';
import { createPool, PgApiClientStore } from '@autopilot/database';

const usage = `Usage:
  pnpm apikey create --name <name> --role <${ApiRole.options.join('|')}>
  pnpm apikey revoke --name <name>
  pnpm apikey list`;

loadDotEnv();
const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { name: { type: 'string' }, role: { type: 'string' } },
});
const pool = createPool(loadConfig().postgres, { max: 1, applicationName: 'apikey-cli' });
const store = new PgApiClientStore(pool);

try {
  switch (positionals[0]) {
    case 'create': {
      const role = ApiRole.safeParse(values.role);
      if (!values.name || !role.success) throw new Error(usage);
      if (role.data === 'operator_agent') {
        throw new Error(
          'operator_agent keys are reserved until a Muse connector is verified (INTEGRATION-GAPS §4).',
        );
      }
      const { client, key } = await store.create(values.name, role.data);
      console.log(`Created ${client.role} key for "${client.name}" (${client.id}).`);
      console.log('Store it now; it cannot be shown again:\n');
      console.log(key);
      break;
    }
    case 'revoke': {
      if (!values.name) throw new Error(usage);
      console.log(
        (await store.revoke(values.name))
          ? `Revoked "${values.name}".`
          : `No active key named "${values.name}".`,
      );
      break;
    }
    case 'list': {
      for (const c of await store.list()) {
        console.log(
          `${c.name}\t${c.role}\t${c.status}\taak_${c.keyPrefix}_…\tlast used ${c.lastUsedAt?.toISOString() ?? 'never'}`,
        );
      }
      break;
    }
    default:
      throw new Error(usage);
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  await pool.end();
}
