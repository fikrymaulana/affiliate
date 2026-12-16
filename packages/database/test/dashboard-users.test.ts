import { describe, expect, it } from 'vitest';
import {
  hashPassword,
  normalizeUsername,
  PasswordPolicyError,
  validUsername,
  verifyPassword,
} from '../src/dashboard-users.js';

describe('dashboard passwords', () => {
  it('hashes with scrypt and a random salt, and verifies', async () => {
    const a = await hashPassword('correct horse battery staple');
    const b = await hashPassword('correct horse battery staple');
    expect(a).toMatch(/^scrypt\$32768\$8\$1\$[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+$/);
    expect(a).not.toBe(b);
    expect(await verifyPassword('correct horse battery staple', a)).toBe(true);
    expect(await verifyPassword('correct horse battery stapl', a)).toBe(false);
  });

  it('treats composed and decomposed Unicode as the same password', async () => {
    const hash = await hashPassword('kata sandi café panjang');
    expect(await verifyPassword('kata sandi café panjang', hash)).toBe(true);
  });

  it('enforces a minimum length', async () => {
    await expect(hashPassword('short')).rejects.toBeInstanceOf(PasswordPolicyError);
  });

  it('rejects malformed stored hashes instead of throwing', async () => {
    expect(await verifyPassword('anything at all', 'bcrypt$whatever')).toBe(false);
    expect(await verifyPassword('anything at all', '')).toBe(false);
  });

  it('normalizes and validates usernames', () => {
    expect(normalizeUsername('  Fikry.M ')).toBe('fikry.m');
    expect(validUsername('Fikry.M')).toBe(true);
    expect(validUsername('ab')).toBe(false);
    expect(validUsername('has space')).toBe(false);
    expect(validUsername('-leading')).toBe(false);
  });
});
