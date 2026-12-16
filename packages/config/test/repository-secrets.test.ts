import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { findRepoRoot } from '../src/index.js';

const root = findRepoRoot();
const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' })
  .split('\0')
  .filter(Boolean);

/** Real credential shapes; test fixtures use obviously fake values that do not match these. */
const PATTERNS: [string, RegExp][] = [
  ['API key', /aak_[0-9a-f]{12}_[A-Za-z0-9_-]{43}/],
  ['private key', /-----BEGIN (?:RSA |EC |OPENSSH |DSA |)PRIVATE KEY-----/],
  ['AWS access key', /\bAKIA[0-9A-Z]{16}\b/],
  ['Telegram bot token', /\b\d{8,10}:AA[A-Za-z0-9_-]{33}\b/],
  ['GitHub token', /\bgh[pousr]_[A-Za-z0-9]{36,}\b/],
  [
    'bearer header with a value',
    /Authorization:\s*Bearer\s+(?!\$|<|\{|aak_\.\.\.)[A-Za-z0-9_-]{20,}/i,
  ],
];

/** Placeholders allowed for secret-named variables in committed env templates. */
const PLACEHOLDER = /^(?:|replace-with-[a-z0-9-]+|change-me)$/;

describe('repository secret scan', () => {
  it('tracks no environment file other than the template', () => {
    expect(
      tracked.filter((f) => /(^|\/)\.env(\.|$)/.test(f) && !f.endsWith('.env.example')),
    ).toEqual([]);
    expect(
      execFileSync('git', ['check-ignore', '.env'], { cwd: root, encoding: 'utf8' }).trim(),
    ).toBe('.env');
  });

  it('finds no credential in any tracked file', () => {
    const hits: string[] = [];
    for (const file of tracked) {
      const path = join(root, file);
      const size = existsSync(path) ? statSync(path).size : -1; // -1: deleted in the working tree
      if (size < 0 || size > 2_000_000) continue;
      const text = readFileSync(path);
      if (text.includes(0)) continue; // binary
      const content = text.toString('utf8');
      for (const [name, pattern] of PATTERNS)
        if (pattern.test(content)) hits.push(`${file}: ${name}`);
    }
    expect(hits).toEqual([]);
  });

  it('leaves every secret in .env.example as a placeholder', () => {
    const template = readFileSync(join(root, '.env.example'), 'utf8');
    const values = [
      ...template.matchAll(/^([A-Z0-9_]*(?:SECRET|PASSWORD|TOKEN|_KEY)[A-Z0-9_]*)=(.*)$/gm),
    ];
    expect(values.length).toBeGreaterThan(2);
    expect(
      values
        .filter(([, , value]) => !PLACEHOLDER.test((value ?? '').trim()))
        .map(([, name]) => name),
    ).toEqual([]);
  });
});
