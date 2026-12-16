import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { InvalidBlobKeyError, LocalFsBlobStore } from '../src/index.js';

describe('LocalFsBlobStore', () => {
  let root: string;
  let store: LocalFsBlobStore;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'aa-blobs-'));
    store = new LocalFsBlobStore(root);
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('stores content-addressed blobs and reads them back', async () => {
    const blob = await store.put('imports/id/products', Buffer.from('a,b\n1,2\n'), 'csv');
    expect(blob.key).toMatch(/^imports\/id\/products\/[a-f0-9]{64}\.csv$/);
    expect(blob.sizeBytes).toBe(8);
    expect((await store.get(blob.key)).toString()).toBe('a,b\n1,2\n');
    expect(await store.exists(blob.key)).toBe(true);
  });

  it('returns the same key for the same content', async () => {
    const a = await store.put('x', Buffer.from('same'));
    const b = await store.put('x', Buffer.from('same'));
    expect(b).toEqual(a);
  });

  it.each(['../escape', '/abs', 'a/../../b', 'UPPER', 'x/'])(
    'rejects unsafe prefix %j',
    async (prefix) => {
      await expect(store.put(prefix, Buffer.from('x'))).rejects.toThrow(InvalidBlobKeyError);
    },
  );

  it.each(['../../etc/passwd', `x/${'a'.repeat(64)}/../../y`, 'x/not-a-hash'])(
    'rejects unsafe key %j',
    async (key) => {
      await expect(store.get(key)).rejects.toThrow(InvalidBlobKeyError);
    },
  );
});
