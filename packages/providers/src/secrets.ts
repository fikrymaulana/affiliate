import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * Where provider credentials (OAuth tokens) live. The database only stores the returned reference
 * (`accounts.token_secret_ref`), never the secret.
 */
export interface SecretStore {
  put(value: string, label?: string): Promise<string>;
  get(ref: string): Promise<string>;
  delete(ref: string): Promise<void>;
}

export class SecretStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SecretStoreError';
  }
}

interface SecretFile {
  version: 1;
  keyId: string;
  iv: string;
  tag: string;
  ciphertext: string;
  label?: string;
  createdAt: string;
}

const REF = /^local:([0-9a-f-]{36})$/;

/** Accepts a 32-byte key as 64 hex characters or base64. */
export function parseSecretKey(value: string): Buffer {
  const key = /^[0-9a-fA-F]{64}$/.test(value)
    ? Buffer.from(value, 'hex')
    : Buffer.from(value, 'base64');
  if (key.length !== 32)
    throw new SecretStoreError('The secrets key must be 32 bytes (64 hex chars or base64).');
  return key;
}

/**
 * AES-256-GCM encrypted files, one per secret, readable only by the owner (0600). The reference
 * is bound to the ciphertext as associated data, so swapping files between references fails
 * authentication. The key comes from the environment and is never stored next to the data.
 */
export class EncryptedFileSecretStore implements SecretStore {
  private readonly dir: string;
  private readonly key: Buffer;
  private readonly keyId: string;

  constructor(options: { dir: string; key: Buffer }) {
    if (options.key.length !== 32) throw new SecretStoreError('The secrets key must be 32 bytes.');
    this.dir = options.dir;
    this.key = options.key;
    this.keyId = createHash('sha256').update(options.key).digest('hex').slice(0, 12);
  }

  private path(ref: string): string {
    const id = REF.exec(ref)?.[1];
    if (!id) throw new SecretStoreError('Invalid secret reference.');
    return join(this.dir, `${id}.json`);
  }

  async put(value: string, label?: string): Promise<string> {
    const ref = `local:${randomUUID()}`;
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    cipher.setAAD(Buffer.from(ref));
    const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
    const file: SecretFile = {
      version: 1,
      keyId: this.keyId,
      iv: iv.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
      ciphertext: ciphertext.toString('base64'),
      ...(label ? { label } : {}),
      createdAt: new Date().toISOString(),
    };
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    await writeFile(this.path(ref), JSON.stringify(file), { mode: 0o600, flag: 'wx' });
    return ref;
  }

  async get(ref: string): Promise<string> {
    let file: SecretFile;
    try {
      file = JSON.parse(await readFile(this.path(ref), 'utf8')) as SecretFile;
    } catch (error) {
      if (error instanceof SecretStoreError) throw error;
      throw new SecretStoreError('Secret not found.');
    }
    if (file.keyId !== this.keyId) {
      throw new SecretStoreError(
        `Secret was encrypted with a different key (key id ${file.keyId}).`,
      );
    }
    try {
      const decipher = createDecipheriv('aes-256-gcm', this.key, Buffer.from(file.iv, 'base64'));
      decipher.setAAD(Buffer.from(ref));
      decipher.setAuthTag(Buffer.from(file.tag, 'base64'));
      return Buffer.concat([
        decipher.update(Buffer.from(file.ciphertext, 'base64')),
        decipher.final(),
      ]).toString('utf8');
    } catch {
      throw new SecretStoreError(
        'Secret failed authentication; it was altered or belongs to another reference.',
      );
    }
  }

  async delete(ref: string): Promise<void> {
    await rm(this.path(ref), { force: true });
  }
}
