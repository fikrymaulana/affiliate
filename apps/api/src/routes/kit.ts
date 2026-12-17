import type { FastifyInstance } from 'fastify';
import type { z } from 'zod';
import type { ApiRole } from '@autopilot/contracts';
import type { Pool } from '@autopilot/database';
import type { BlobStore } from '@autopilot/storage';
import type { PublishingSettings, SecretVault } from '@autopilot/domain';
import type { AiProvider } from '@autopilot/contracts';
import type { ModelCheck, WriterConfig } from '@autopilot/providers';
import type { ReportLinkSettings } from '../report-links.js';
import type { HttpMetrics } from '../metrics.js';
import { defineRoute, type RegisteredRoute, type RouteSpec } from '../route.js';

export const READ_ALL: readonly ApiRole[] = ['owner', 'reviewer', 'automation', 'operator_agent'];

export interface DomainSettings {
  /** Where import files are kept as evidence. */
  blobs: BlobStore;
  /** Publishing gate inputs: environment mode, daily cap and the provider resolver. */
  publishing: PublishingSettings;
  /** Signing key and base URL for read-only report links. */
  reportLinks: ReportLinkSettings;
  /** This instance's HTTP metrics, and BullMQ job counts when Redis is available. */
  metrics?: { http: HttpMetrics; queueCounts?: () => Promise<Record<string, number>> };
  /** Encrypted store for AI keys; absent without SECRETS_ENCRYPTION_KEY. */
  secrets?: SecretVault | undefined;
  /** The writer used when no AI key entry is active (ANTHROPIC_API_KEY), if configured. */
  aiFallback?: { provider: AiProvider; model: string } | null | undefined;
  /** Replaces the provider model check (tests). */
  aiCheck?: ((config: WriterConfig) => Promise<ModelCheck>) | undefined;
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
