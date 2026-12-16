import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Pool } from './pool.js';

export type ApiClientRole = 'owner' | 'reviewer' | 'automation' | 'operator_agent';

export interface ApiClient {
  id: string;
  name: string;
  role: ApiClientRole;
  status: 'active' | 'revoked';
}

export interface ParsedApiKey {
  prefix: string;
  secret: string;
}

// Format: aak_<12 hex prefix>_<43 char base64url secret>. The prefix is a lookup key, not a secret.
const KEY_PATTERN = /^aak_([a-f0-9]{12})_([A-Za-z0-9_-]{43})$/;

export function parseApiKey(key: string): ParsedApiKey | null {
  const match = KEY_PATTERN.exec(key);
  return match?.[1] && match[2] ? { prefix: match[1], secret: match[2] } : null;
}

/**
 * Keys carry 256 bits of randomness, so a fast hash is sufficient; a slow password hash would
 * only add latency to every request.
 */
export function hashSecret(secret: string): string {
  return createHash('sha256').update(secret).digest('hex');
}

export function generateApiKey(): { key: string; prefix: string; hash: string } {
  const prefix = randomBytes(6).toString('hex');
  const secret = randomBytes(32).toString('base64url');
  return { key: `aak_${prefix}_${secret}`, prefix, hash: hashSecret(secret) };
}

export function secretMatches(secret: string, storedHash: string): boolean {
  const actual = Buffer.from(hashSecret(secret), 'hex');
  const expected = Buffer.from(storedHash, 'hex');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export interface ApiClientStore {
  /** Returns the active client for a presented key, or null. Never distinguishes why. */
  authenticate(key: string): Promise<ApiClient | null>;
}

interface ApiClientRow extends ApiClient {
  key_hash: string;
  last_used_at: Date | null;
  expires_at: Date | null;
}

const LAST_USED_RESOLUTION_MS = 5 * 60_000;

export class PgApiClientStore implements ApiClientStore {
  private readonly pool: Pool;

  constructor(pool: Pool) {
    this.pool = pool;
  }

  async authenticate(key: string): Promise<ApiClient | null> {
    const parsed = parseApiKey(key);
    if (!parsed) return null;
    const { rows } = await this.pool.query<ApiClientRow>(
      `SELECT id, name, role, status, key_hash, last_used_at, expires_at
         FROM api_clients WHERE key_prefix = $1`,
      [parsed.prefix],
    );
    const row = rows[0];
    if (!row || row.status !== 'active' || !secretMatches(parsed.secret, row.key_hash)) return null;
    // Dashboard session keys expire; other keys have no expiry.
    if (row.expires_at && row.expires_at.getTime() <= Date.now()) return null;
    if (!row.last_used_at || Date.now() - row.last_used_at.getTime() > LAST_USED_RESOLUTION_MS) {
      await this.pool.query('UPDATE api_clients SET last_used_at = now() WHERE id = $1', [row.id]);
    }
    return { id: row.id, name: row.name, role: row.role, status: row.status };
  }

  async create(name: string, role: ApiClientRole): Promise<{ client: ApiClient; key: string }> {
    const { key, prefix, hash } = generateApiKey();
    const { rows } = await this.pool.query<ApiClient>(
      `INSERT INTO api_clients (name, role, key_prefix, key_hash)
       VALUES ($1, $2, $3, $4) RETURNING id, name, role, status`,
      [name, role, prefix, hash],
    );
    return { client: rows[0] as ApiClient, key };
  }

  async revoke(name: string): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      `UPDATE api_clients SET status = 'revoked', revoked_at = now()
        WHERE name = $1 AND status = 'active'`,
      [name],
    );
    return rowCount === 1;
  }

  /** Long-lived keys only; dashboard sessions are listed per user (`pnpm users list`). */
  async list(): Promise<(ApiClient & { keyPrefix: string; lastUsedAt: Date | null })[]> {
    const { rows } = await this.pool.query<
      ApiClient & { keyPrefix: string; lastUsedAt: Date | null }
    >(
      `SELECT id, name, role, status, key_prefix AS "keyPrefix", last_used_at AS "lastUsedAt"
         FROM api_clients WHERE user_id IS NULL ORDER BY name`,
    );
    return rows;
  }
}
