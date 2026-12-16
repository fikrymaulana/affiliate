import { z } from 'zod';
import {
  MarketCode,
  Product,
  ProductLifecycleStatus,
  ProductObservationInput,
  ProductObservationPage,
  ProductPage,
  ProductScorePage,
  QueryBoolean,
  ScoringModelPage,
} from '@autopilot/contracts';
import * as domain from '@autopilot/domain';
import { idParam, pageQuery } from '../route.js';
import { READ_ALL, type RouteKit } from './kit.js';

export function catalogRoutes({ route, pool, settings }: RouteKit): void {
  route({
    method: 'GET',
    url: '/products',
    roles: READ_ALL,
    query: z.object({
      market: MarketCode.optional(),
      nicheId: z.uuid().optional(),
      lifecycleStatus: ProductLifecycleStatus.optional(),
      fresh: QueryBoolean.optional(),
      ...pageQuery,
    }),
    response: ProductPage,
    handler: ({ query }) => domain.listProducts(pool, settings.catalog, query, query),
  });

  route({
    method: 'POST',
    url: '/products',
    roles: ['owner', 'reviewer'],
    body: ProductObservationInput,
    response: Product,
    status: 201,
    handler: ({ domain: ctx, body }) => domain.recordObservation(ctx, settings.catalog, body),
  });

  route({
    method: 'GET',
    url: '/products/:productId',
    roles: READ_ALL,
    params: idParam('productId'),
    response: Product,
    handler: ({ params }) => domain.getProduct(pool, settings.catalog, params.productId),
  });

  route({
    method: 'GET',
    url: '/products/:productId/observations',
    roles: READ_ALL,
    params: idParam('productId'),
    query: z.object(pageQuery),
    response: ProductObservationPage,
    handler: ({ params, query }) => domain.listObservations(pool, params.productId, query),
  });

  route({
    method: 'GET',
    url: '/products/:productId/scores',
    roles: READ_ALL,
    params: idParam('productId'),
    query: z.object(pageQuery),
    response: ProductScorePage,
    handler: ({ params, query }) => domain.listProductScores(pool, params.productId, query),
  });

  route({
    method: 'GET',
    url: '/scores',
    roles: READ_ALL,
    query: z.object({
      market: MarketCode,
      modelVersion: z.string().optional(),
      campaignId: z.uuid().optional(),
      minConfidence: z.coerce.number().min(0).max(100).optional(),
      ...pageQuery,
    }),
    response: ProductScorePage,
    handler: ({ query }) => domain.rankScores(pool, query, query),
  });

  route({
    method: 'GET',
    url: '/scoring-models',
    roles: READ_ALL,
    response: ScoringModelPage,
    handler: () => domain.listScoringModels(pool),
  });
}
