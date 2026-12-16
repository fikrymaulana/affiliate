import { describe, expect, it } from 'vitest';
import { MigrationError, migrationBody, readMigrations } from '../src/index.js';
import { defaultMigrationsDir } from '../src/index.js';

describe('migrationBody', () => {
  it('strips a single outer BEGIN/COMMIT wrapper', () => {
    const body = migrationBody('x.sql', 'BEGIN;\nCREATE TABLE t (id int);\nCOMMIT;\n');
    expect(body).toBe('CREATE TABLE t (id int);');
  });

  it('keeps leading comments when stripping the wrapper', () => {
    const body = migrationBody('x.sql', '-- note\nBEGIN;\nSELECT 1;\nCOMMIT;\n');
    expect(body).toBe('-- note\nSELECT 1;');
  });

  it('allows comments after the closing COMMIT', () => {
    const body = migrationBody('x.sql', 'BEGIN;\nSELECT 1;\nCOMMIT;\n-- trailing note\n');
    expect(body).toBe('SELECT 1;');
  });

  it('accepts files without a wrapper', () => {
    expect(migrationBody('x.sql', 'SELECT 1;\n')).toBe('SELECT 1;\n');
  });

  it('allows END; inside PL/pgSQL bodies', () => {
    const sql = 'CREATE FUNCTION f() RETURNS void LANGUAGE plpgsql AS $$\nBEGIN\n  NULL;\nEND;\n$$;\n';
    expect(() => migrationBody('x.sql', sql)).not.toThrow();
  });

  it.each([
    'BEGIN;\nSELECT 1;\nCOMMIT;\nBEGIN;\nSELECT 2;\nCOMMIT;\n',
    'SELECT 1;\nCOMMIT;\n',
    'BEGIN;\nSELECT 1;\nROLLBACK;\nCOMMIT;\n',
  ])('rejects other transaction control: %j', (sql) => {
    expect(() => migrationBody('x.sql', sql)).toThrow(MigrationError);
  });
});

describe('repository migrations', () => {
  it('are readable, checksummed and numbered contiguously from 001', async () => {
    const files = await readMigrations(defaultMigrationsDir());
    expect(files[0]?.name).toBe('001_initial_schema.sql');
    files.forEach((file, index) => {
      expect(file.name).toMatch(/^\d{3}_[a-z0-9_]+\.sql$/);
      expect(Number(file.name.slice(0, 3)), `${file.name} is out of sequence`).toBe(index + 1);
      expect(file.sha256).toMatch(/^[a-f0-9]{64}$/);
    });
  });
});
