import { z } from 'zod';
import { ImportBatch, ImportBatchPage, ImportKind, MarketCode } from '@autopilot/contracts';
import * as domain from '@autopilot/domain';
import { idParam, pageQuery } from '../route.js';
import { READ_ALL, type RouteKit } from './kit.js';

/** Upper bound for an import request body (CSV text or JSON rows). */
export const IMPORT_BODY_LIMIT = 5 * 1024 * 1024;

export function importRoutes({ route, pool, settings }: RouteKit): void {
  route({
    method: 'GET',
    url: '/imports',
    roles: READ_ALL,
    query: z.object({ market: MarketCode.optional(), kind: ImportKind.optional(), ...pageQuery }),
    response: ImportBatchPage,
    handler: ({ query }) => domain.listImports(pool, query, query),
  });

  route({
    method: 'POST',
    url: '/imports',
    roles: ['owner'],
    query: z.object({
      market: MarketCode,
      kind: ImportKind,
      sourceName: z.string().trim().min(1).max(255),
    }),
    body: z.union([
      z.string().min(1),
      z.object({ rows: z.array(z.unknown()).min(1).max(domain.MAX_IMPORT_ROWS) }),
    ]),
    response: ImportBatch,
    bodyLimit: IMPORT_BODY_LIMIT,
    status: (result) => ((result as { created?: boolean }).created ? 201 : 200),
    handler: async ({ domain: ctx, query, body }) => {
      const { batch, created } = await domain.importData(
        { ...ctx, pool },
        { blobs: settings.blobs, catalog: settings.catalog },
        { market: query.market, kind: query.kind, sourceName: query.sourceName, body },
      );
      return { ...batch, created };
    },
  });

  route({
    method: 'GET',
    url: '/imports/:importId',
    roles: READ_ALL,
    params: idParam('importId'),
    response: ImportBatch,
    handler: ({ params }) => domain.getImport(pool, params.importId),
  });
}
