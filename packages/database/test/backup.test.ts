import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { decryptFromFile, encryptToFile, fileSha256, parseBackupKey } from '../src/backup.js';

function sink() {
  const chunks: Buffer[] = [];
  const stream = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      chunks.push(chunk);
      callback();
    },
  });
  return { stream, data: () => Buffer.concat(chunks) };
}

describe('backup encryption', () => {
  let dir: string;
  const key = randomBytes(32);
  const payload = randomBytes(300_000);

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'aa-backup-'));
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('round-trips a stream and reports the checksum of the encrypted file', async () => {
    const path = join(dir, 'a.enc');
    const result = await encryptToFile(Readable.from([payload.subarray(0, 1000), payload.subarray(1000)]), path, key);
    expect(result.bytes).toBe(5 + 12 + payload.length + 16);
    expect(await fileSha256(path)).toBe(result.sha256);
    expect((await readFile(path)).includes(payload.subarray(0, 64))).toBe(false);
    const out = sink();
    await decryptFromFile(path, out.stream, key);
    expect(out.data().equals(payload)).toBe(true);
  });

  it('refuses a wrong key, an altered byte or a truncated file', async () => {
    const path = join(dir, 'b.enc');
    await encryptToFile(Readable.from([payload]), path, key);
    await expect(decryptFromFile(path, sink().stream, randomBytes(32))).rejects.toThrow(/failed authentication/);

    const altered = await readFile(path);
    altered[1000] = (altered[1000] ?? 0) ^ 0xff;
    await writeFile(join(dir, 'c.enc'), altered);
    await expect(decryptFromFile(join(dir, 'c.enc'), sink().stream, key)).rejects.toThrow(/failed authentication/);

    await writeFile(join(dir, 'd.enc'), await readFile(path));
    await truncate(join(dir, 'd.enc'), 5000);
    await expect(decryptFromFile(join(dir, 'd.enc'), sink().stream, key)).rejects.toThrow(/failed authentication/);
  });

  it('encrypts an empty source', async () => {
    const path = join(dir, 'e.enc');
    await encryptToFile(Readable.from([]), path, key);
    const out = sink();
    await decryptFromFile(path, out.stream, key);
    expect(out.data().length).toBe(0);
  });

  it('accepts 32-byte hex or base64 keys only', () => {
    expect(parseBackupKey('ab'.repeat(32)).length).toBe(32);
    expect(parseBackupKey(randomBytes(32).toString('base64')).length).toBe(32);
    expect(() => parseBackupKey(undefined)).toThrow(/not set/);
    expect(() => parseBackupKey('short')).toThrow(/32 bytes/);
  });
});
