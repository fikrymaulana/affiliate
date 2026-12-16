import { randomBytes, scrypt, timingSafeEqual, type ScryptOptions } from 'node:crypto';
import { generateApiKey, type ApiClient } from './api-clients.js';
import type { Pool } from './pool.js';

export type DashboardRole = 'owner' | 'reviewer';

export interface DashboardUser {
  id: string;
  username: string;
  role: DashboardRole;
  status: 'active' | 'disabled';
  lastLoginAt: Date | null;
}

export interface DashboardSession {
  /** The session key, presented to the API as a Bearer token. Shown once. */
  token: string;
  client: ApiClient;
  user: DashboardUser;
  expiresAt: Date;
}

export class PasswordPolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PasswordPolicyError';
  }
}

const USERNAME = /^[a-z0-9][a-z0-9._-]{2,63}$/;
export const MIN_PASSWORD_LENGTH = 12;
const MAX_PASSWORD_LENGTH = 1024;

/** Usernames are case-insensitive: stored and compared lowercase. */
export function normalizeUsername(username: string): string {
  return username.trim().toLowerCase();
}

export function validUsername(username: string): boolean {
  return USERNAME.test(normalizeUsername(username));
}

// OWASP's scrypt baseline (N=2^17, r=8, p=1) needs 128 MiB per hash; N=2^15 keeps a login at
// ~32 MiB and ~50 ms on the VPS while staying far above a fast hash.
const SCRYPT = { N: 2 ** 15, r: 8, p: 1 };
const KEY_LENGTH = 32;

function derive(password: string, salt: Buffer, params: typeof SCRYPT): Promise<Buffer> {
  const options: ScryptOptions = { ...params, maxmem: 128 * params.N * params.r * 2 };
  return new Promise((resolve, reject) => {
    scrypt(password.normalize('NFC'), salt, KEY_LENGTH, options, (error, key) => {
      if (error) reject(error);
      else resolve(key);
    });
  });
}

export function checkPasswordPolicy(password: string): void {
  if (password.length < MIN_PASSWORD_LENGTH)
    throw new PasswordPolicyError(`Passwords need at least ${MIN_PASSWORD_LENGTH} characters.`);
  if (password.length > MAX_PASSWORD_LENGTH)
    throw new PasswordPolicyError(`Passwords can have at most ${MAX_PASSWORD_LENGTH} characters.`);
}

