import { describe, expect, it } from 'vitest';
import { generateApiKey, parseApiKey, secretMatches } from '../src/index.js';

describe('API keys', () => {
  it('generates parseable keys whose secret matches the stored hash', () => {
    const { key, prefix, hash } = generateApiKey();
    const parsed = parseApiKey(key);
    expect(parsed?.prefix).toBe(prefix);
    expect(secretMatches(parsed?.secret ?? '', hash)).toBe(true);
    expect(hash).not.toContain(parsed?.secret);
  });

  it('generates unique keys', () => {
    expect(generateApiKey().key).not.toBe(generateApiKey().key);
  });

  it('rejects a wrong secret', () => {
    const { hash } = generateApiKey();
    const other = parseApiKey(generateApiKey().key);
    expect(secretMatches(other?.secret ?? '', hash)).toBe(false);
  });

  it.each(['', 'Bearer x', 'aak_short_secret', `aak_ZZZZZZZZZZZZ_${'a'.repeat(43)}`])(
    'rejects malformed key %j',
    (key) => {
      expect(parseApiKey(key)).toBeNull();
    },
  );
});
