import { describe, expect, it } from 'vitest';
import { AppError } from '@autopilot/observability';
import { decodeCursor, encodeCursor, keyset, sortKey, SqlFilter, toPage } from '../src/index.js';

describe('SqlFilter', () => {
  it('numbers placeholders in order and keeps values out of the SQL', () => {
    const filter = new SqlFilter()
      .where('m.code = ?', "ID'; DROP TABLE x; --")
      .whereIf(undefined, 'p.niche_id = ?')
      .whereIf('discovered', 'p.lifecycle_status = ?');
    expect(filter.toSql()).toBe('WHERE m.code = $1 AND p.lifecycle_status = $2');
    expect(filter.params).toEqual(["ID'; DROP TABLE x; --", 'discovered']);
  });

  it('produces no WHERE when empty', () => {
    expect(new SqlFilter().toSql()).toBe('');
  });

  it('rejects placeholder/value count mismatches', () => {
    expect(() => new SqlFilter().where('a = ? AND b = ?', 1)).toThrow();
    expect(() => new SqlFilter().where('a = ?', 1, 2)).toThrow();
  });
});

describe('cursors', () => {
  it('round-trip', () => {
    const cursor = encodeCursor(['2026-12-16T00:00:00.000Z', 'abc']);
    expect(decodeCursor(cursor, 2)).toEqual(['2026-12-16T00:00:00.000Z', 'abc']);
  });

  it.each(['not-base64!', encodeCursor(['only-one']), encodeCursor([{}, 'x'] as never)])(
    'reject malformed cursor %s with a 400 AppError',
    (cursor) => {
      try {
        decodeCursor(cursor, 2);
        expect.unreachable();
      } catch (error) {
        expect(error).toBeInstanceOf(AppError);
        expect((error as AppError).statusCode).toBe(400);
      }
    },
  );

  it('keyset adds the cursor condition and fetches limit + 1', () => {
    const filter = new SqlFilter().where('x = ?', 1);
    const tail = keyset(
      filter,
      { limit: 10, cursor: encodeCursor(['2026-01-01T00:00:00Z', 'id-1']) },
      { sort: 't.created_at', sortType: 'timestamptz', id: 't.id' },
    );
    expect(filter.toSql()).toBe('WHERE x = $1 AND (t.created_at, t.id) < ($2::timestamptz, $3::uuid)');
    expect(tail).toBe('ORDER BY t.created_at DESC, t.id DESC LIMIT $4');
    expect(filter.params[3]).toBe(11);
  });

  it('toPage trims the probe row and emits a cursor only when more rows exist', () => {
    const rows = [1, 2, 3].map((n) => ({ n, sort_key: `2026-01-0${n} 00:00:00.123456+00`, id: `id${n}` }));
    const full = toPage(rows, { limit: 2 }, (r) => r.n);
    expect(full.items).toEqual([1, 2]);
    expect(decodeCursor(full.nextCursor ?? '', 2)).toEqual(['2026-01-02 00:00:00.123456+00', 'id2']);
    expect(toPage(rows.slice(0, 2), { limit: 2 }, (r) => r.n).nextCursor).toBeNull();
  });

  it('sortKey selects the sort column as text', () => {
    expect(sortKey({ sort: 'p.created_at', sortType: 'timestamptz', id: 'p.id' })).toBe(
      'p.created_at::text AS sort_key',
    );
  });
});
