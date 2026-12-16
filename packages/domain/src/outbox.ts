import type { Pool, Queryable } from '@autopilot/database';

export interface OutboxEvent {
  aggregateType: string;
  aggregateId: string;
  eventType: string;
  payload: Record<string, unknown>;
}

/** Records an event in the same transaction as the state change that caused it. */
export async function enqueueEvent(db: Queryable, event: OutboxEvent): Promise<string> {
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO outbox_events (aggregate_type, aggregate_id, event_type, payload)
     VALUES ($1, $2, $3, $4) RETURNING id`,
    [event.aggregateType, event.aggregateId, event.eventType, event.payload],
  );
  return (rows[0] as { id: string }).id;
}

export interface PendingEvent extends OutboxEvent {
  id: string;
  attempts: number;
}

export type Deliver = (event: PendingEvent) => Promise<void>;

const MAX_BACKOFF_SECONDS = 300;

/**
 * Delivers up to `limit` due events. Rows are locked with SKIP LOCKED so several relays can run.
 * A delivered event is marked published; a failed one is retried later with exponential backoff.
 * Delivery must be idempotent per event id (the relay uses it as the queue job id).
 */
export async function relayOutbox(
  pool: Pool,
  deliver: Deliver,
  limit = 50,
): Promise<{ delivered: number; failed: number }> {
  const client = await pool.connect();
  let delivered = 0;
  let failed = 0;
  try {
    await client.query('BEGIN');
    const { rows } = await client.query<PendingEvent>(
      `SELECT id, aggregate_type AS "aggregateType", aggregate_id AS "aggregateId",
              event_type AS "eventType", payload, attempts
         FROM outbox_events
        WHERE published_at IS NULL AND available_at <= now()
        ORDER BY available_at, created_at
        LIMIT $1
        FOR UPDATE SKIP LOCKED`,
      [limit],
    );
    for (const event of rows) {
      try {
        await deliver(event);
        await client.query(
          'UPDATE outbox_events SET published_at = now(), last_error = NULL WHERE id = $1',
          [event.id],
        );
        delivered += 1;
      } catch (error) {
        const delay = Math.min(2 ** event.attempts, MAX_BACKOFF_SECONDS);
        await client.query(
          `UPDATE outbox_events
              SET attempts = attempts + 1,
                  available_at = now() + make_interval(secs => $2),
                  last_error = $3
            WHERE id = $1`,
          [event.id, delay, error instanceof Error ? error.message : String(error)],
        );
        failed += 1;
      }
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
  return { delivered, failed };
}
