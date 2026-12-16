import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import { parseArgs } from 'node:util';
import { loadConfig, loadDotEnv } from '@autopilot/config';
import {
  createPool,
  MIN_PASSWORD_LENGTH,
  PasswordPolicyError,
  PgDashboardUserStore,
} from '@autopilot/database';

const usage = `Usage:
  pnpm users create --username <name> --role <owner|reviewer> [--password-stdin]
  pnpm users set-password --username <name> [--password-stdin]
  pnpm users disable --username <name>
  pnpm users enable --username <name>
  pnpm users list

Passwords are prompted without echo (at least ${MIN_PASSWORD_LENGTH} characters). Use
--password-stdin to pipe one in instead. In a container: podman exec -it affiliate-api node apps/api/dist/cli/users.js …`;

/** Reads a line from the terminal without echoing it. */
async function promptHidden(question: string): Promise<string> {
  if (!process.stdin.isTTY)
    throw new Error('No terminal for the password prompt: use -it, or --password-stdin.');
  let muted = false;
  const output = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      if (!muted) process.stdout.write(chunk);
      callback();
    },
  });
  const rl = createInterface({ input: process.stdin, output, terminal: true });
  try {
    return await new Promise<string>((resolve) => {
      rl.question(question, (answer) => resolve(answer));
      muted = true;
    });
  } finally {
    rl.close();
    process.stdout.write('\n');
  }
}

async function readStdin(): Promise<string> {
  let data = '';
  for await (const chunk of process.stdin) data += String(chunk);
  return data.replace(/\r?\n$/, '');
}

async function newPassword(fromStdin: boolean): Promise<string> {
  if (fromStdin) return readStdin();
  const first = await promptHidden('New password: ');
  const second = await promptHidden('Repeat password: ');
  if (first !== second) throw new Error('The passwords do not match.');
  return first;
}

loadDotEnv();
const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    username: { type: 'string' },
    role: { type: 'string' },
    'password-stdin': { type: 'boolean', default: false },
  },
});
const pool = createPool(loadConfig().postgres, { max: 1, applicationName: 'users-cli' });
const store = new PgDashboardUserStore(pool);
const fromStdin = values['password-stdin'] ?? false;

try {
  const username = values.username;
  switch (positionals[0]) {
    case 'create': {
      const role = values.role;
      if (!username || (role !== 'owner' && role !== 'reviewer')) throw new Error(usage);
      const user = await store.create(username, await newPassword(fromStdin), role);
      console.log(`Created ${user.role} user "${user.username}".`);
      break;
    }
    case 'set-password': {
      if (!username) throw new Error(usage);
      console.log(
        (await store.setPassword(username, await newPassword(fromStdin)))
          ? `Password changed for "${username}"; their sessions were ended.`
          : `No user "${username}".`,
      );
      break;
    }
    case 'disable': {
      if (!username) throw new Error(usage);
      console.log(
        (await store.disable(username))
          ? `Disabled "${username}" and ended their sessions.`
          : `No active user "${username}".`,
      );
      break;
    }
    case 'enable': {
      if (!username) throw new Error(usage);
      console.log(
        (await store.enable(username))
          ? `Enabled "${username}".`
          : `No disabled user "${username}".`,
      );
      break;
    }
    case 'list': {
      for (const u of await store.list()) {
        console.log(
          `${u.username}\t${u.role}\t${u.status}\tsessions ${u.activeSessions}\tlast login ${u.lastLoginAt?.toISOString() ?? 'never'}`,
        );
      }
      break;
    }
    default:
      throw new Error(usage);
  }
} catch (error) {
  const duplicate = (error as { code?: string }).code === '23505';
  console.error(
    duplicate
      ? `A user named "${values.username ?? ''}" already exists.`
      : error instanceof PasswordPolicyError || error instanceof Error
        ? error.message
        : error,
  );
  process.exitCode = 1;
} finally {
  await pool.end();
}
