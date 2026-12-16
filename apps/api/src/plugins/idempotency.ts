import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import fp from 'fastify-plugin';
import { IdempotencyKey } from '@autopilot/contracts';
import type { Pool } from '@autopilot/database';
import { AppError } from '@autopilot/observability';

declare module 'fastify' {
  interface FastifyRequest {
    idempotencyKey: string | null;
    idempotencyRecordId: string | null;
  }
}

const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const RETENTION = '24 hours';
// A claimed key with no stored response after this long is treated as abandoned (crashed request).
const ABANDONED_AFTER = '5 minutes';

/** JSON with sorted object keys, so semantically equal bodies hash equally. */
export function canonicalJson(value: unknown): string {
  // Uploaded files are hashed, not serialized byte by byte.
  if (Buffer.isBuffer(value))
    return JSON.stringify(`sha256:${createHash('sha256').update(value).digest('hex')}`);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

interface RecordRow {
  id: string;
  request_hash: string;
  response_status: number | null;
  response_body: unknown;
}

/**
 * Idempotency-Key handling for every authenticated write (openapi.yaml conventions):
 * - first use claims the key and the response (2xx/4xx) is stored for 24 hours;
 * - a replay with the same body returns the stored response with `idempotent-replayed: true`;
 * - the same key with a different body or path is rejected with 409;
 * - a 5xx releases the key so the client can retry.
 * Keys are scoped per API client and route.
 */
export const idempotency = fp((app: FastifyInstance, options: { pool: Pool }) => {
  app.decorateRequest('idempotencyKey', null);
  app.decorateRequest('idempotencyRecordId', null);

  app.addHook('preHandler', async (request, reply) => {
    if (!WRITE_METHODS.has(request.method) || request.routeOptions.config.public) return;
    const principal = request.principal;
    if (!principal) return;

    const parsed = IdempotencyKey.safeParse(request.headers['idempotency-key']);
    if (!parsed.success) {
      throw new AppError(
        'IDEMPOTENCY_KEY_REQUIRED',
        'Writes require an Idempotency-Key header (8–255 characters).',
        {
          statusCode: 400,
        },
      );
    }
    const key = parsed.data;
    const scope = `${principal.id}:${request.method}:${request.routeOptions.url ?? request.url}`;
    const hash = createHash('sha256')
      .update(`${request.url}\n${canonicalJson(request.body ?? null)}`)
      .digest('hex');

    const claimed = await options.pool.query<{ id: string }>(
      `INSERT INTO idempotency_records (scope, idempotency_key, request_hash, expires_at)
       VALUES ($1, $2, $3, now() + interval '${RETENTION}')
       ON CONFLICT (scope, idempotency_key) DO UPDATE
          SET request_hash = EXCLUDED.request_hash, response_status = NULL, response_body = NULL,
              created_at = now(), expires_at = EXCLUDED.expires_at
        WHERE idempotency_records.expires_at < now()
           OR (idempotency_records.response_status IS NULL
               AND idempotency_records.created_at < now() - interval '${ABANDONED_AFTER}')
       RETURNING id`,
      [scope, key, hash],
    );
    if (claimed.rows[0]) {
      request.idempotencyKey = key;
      request.idempotencyRecordId = claimed.rows[0].id;
      return;
    }

    const { rows } = await options.pool.query<RecordRow>(
      'SELECT id, request_hash, response_status, response_body FROM idempotency_records WHERE scope = $1 AND idempotency_key = $2',
      [scope, key],
    );
    const existing = rows[0];
    if (!existing || existing.request_hash !== hash) {
      throw new AppError(
        'IDEMPOTENCY_KEY_REUSED',
        'This Idempotency-Key was already used for a different request.',
        {
          statusCode: 409,
        },
      );
    }
    if (existing.response_status === null) {
      throw new AppError(
        'IDEMPOTENCY_IN_PROGRESS',
        'A request with this Idempotency-Key is still being processed.',
        {
          statusCode: 409,
          retryable: true,
        },
      );
    }
    request.log.info({ idempotencyKey: key }, 'replaying stored response');
    return reply
      .header('idempotent-replayed', 'true')
      .status(existing.response_status)
      .send(existing.response_body);
  });

  app.addHook('onSend', async (request, reply, payload) => {
    const id = request.idempotencyRecordId;
    if (!id) return payload;
    request.idempotencyRecordId = null;
    if (reply.statusCode >= 500) {
      await options.pool.query('DELETE FROM idempotency_records WHERE id = $1', [id]);
    } else {
      const body: unknown =
        typeof payload === 'string' && payload.length ? JSON.parse(payload) : null;
      await options.pool.query(
        'UPDATE idempotency_records SET response_status = $2, response_body = $3 WHERE id = $1',
        [id, reply.statusCode, JSON.stringify(body)],
      );
    }
    return payload;
  });
});
