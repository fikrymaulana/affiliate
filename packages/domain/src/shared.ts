import type { ApiRole, MarketCode } from '@autopilot/contracts';
import type { Queryable, TransactionSource } from '@autopilot/database';
import { AppError } from '@autopilot/observability';

export type ActorType = ApiRole | 'system' | 'provider';

/** Who is acting. Every write records it in audit_logs. */
export interface Actor {
  type: ActorType;
  id: string;
  name: string;
}

export interface DomainContext {
  /** The pool, or a client inside a transaction; writes then run as savepoints within it. */
  pool: TransactionSource;
  actor: Actor;
  traceId?: string | undefined;
}

export const SYSTEM_ACTOR: Actor = { type: 'system', id: 'system', name: 'system' };

export function notFound(resource: string): AppError {
  return new AppError('NOT_FOUND', `${resource} not found.`, { statusCode: 404 });
}

/**
 * A resource named in the request body does not exist. Reported like a failed foreign key
 * (400 INVALID_REFERENCE); 404 is reserved for the resource in the URL path.
 */
export function missingReference(resource: string): AppError {
  return new AppError('INVALID_REFERENCE', `${resource} does not exist.`, { statusCode: 400 });
}

export function conflict(
  code: string,
  message: string,
  details?: Record<string, unknown>,
): AppError {
  return new AppError(code, message, { statusCode: 409, ...(details ? { details } : {}) });
}

export function invalid(
  code: string,
  message: string,
  details?: Record<string, unknown>,
): AppError {
  return new AppError(code, message, { statusCode: 400, ...(details ? { details } : {}) });
}

export function forbidden(code: string, message: string): AppError {
  return new AppError(code, message, { statusCode: 403 });
}

export interface MarketRef {
  id: string;
  code: MarketCode;
  currency: string;
  timezone: string;
  isActive: boolean;
}

export async function findMarket(db: Queryable, code: MarketCode): Promise<MarketRef> {
  const { rows } = await db.query<MarketRef>(
    `SELECT id, code, currency, timezone, is_active AS "isActive" FROM markets WHERE code = $1`,
    [code],
  );
  if (!rows[0]) throw notFound(`Market ${code}`);
  return rows[0];
}

/** Rejects a currency that differs from the market's before the database trigger does. */
export function assertCurrency(market: MarketRef, currency: string | undefined): void {
  if (currency !== undefined && currency !== market.currency) {
    throw invalid(
      'CURRENCY_MISMATCH',
      `Currency ${currency} does not match market ${market.code} (${market.currency}).`,
    );
  }
}

// ---- row mapping helpers -------------------------------------------------------------------

export const iso = (value: Date | null): string | null => (value ? value.toISOString() : null);
export const isoRequired = (value: Date): string => value.toISOString();
export const num = (value: string | number | null): number | null =>
  value === null ? null : Number(value);
export const int = (value: string | number | null): number | null =>
  value === null ? null : Number.parseInt(String(value), 10);

/** Drops null/undefined values: for allOf-shaped responses where absent fields are omitted. */
export function compact<T extends Record<string, unknown>>(
  value: T,
): { [K in keyof T]?: Exclude<T[K], null> } {
  return Object.fromEntries(
    Object.entries(value).filter(([, v]) => v !== null && v !== undefined),
  ) as { [K in keyof T]?: Exclude<T[K], null> };
}

/** Returns `undefined` for an empty JSON object, so `{}` defaults are omitted like nulls. */
export const nonEmpty = <T extends object>(value: T | null): T | undefined =>
  value && Object.keys(value).length > 0 ? value : undefined;
