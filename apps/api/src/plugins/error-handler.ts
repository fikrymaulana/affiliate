import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import fp from 'fastify-plugin';
import { ZodError } from 'zod';
import type { ErrorBody } from '@autopilot/contracts';
import { isAppError } from '@autopilot/observability';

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
