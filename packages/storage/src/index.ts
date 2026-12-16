import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';

export interface StoredBlob {
  key: string;
  sha256: string;
  sizeBytes: number;
}

/**
 * Durable storage for evidence files and media. Keys are content-addressed under a prefix, so
 * storing the same bytes twice yields the same key. Phase 5 adds an S3-compatible backend.
 */
export interface BlobStore {
  readonly kind: string;
  put(prefix: string, content: Buffer, extension?: string): Promise<StoredBlob>;
  get(key: string): Promise<Buffer>;
  exists(key: string): Promise<boolean>;
}

const PREFIX = /^[a-z0-9][a-z0-9/_-]*$/;
const EXTENSION = /^[a-z0-9]{1,8}$/;
const KEY = /^[a-z0-9][a-z0-9/_-]*\/[a-f0-9]{64}(\.[a-z0-9]{1,8})?$/;

export class InvalidBlobKeyError extends Error {
  constructor(key: string) {
    super(`Invalid blob key: ${JSON.stringify(key)}`);
    this.name = 'InvalidBlobKeyError';
  }
}

/** Local-filesystem store for development and tests. Writes are atomic (temp file + rename). */
export class LocalFsBlobStore implements BlobStore {
  readonly kind = 'local';
  private readonly root: string;

  constructor(root: string) {
    this.root = resolve(root);
  }

  private path(key: string): string {
    if (!KEY.test(key) || key.includes('..')) throw new InvalidBlobKeyError(key);
    const path = resolve(this.root, key);
    if (!path.startsWith(this.root + sep)) throw new InvalidBlobKeyError(key);
    return path;
  }

  async put(prefix: string, content: Buffer, extension?: string): Promise<StoredBlob> {
    if (!PREFIX.test(prefix) || prefix.includes('..') || prefix.endsWith('/'))
      throw new InvalidBlobKeyError(prefix);
    if (extension !== undefined && !EXTENSION.test(extension))
      throw new InvalidBlobKeyError(extension);
    const sha256 = createHash('sha256').update(content).digest('hex');
    const key = `${prefix}/${sha256}${extension ? `.${extension}` : ''}`;
    const path = this.path(key);
    if (!(await this.exists(key))) {
      await mkdir(dirname(path), { recursive: true });
      const temp = `${path}.${process.pid}.${Date.now()}.tmp`;
      await writeFile(temp, content, { mode: 0o640 });
      await rename(temp, path);
    }
    return { key, sha256, sizeBytes: content.length };
  }

  async get(key: string): Promise<Buffer> {
    return readFile(this.path(key));
  }

  async exists(key: string): Promise<boolean> {
    try {
      await stat(this.path(key));
      return true;
    } catch {
      return false;
    }
  }
}

/** Default local data directory: `<repo>/.data`, git-ignored. */
export function defaultDataDir(repoRoot: string): string {
  return join(repoRoot, '.data');
}