/** `scrypt$N$r$p$<salt>$<hash>` (base64), so the parameters can be raised later. */
export async function hashPassword(password: string): Promise<string> {
  checkPasswordPolicy(password);
  const salt = randomBytes(16);
  const key = await derive(password, salt, SCRYPT);
  return ['scrypt', SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString('base64'), key.toString('base64')].join('$');
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [scheme, n, r, p, salt, hash] = stored.split('$');
  if (scheme !== 'scrypt' || !n || !r || !p || !salt || !hash) return false;
  if (password.length > MAX_PASSWORD_LENGTH) return false;
  const expected = Buffer.from(hash, 'base64');
  const actual = await derive(password, Buffer.from(salt, 'base64'), {
    N: Number(n),
    r: Number(r),
    p: Number(p),
  });
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

// Unknown usernames are checked against this, so a login takes as long whether or not the user
// exists.
let dummyHash: Promise<string> | undefined;
const timingDummy = () => (dummyHash ??= hashPassword(randomBytes(24).toString('base64')));

interface UserRow {
  id: string;
  username: string;
  role: DashboardRole;
  status: 'active' | 'disabled';
  password_hash: string;
  last_login_at: Date | null;
}

const toUser = (row: UserRow): DashboardUser => ({
  id: row.id,
  username: row.username,
  role: row.role,
  status: row.status,
  lastLoginAt: row.last_login_at,
});

export const SESSION_TTL_MS = 12 * 60 * 60_000;

export class PgDashboardUserStore {
  private readonly pool: Pool;

  constructor(pool: Pool) {
    this.pool = pool;
  }

  async create(username: string, password: string, role: DashboardRole): Promise<DashboardUser> {
    const name = normalizeUsername(username);
    if (!USERNAME.test(name))
      throw new PasswordPolicyError(
        'Usernames are 3–64 characters: letters, digits, dot, dash or underscore.',
      );
    const { rows } = await this.pool.query<UserRow>(
      `INSERT INTO dashboard_users (username, password_hash, role) VALUES ($1, $2, $3)
       RETURNING id, username, role, status, password_hash, last_login_at`,
      [name, await hashPassword(password), role],
    );
    return toUser(rows[0] as UserRow);
  }

  /** Sets a new password and ends every session of the user. */
  async setPassword(username: string, password: string): Promise<boolean> {
    const hash = await hashPassword(password);
    const { rows } = await this.pool.query<{ id: string }>(
      `UPDATE dashboard_users SET password_hash = $2, password_changed_at = now()
        WHERE username = $1 RETURNING id`,
      [normalizeUsername(username), hash],
    );
    if (!rows[0]) return false;
    await this.revokeSessions(rows[0].id);
    return true;
  }

  /** Disables the user and ends every session. */
  async disable(username: string): Promise<boolean> {
    const { rows } = await this.pool.query<{ id: string }>(
      `UPDATE dashboard_users SET status = 'disabled', disabled_at = now()
        WHERE username = $1 AND status = 'active' RETURNING id`,
      [normalizeUsername(username)],
    );
    if (!rows[0]) return false;
    await this.revokeSessions(rows[0].id);
    return true;
  }

  async enable(username: string): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      `UPDATE dashboard_users SET status = 'active', disabled_at = NULL
        WHERE username = $1 AND status = 'disabled'`,
      [normalizeUsername(username)],
    );
    return rowCount === 1;
  }

  async list(): Promise<(DashboardUser & { activeSessions: number })[]> {
    const { rows } = await this.pool.query<UserRow & { active_sessions: number }>(
      `SELECT u.id, u.username, u.role, u.status, u.password_hash, u.last_login_at,
              (SELECT count(*)::int FROM api_clients c
                WHERE c.user_id = u.id AND c.status = 'active' AND c.expires_at > now()) AS active_sessions
         FROM dashboard_users u ORDER BY u.username`,
    );
    return rows.map((row) => ({ ...toUser(row), activeSessions: row.active_sessions }));
  }

  /**
   * Checks a username and password. On success, issues a session key that expires after
   * `ttlMs`; on any failure returns null without saying why.
   */
  async login(
    username: string,
    password: string,
    ttlMs: number = SESSION_TTL_MS,
  ): Promise<DashboardSession | null> {
    const { rows } = await this.pool.query<UserRow>(
      `SELECT id, username, role, status, password_hash, last_login_at
         FROM dashboard_users WHERE username = $1`,
      [normalizeUsername(username)],
    );
    const row = rows[0];
    const valid = await verifyPassword(password, row?.password_hash ?? (await timingDummy()));
    if (!row || !valid || row.status !== 'active') return null;

    const { key, prefix, hash } = generateApiKey();
    const expiresAt = new Date(Date.now() + ttlMs);
    // The client name is what the audit log shows as the actor.
    const name = `session:${row.username}:${prefix}`;
    const { rows: clients } = await this.pool.query<ApiClient>(
      `INSERT INTO api_clients (name, role, key_prefix, key_hash, expires_at, user_id)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING id, name, role, status`,
      [name, row.role, prefix, hash, expiresAt, row.id],
    );
    await this.pool.query('UPDATE dashboard_users SET last_login_at = now() WHERE id = $1', [row.id]);
    return { token: key, client: clients[0] as ApiClient, user: toUser(row), expiresAt };
  }

  /** Ends one session (logout). Only session keys can be revoked this way. */
  async revokeSession(clientId: string): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      `UPDATE api_clients SET status = 'revoked', revoked_at = now()
        WHERE id = $1 AND user_id IS NOT NULL AND status = 'active'`,
      [clientId],
    );
    return rowCount === 1;
  }

  private async revokeSessions(userId: string): Promise<void> {
    await this.pool.query(
      `UPDATE api_clients SET status = 'revoked', revoked_at = now()
        WHERE user_id = $1 AND status = 'active'`,
      [userId],
    );
  }
}
