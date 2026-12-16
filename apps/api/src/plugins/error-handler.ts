import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import fp from 'fastify-plugin';
import { ZodError } from 'zod';
import type { ErrorBody } from '@autopilot/contracts';
import { isAppError } from '@autopilot/observability';

interface PgError extends Error {
  code: string;
  constraint?: string;
  severity?: string;
}

function isPgError(error: unknown): error is PgError {
  return (
    error instanceof Error &&
    typeof (error as PgError).code === 'string' &&
    /^[0-9A-Z]{5}$/.test((error as PgError).code) &&
    typeof (error as PgError).severity === 'string'
  );
}

/**
 * Maps integrity errors raised by PostgreSQL (unique, foreign-key, check constraints and the
 * market-currency trigger) to client errors. Only constraint names are exposed, never SQL.
 */
export function mapDatabaseError(error: unknown): {
  status: number;
  code: string;
  message: string;
  retryable: boolean;
  details?: Record<string, unknown>;
} | null {
  if (!isPgError(error)) return null;
  const details = error.constraint ? { constraint: error.constraint } : undefined;
  switch (error.code) {
    case '23505':
      return {
        status: 409,
        code: 'DUPLICATE',
        message: 'A resource with the same unique key already exists.',
        retryable: false,
        ...(details && { details }),
      };
    case '23503':
      return {
        status: 400,
        code: 'INVALID_REFERENCE',
        message:
          'A referenced resource does not exist or belongs to a different market or account.',
        retryable: false,
        ...(details && { details }),
      };
    case '23514':
      return {
        status: 400,
        code: 'CONSTRAINT_VIOLATION',
        // The currency trigger's own message is safe and specific; generic CHECK messages are not shown.
        message: error.constraint
          ? `The request violates constraint ${error.constraint}.`
          : error.message,
        retryable: false,
        ...(details && { details }),
      };
    case '23502':
      return {
        status: 400,
        code: 'CONSTRAINT_VIOLATION',
        message: 'A required value is missing.',
        retryable: false,
      };
    case '22P02':
    case '22007':
    case '22008':
      return {
        status: 400,
        code: 'VALIDATION_FAILED',
        message: 'A value has an invalid format.',
        retryable: false,
      };
    case '40001':
    case '40P01':
      return {
        status: 409,
        code: 'CONCURRENT_UPDATE',
        message: 'The request conflicted with a concurrent update; retry it.',
        retryable: true,
      };
    default:
      return null;
  }
}

function send(
  reply: FastifyReply,
  request: FastifyRequest,
  status: number,
  body: Omit<ErrorBody, 'correlationId'>,
) {
  return reply.status(status).send({ ...body, correlationId: request.id } satisfies ErrorBody);
}

/**
 * Every error leaves the API in the `Error` shape from openapi.yaml. Unexpected errors are logged
 * in full but reported to the client only as INTERNAL_ERROR, so internals never leak.
 */
export const errorHandler = fp((app: FastifyInstance) => {
  app.setErrorHandler((error: FastifyError | Error, request, reply) => {
    if (isAppError(error)) {
      if (error.statusCode === 401) reply.header('www-authenticate', 'Bearer');
      // Client errors are expected outcomes: log the code, not a stack trace.
      if (error.statusCode >= 500)
        request.log.error({ err: error, code: error.code }, 'request failed');
      else request.log.info({ code: error.code, statusCode: error.statusCode }, 'request rejected');
      return send(reply, request, error.statusCode, {
        code: error.code,
        message: error.message,
        retryable: error.retryable,
        ...(error.provider ? { provider: error.provider } : {}),
        ...(error.actionRequired ? { actionRequired: error.actionRequired } : {}),
        ...(error.details ? { details: error.details } : {}),
        ...error.extensions,
      });
    }

    if (error instanceof ZodError || ('validation' in error && error.validation)) {
      const issues = error instanceof ZodError ? error.issues : error.validation;
      request.log.info({ issues }, 'request validation failed');
      return send(reply, request, 400, {
        code: 'VALIDATION_FAILED',
        message: 'The request is invalid.',
        retryable: false,
        details: { issues },
      });
    }

    const database = mapDatabaseError(error);
    if (database) {
      request.log.info(
        { code: database.code, sqlState: (error as PgError).code },
        'database constraint rejected request',
      );
      return send(reply, request, database.status, {
        code: database.code,
        message: database.message,
        retryable: database.retryable,
        ...(database.details ? { details: database.details } : {}),
      });
    }

    // Fastify's own client errors (malformed JSON, unsupported media type, body too large).
    const status = 'statusCode' in error ? error.statusCode : undefined;
    if (typeof status === 'number' && status >= 400 && status < 500) {
      request.log.info({ err: error }, 'client error');
      return send(reply, request, status, {
        code:
          status === 413
            ? 'PAYLOAD_TOO_LARGE'
            : status === 415
              ? 'UNSUPPORTED_MEDIA_TYPE'
              : 'BAD_REQUEST',
        message: error.message,
        retryable: false,
      });
    }

    request.log.error({ err: error }, 'unhandled error');
    return send(reply, request, 500, {
      code: 'INTERNAL_ERROR',
      message: 'An unexpected error occurred.',
      retryable: true,
    });
  });

  app.setNotFoundHandler((request, reply) =>
    send(reply, request, 404, {
      code: 'NOT_FOUND',
      message: 'Resource not found.',
      retryable: false,
    }),
  );
});
