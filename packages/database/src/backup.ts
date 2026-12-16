import { spawn, type ChildProcess } from 'node:child_process';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import { Readable, Transform, type Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

/**
 * Encrypted backup artifacts: `AABK1` | 12-byte IV | AES-256-GCM ciphertext | 16-byte tag.
 * GCM authenticates the whole artifact, so a truncated or altered backup fails to restore
 * instead of restoring silently corrupted data.
 */
const MAGIC = Buffer.from('AABK1');
const IV_BYTES = 12;
const TAG_BYTES = 16;

export class BackupError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'BackupError';
  }
}

/** A 32-byte key given as 64 hex characters or base64. */
export function parseBackupKey(value: string | undefined): Buffer {
  if (!value) throw new BackupError('BACKUP_ENCRYPTION_KEY is not set (32 bytes, hex or base64).');
  const key = /^[0-9a-f]{64}$/i.test(value) ? Buffer.from(value, 'hex') : Buffer.from(value, 'base64');
  if (key.length !== 32) throw new BackupError('BACKUP_ENCRYPTION_KEY must decode to exactly 32 bytes.');
  return key;
}

/** Counts bytes and hashes what passes through. */
function digest() {
  const hash = createHash('sha256');
  let bytes = 0;
  const stream = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      hash.update(chunk);
      bytes += chunk.length;
      callback(null, chunk);
    },
  });
  return { stream, result: () => ({ sha256: hash.digest('hex'), bytes }) };
}

/** Encrypts `source` into `path`; returns the size and SHA-256 of the encrypted file. */
export async function encryptToFile(source: Readable, path: string, key: Buffer) {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const header = Buffer.concat([MAGIC, iv]);
  let started = false;
  // Header before the first ciphertext byte; the tag once the cipher has finished.
  const frame = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      if (!started) {
        started = true;
        this.push(header);
      }
      callback(null, chunk);
    },
    flush(callback) {
      if (!started) this.push(header);
      this.push(cipher.getAuthTag());
      callback();
    },
  });
  const out = digest();
  await pipeline(source, cipher, frame, out.stream, createWriteStream(path, { mode: 0o600 }));
  return out.result();
}

/** Decrypts `path` into `target`. Rejects if the artifact was altered or truncated. */
export async function decryptFromFile(path: string, target: Writable, key: Buffer): Promise<void> {
  const { size } = await stat(path);
  if (size < MAGIC.length + IV_BYTES + TAG_BYTES) throw new BackupError(`${path} is too short to be a backup.`);
  const handle = await open(path, 'r');
  const head = Buffer.alloc(MAGIC.length + IV_BYTES);
  const tag = Buffer.alloc(TAG_BYTES);
  try {
    await handle.read(head, 0, head.length, 0);
    await handle.read(tag, 0, TAG_BYTES, size - TAG_BYTES);
  } finally {
    await handle.close();
  }
  if (!head.subarray(0, MAGIC.length).equals(MAGIC)) throw new BackupError(`${path} is not an encrypted backup.`);
  const decipher = createDecipheriv('aes-256-gcm', key, head.subarray(MAGIC.length));
  decipher.setAuthTag(tag);
  const bodyEnd = size - TAG_BYTES - 1;
  const body =
    bodyEnd < head.length
      ? Readable.from([])
      : createReadStream(path, { start: head.length, end: bodyEnd });
  try {
    await pipeline(body, decipher, target);
  } catch (error) {
    throw new BackupError(`${path} failed authentication: wrong key, or the file was altered.`, { cause: error });
  }
}

/** SHA-256 of a file, to check an artifact against its manifest before restoring. */
export async function fileSha256(path: string): Promise<string> {
  const { stream, result } = digest();
  stream.resume();
  await pipeline(createReadStream(path), stream);
  return result().sha256;
}

/** Spawns a command and fails with its stderr if it exits non-zero. */
export function run(command: string, args: string[], stdio: 'pipe-out' | 'pipe-in', env: Record<string, string> = {}) {
  const child: ChildProcess = spawn(command, args, {
    env: { ...process.env, ...env },
    stdio: stdio === 'pipe-out' ? ['ignore', 'pipe', 'pipe'] : ['pipe', 'ignore', 'pipe'],
  });
  let stderr = '';
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  const done = new Promise<void>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code) =>
      code === 0 ? resolve() : reject(new BackupError(`${command} ${args.slice(0, 3).join(' ')} … exited ${code}: ${stderr.trim()}`)),
    );
  });
  return { child, done };
}

export interface BackupManifest {
  format: 'affiliate-autopilot-backup/1';
  createdAt: string;
  artifacts: { name: string; kind: 'postgres' | 'files'; source: string; sha256: string; bytes: number }[];
  /** The application migration ledger at backup time. */
  migrations: { name: string; checksum: string }[];
}
