import { describe, expect, it } from 'vitest';
import { mapDatabaseError } from '../src/plugins/error-handler.js';
import { canonicalJson } from '../src/plugins/idempotency.js';

describe('canonicalJson', () => {
  it('is independent of key order and ignores undefined', () => {
    expect(canonicalJson({ b: 1, a: { d: [1, { y: 2, x: 1 }], c: undefined } })).toBe(
      canonicalJson({ a: { d: [1, { x: 1, y: 2 }] }, b: 1 }),
    );
  });

  it('distinguishes different values and array order', () => {
    expect(canonicalJson({ a: [1, 2] })).not.toBe(canonicalJson({ a: [2, 1] }));
    expect(canonicalJson({ a: '1' })).not.toBe(canonicalJson({ a: 1 }));
    expect(canonicalJson(null)).toBe('null');
  });
});

describe('mapDatabaseError', () => {
  const pgError = (code: string, extra: Record<string, unknown> = {}) =>
    Object.assign(new Error('raw message with internals'), { code, severity: 'ERROR', ...extra });

  it.each([
    ['23505', 409, 'DUPLICATE'],
    ['23503', 400, 'INVALID_REFERENCE'],
    ['23514', 400, 'CONSTRAINT_VIOLATION'],
    ['23502', 400, 'CONSTRAINT_VIOLATION'],
    ['22P02', 400, 'VALIDATION_FAILED'],
    ['40001', 409, 'CONCURRENT_UPDATE'],
  ])('maps SQLSTATE %s to %i %s', (code, status, apiCode) => {
    expect(mapDatabaseError(pgError(code, { constraint: 'some_constraint' }))).toMatchObject({
      status,
      code: apiCode,
    });
  });

  it('names the constraint but never leaks the raw message of a CHECK failure', () => {
    const mapped = mapDatabaseError(pgError('23514', { constraint: 'chk_x' }));
    expect(mapped?.message).toBe('The request violates constraint chk_x.');
  });

  it('passes through the currency trigger message, which has no constraint name', () => {
    const mapped = mapDatabaseError(
      Object.assign(new Error('currency USD does not match market currency IDR'), {
        code: '23514',
        severity: 'ERROR',
      }),
    );
    expect(mapped?.message).toBe('currency USD does not match market currency IDR');
  });

  it('ignores errors that are not from PostgreSQL or not integrity errors', () => {
    expect(mapDatabaseError(new Error('plain'))).toBeNull();
    expect(mapDatabaseError(pgError('57P01'))).toBeNull();
  });
});
