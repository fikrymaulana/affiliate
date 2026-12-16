import type { FastifyInstance } from 'fastify';
import type { z } from 'zod';
import type { ApiRole } from '@autopilot/contracts';
import type { Pool } from '@autopilot/database';
import type { CatalogSettings } from '@autopilot/domain';
import type { BlobStore } from '@autopilot/storage';
import { defineRoute, type RegisteredRoute, type RouteSpec } from '../route.js';

export const READ_ALL: readonly ApiRole[] = ['owner', 'reviewer', 'automation', 'operator_agent'];

export interface DomainSettings {
  catalog: CatalogSettings;
  /** Where import files are kept as evidence. */
  blobs: BlobStore;
}

/** Binds route registration to one app, pool and registry. */
export function routeKit(
  app: FastifyInstance,
  pool: Pool,
  registry: RegisteredRoute[],
  settings: DomainSettings,
) {
  // An arrow property rather than a method, so route modules can destructure it.
  const route = <
    P extends z.ZodType | undefined,
    Q extends z.ZodType | undefined,
    B extends z.ZodType | undefined,
    R extends z.ZodType,
  >(
    spec: RouteSpec<P, Q, B, R>,
  ): void => defineRoute(app, pool, registry, spec);
  return { pool, settings, route };
}

export type RouteKit = ReturnType<typeof routeKit>;
