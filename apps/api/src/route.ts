import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { ApiRole } from '@autopilot/contracts';
import type { Pool } from '@autopilot/database';
import type { DomainContext } from '@autopilot/domain';
import { AppError } from '@autopilot/observability';

type Schema = z.ZodType;
type Infer<S> = S extends z.ZodType ? z.output<S> : undefined;

export interface HandlerContext<P, Q, B> {
  params: Infer<P>;
  query: Infer<Q>;
  body: Infer<B>;
  request: FastifyRequest;
  reply: FastifyReply;
  /** Actor and pool for domain calls. */
  domain: DomainContext;
  /** The validated Idempotency-Key of a write request. */
  idempotencyKey: string;
}

export interface RouteSpec<
  P extends Schema | undefined,
  Q extends Schema | undefined,
  B extends Schema | undefined,
  R extends Schema,
> {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  /** Fastify path, e.g. `/accounts/:accountId` (OpenAPI `/accounts/{accountId}`). */
  url: string;
  /** API-client roles allowed to call the route; must equal the operation's `x-roles`. */
  roles: readonly ApiRole[];
  params?: P;
  query?: Q;
  body?: B;
  response: R;
  /** Success status, or a function of the handler result (e.g. 201 created vs 200 existing). */
  status?: number | ((result: z.input<R>) => number);
  /** Overrides the app body limit for this route (bytes). */
  bodyLimit?: number;
  handler: (ctx: HandlerContext<P, Q, B>) => Promise<z.input<R>>;
}

/** Registered routes, used by the contract test to compare against openapi.yaml. */
export interface RegisteredRoute {
  method: string;
  url: string;
  roles: readonly ApiRole[];
}

export class ResponseContractError extends Error {
  constructor(url: string, issues: z.core.$ZodIssue[]) {
    super(`Response for ${url} does not match its contract: ${JSON.stringify(issues)}`);
    this.name = 'ResponseContractError';
  }
}

function parse<S extends Schema | undefined>(schema: S, value: unknown): Infer<S> {
  return (schema ? schema.parse(value) : undefined) as Infer<S>;
}

/**
 * Registers a route whose params, query and body are validated with Zod and whose response is
 * checked against its contract schema. A response that fails its schema is a server bug and is
 * reported as a 500, not as a client error.
 */
export function defineRoute<
  P extends Schema | undefined,
  Q extends Schema | undefined,
  B extends Schema | undefined,
  R extends Schema,
>(
  app: FastifyInstance,
  pool: Pool,
  registry: RegisteredRoute[],
  spec: RouteSpec<P, Q, B, R>,
): void {
  registry.push({ method: spec.method, url: spec.url, roles: spec.roles });
  app.route({
    method: spec.method,
    url: spec.url,
    config: { roles: spec.roles },
    ...(spec.bodyLimit ? { bodyLimit: spec.bodyLimit } : {}),
    handler: async (request, reply) => {
      const principal = request.principal;
      if (!principal)
        throw new AppError('UNAUTHENTICATED', 'Missing or invalid API key.', { statusCode: 401 });
      const result = await spec.handler({
        // An absent schema is `undefined` for its type parameter, so narrowing here is exact.
        params: parse(spec.params as P, request.params),
        query: parse(spec.query as Q, request.query),
        body: parse(spec.body as B, request.body ?? {}),
        request,
        reply,
        domain: {
          pool,
          actor: { type: principal.role, id: principal.id, name: principal.name },
          traceId: request.id,
        },
        idempotencyKey: request.idempotencyKey ?? '',
      });
      const checked = spec.response.safeParse(result);
      if (!checked.success) throw new ResponseContractError(spec.url, checked.error.issues);
      const status = typeof spec.status === 'function' ? spec.status(result) : (spec.status ?? 200);
      return reply.status(status).send(checked.data);
    },
  });
}

/** Standard `{ limit, cursor }` query fields, merged into route query schemas. */
export const pageQuery = {
  limit: z.coerce.number().int().min(1).max(100).default(25),
  cursor: z.string().min(1).max(512).optional(),
};

export const idParam = <K extends string>(name: K) =>
  z.object({ [name]: z.uuid() } as Record<K, z.ZodUUID>);
