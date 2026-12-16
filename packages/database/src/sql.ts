import { AppError } from '@autopilot/observability';
import type { Pool, PoolClient } from './pool.js';

/** Anything that can run a query: the pool, or a client inside a transaction. */
export type Queryable = Pick<Pool, 'query'> | PoolClient;

/** A pool, or a client already inside a transaction (writes then nest as savepoints). */
export type TransactionSource = Pool | PoolClient;

const isClient = (db: TransactionSource): db is PoolClient =>
  typeof (db as Partial<PoolClient>).release === 'function';

let savepoints = 0;

/**
 * Runs `fn` in a transaction. Given a client that is already inside a transaction, it runs in a
 * savepoint instead, so a failure undoes only this unit of work (used by row-by-row imports).
 */
export async function withTransaction<T>(db: TransactionSource, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  if (isClient(db)) {
    const name = `sp_${(savepoints += 1)}`;
    await db.query(`SAVEPOINT ${name}`);
    try {
      const result = await fn(db);
      await db.query(`RELEASE SAVEPOINT ${name}`);
      return result;
    } catch (error) {
      await db.query(`ROLLBACK TO SAVEPOINT ${name}`).catch(() => undefined);
      throw error;
    }
  }
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Collects parameterized WHERE clauses. Clauses use `?` placeholders, which are numbered in the
 * order values are added, so user input never reaches the SQL text.
 */
export class SqlFilter {
  readonly params: unknown[];
  private readonly clauses: string[] = [];

  /** Pass another filter's `params` to continue its placeholder numbering (e.g. outer query). */
  constructor(params: unknown[] = []) {
    this.params = params;
  }

  /** Adds a parameter and returns its placeholder (`$n`). */
  param(value: unknown): string {
    this.params.push(value);
    return `$${this.params.length}`;
  }

  where(clause: string, ...values: unknown[]): this {
    let index = 0;
    this.clauses.push(
      clause.replace(/\?/g, () => {
        if (index >= values.length) throw new Error(`missing value for placeholder in: ${clause}`);
        return this.param(values[index++]);
      }),
    );
    if (index !== values.length) throw new Error(`too many values for: ${clause}`);
    return this;
  }

  /** Adds the clause only when `value` is not undefined. */
  whereIf(value: unknown, clause: string): this {
    return value === undefined ? this : this.where(clause, value);
  }

  toSql(): string {
    return this.clauses.length ? `WHERE ${this.clauses.join(' AND ')}` : '';
  }
}

export interface PageRequest {
  limit: number;
  cursor?: string | undefined;
}

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

export function encodeCursor(values: (string | number)[]): string {
  return Buffer.from(JSON.stringify(values)).toString('base64url');
}

export function decodeCursor(cursor: string, arity: number): (string | number)[] {
  try {
    const values: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (
      Array.isArray(values) &&
      values.length === arity &&
      values.every((v) => typeof v === 'string' || typeof v === 'number')
    ) {
      return values;
    }
  } catch {
    // fall through
  }
  throw new AppError('INVALID_CURSOR', 'The pagination cursor is invalid.', { statusCode: 400 });
}

export interface KeysetOptions {
  /** Sort column expression, e.g. `p.created_at`. Sorted descending, ties broken by id. */
  sort: string;
  /** Postgres type of the sort column, used to cast the cursor value. */
  sortType: 'timestamptz' | 'numeric';
  id: string;
}

/**
 * Select-list expression for the cursor sort value. Queries must select it `AS sort_key`.
 * The value is cast to text so timestamps keep microsecond precision; a JS Date would truncate
 * to milliseconds and the next page would skip rows that differ only in microseconds.
 */
export function sortKey(options: KeysetOptions): string {
  return `${options.sort}::text AS sort_key`;
}

export interface KeysetRow {
  sort_key: string;
  id: string;
}

/**
 * Applies a descending keyset page: adds the cursor condition to `filter` and returns the
 * ORDER BY / LIMIT tail. Fetches one extra row to know whether another page exists.
 */
export function keyset(filter: SqlFilter, page: PageRequest, options: KeysetOptions): string {
  if (page.cursor) {
    const [sortValue, id] = decodeCursor(page.cursor, 2);
    filter.where(`(${options.sort}, ${options.id}) < (?::${options.sortType}, ?::uuid)`, sortValue, id);
  }
  return `ORDER BY ${options.sort} DESC, ${options.id} DESC LIMIT ${filter.param(page.limit + 1)}`;
}

/** Trims the extra row fetched by `keyset` and builds the next cursor from the last item. */
export function toPage<R extends KeysetRow, T>(
  rows: R[],
  page: PageRequest,
  map: (row: R) => T,
  cursorOf: (row: R) => (string | number)[] = (row) => [row.sort_key, row.id],
): Page<T> {
  const hasMore = rows.length > page.limit;
  const kept = hasMore ? rows.slice(0, page.limit) : rows;
  const last = kept[kept.length - 1];
  return {
    items: kept.map(map),
    nextCursor: hasMore && last !== undefined ? encodeCursor(cursorOf(last)) : null,
  };
}
