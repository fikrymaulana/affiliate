import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';

export type Role = 'owner' | 'reviewer';

export interface Session {
  /** The API session key. Only ever inside the encrypted cookie and this server's memory. */
  token: string;
  username: string;
  role: Role;
  /** Epoch milliseconds, from the API's `expiresAt`. */
  expiresAt: number;
  /** Per-session CSRF token, embedded in every form. */
  csrf: string;
}

const IV_BYTES = 12;
const TAG_BYTES = 16;

/**
 * Seals the session into the cookie with AES-256-GCM. The browser holds only ciphertext: it can
 * neither read the API key nor change any field without the cookie failing to open.
 */
export class SessionCodec {
  private readonly key: Buffer;

  constructor(secret: string) {
    this.key = createHash('sha256')
      .update(`affiliate-autopilot/web-session/v1\0${secret}`)
      .digest();
  }

  seal(session: Session): string {
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    const body = Buffer.concat([cipher.update(JSON.stringify(session), 'utf8'), cipher.final()]);
    return Buffer.concat([iv, body, cipher.getAuthTag()]).toString('base64url');
  }

  /** The session, or null if the cookie is missing, altered, malformed or expired. */
  open(value: string | undefined, now: number = Date.now()): Session | null {
    if (!value) return null;
    try {
      const data = Buffer.from(value, 'base64url');
      if (data.length <= IV_BYTES + TAG_BYTES) return null;
      const decipher = createDecipheriv('aes-256-gcm', this.key, data.subarray(0, IV_BYTES));
      decipher.setAuthTag(data.subarray(data.length - TAG_BYTES));
      const plain = Buffer.concat([
        decipher.update(data.subarray(IV_BYTES, data.length - TAG_BYTES)),
        decipher.final(),
      ]).toString('utf8');
      const s = JSON.parse(plain) as Partial<Session>;
      const valid =
        typeof s.token === 'string' &&
        typeof s.username === 'string' &&
        (s.role === 'owner' || s.role === 'reviewer') &&
        typeof s.expiresAt === 'number' &&
        typeof s.csrf === 'string';
      if (!valid || (s.expiresAt as number) <= now) return null;
      return s as Session;
    } catch {
      return null;
    }
  }
}

export const newCsrfToken = (): string => randomBytes(24).toString('base64url');

export function csrfMatches(expected: string, presented: unknown): boolean {
  if (typeof presented !== 'string') return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(presented);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Parses a Cookie header. Values are returned undecoded (ours are base64url or JSON-encoded). */
export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (header ?? '').split(';')) {
    const eq = part.indexOf('=');
    if (eq < 1) continue;
    const name = part.slice(0, eq).trim();
    if (!(name in out)) out[name] = part.slice(eq + 1).trim();
  }
  return out;
}

export interface CookieOptions {
  secure: boolean;
  maxAgeSeconds: number;
}

export function serializeCookie(name: string, value: string, options: CookieOptions): string {
  return [
    `${name}=${value}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
    options.secure ? 'Secure' : '',
    `Max-Age=${Math.max(0, Math.floor(options.maxAgeSeconds))}`,
  ]
    .filter(Boolean)
    .join('; ');
}
