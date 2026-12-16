import type { ApiRole } from '@autopilot/contracts';
import type { ApiClient } from '@autopilot/database';

declare module 'fastify' {
  interface FastifyContextConfig {
    /** Route needs no API key. Every route must set `public: true` or a non-empty `roles`. */
    public?: boolean;
    /** API-client roles allowed to call the route (the `x-roles` of the OpenAPI operation). */
    roles?: readonly ApiRole[];
  }

  interface FastifyRequest {
    principal: ApiClient | null;
  }
}
