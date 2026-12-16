import { z } from 'zod';

export const Uuid = z.uuid();
export const DateTime = z.iso.datetime({ offset: true });
export const DateOnly = z.iso.date();
export const CurrencyCode = z.string().regex(/^[A-Z]{3}$/);
/** Non-negative decimal amount with up to two fraction digits, as a string. */
export const Decimal = z.string().regex(/^\d+(\.\d{1,2})?$/);
export const Rate = z.number().min(0).max(1);
export const ScoreValue = z.number().min(0).max(100);
export const NullableScore = ScoreValue.nullable();
export const Version = z.number().int().min(1);
export const JsonObject = z.record(z.string(), z.unknown());

export const Limit = z.coerce.number().int().min(1).max(100).default(25);
export const Cursor = z.string().min(1).max(512);

export function page<T extends z.ZodType>(item: T) {
  return z.object({ items: z.array(item), nextCursor: z.string().nullable() });
}

/** Query-string boolean: only the literal strings "true" and "false" are accepted. */
export const QueryBoolean = z.enum(['true', 'false']).transform((value) => value === 'true');
