import type { FastifyInstance } from 'fastify';
import fp from 'fastify-plugin';
import type { ApiClientStore } from '@autopilot/database';
import { AppError } from '@autopilot/observability';

const unauthenticated = () =>
  new AppError('UNAUTHENTICATED', 'Missing or invalid API key.', { statusCode: 401 });

/**
 * Bearer API-key authentication with role checks. Routes are deny-by-default: registering a
 * route without `config.public` or `config.roles` fails application startup.
 */
export const auth = fp((app: FastifyInstance, options: { store: ApiClientStore }) => {
  app.decorateRequest('principal', null);

  app.addHook('onRoute', (route) => {
    const config = route.config;
    if (!config?.public && !config?.roles?.length) {
      throw new Error(
        `Route ${route.method.toString()} ${route.url} must declare config.public or config.roles`,
      );
    }
  });

  app.addHook('onRequest', async (request) => {
    const config = request.routeOptions.config;
    if (config.public) return;

    const header = request.headers.authorization;
    if (!header?.startsWith('Bearer ')) throw unauthenticated();
    const client = await options.store.authenticate(header.slice('Bearer '.length).trim());
    if (!client) throw unauthenticated();
    request.principal = client;

    // Not-found requests have no roles; they fall through to the 404 handler once authenticated.
    const roles = config.roles;
    if (roles && !roles.includes(client.role)) {
      throw new AppError('FORBIDDEN', 'This API key is not permitted to perform this operation.', {
        statusCode: 403,
      });
    }
  });
});
