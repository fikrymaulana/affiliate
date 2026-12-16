import type { Queryable } from '@autopilot/database';
import type { DomainContext } from './shared.js';

export interface AuditEntry {
  action: string;
  resourceType: string;
  resourceId?: string | null;
  marketId?: string | null;
  details?: Record<string, unknown>;
}

/** Writes an audit row. Call inside the same transaction as the change it records. */
export async function recordAudit(
  db: Queryable,
  ctx: DomainContext,
  entry: AuditEntry,
): Promise<void> {
  await db.query(
    `INSERT INTO audit_logs (actor_type, actor_id, action, resource_type, resource_id, market_id, trace_id, details)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      ctx.actor.type,
      ctx.actor.id,
      entry.action,
      entry.resourceType,
      entry.resourceId ?? null,
      entry.marketId ?? null,
      isUuid(ctx.traceId) ? ctx.traceId : null,
      {
        actorName: ctx.actor.name,
        ...(ctx.traceId ? { correlationId: ctx.traceId } : {}),
        ...entry.details,
      },
    ],
  );
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function isUuid(value: string | undefined): value is string {
  return value !== undefined && UUID.test(value);
}
