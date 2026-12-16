import { z } from 'zod';
import {
  AnalyticsSummary,
  CreatorActionInput,
  JobAccepted,
  AffiliateOrderPage,
  AnalyticsSnapshot,
  AnalyticsSnapshotInput,
  AnalyticsSnapshotPage,
  MarketCode,
  OperatingCost,
  OperatingCostInput,
  OperatingCostPage,
  OrderStatus,
  Publication,
  PublicationInput,
  PublicationPage,
  PublicationStatus,
} from '@autopilot/contracts';
import * as domain from '@autopilot/domain';
import { idParam, pageQuery } from '../route.js';
import { READ_ALL, type RouteKit } from './kit.js';

export function publishingRoutes({ route, pool, settings }: RouteKit): void {
  route({
    method: 'GET',
    url: '/publications',
    roles: READ_ALL,
    query: z.object({
      market: MarketCode.optional(),
      accountId: z.uuid().optional(),
      status: PublicationStatus.optional(),
      dueBefore: z.iso.datetime({ offset: true }).optional(),
      ...pageQuery,
    }),
    response: PublicationPage,
    handler: ({ query }) => domain.listPublications(pool, query, query),
  });

  route({
    method: 'POST',
    url: '/publications',
    roles: ['owner', 'reviewer', 'automation'],
    body: PublicationInput,
    response: Publication,
    status: 201,
    handler: ({ domain: ctx, body, idempotencyKey }) =>
      domain.schedulePublication(ctx, body, idempotencyKey),
  });

  route({
    method: 'GET',
    url: '/publications/:publicationId',
    roles: READ_ALL,
    params: idParam('publicationId'),
    response: Publication,
    handler: ({ params }) => domain.getPublication(pool, params.publicationId),
  });

  route({
    method: 'POST',
    url: '/publications/:publicationId/cancel',
    roles: ['owner', 'reviewer'],
    params: idParam('publicationId'),
    response: Publication,
    handler: ({ domain: ctx, params }) => domain.cancelPublication(ctx, params.publicationId),
  });

  route({
    method: 'POST',
    url: '/publications/:publicationId/execute',
    roles: ['owner', 'automation'],
    params: idParam('publicationId'),
    response: JobAccepted,
    status: 202,
    handler: ({ domain: ctx, params }) =>
      domain.requestExecution(ctx, params.publicationId, settings.publishing),
  });

  route({
    method: 'POST',
    url: '/publications/:publicationId/reconcile',
    roles: ['owner', 'automation'],
    params: idParam('publicationId'),
    response: JobAccepted,
    status: 202,
    handler: ({ domain: ctx, params }) => domain.requestReconcile(ctx, params.publicationId),
  });

  route({
    method: 'POST',
    url: '/publications/:publicationId/creator-action',
    roles: ['owner'],
    params: idParam('publicationId'),
    body: CreatorActionInput,
    response: Publication,
    handler: async ({ domain: ctx, params, body }) => {
      await domain.confirmCreatorAction(ctx, params.publicationId, body);
      return domain.getPublication(pool, params.publicationId);
    },
  });

  route({
    method: 'GET',
    url: '/analytics/summary',
    roles: READ_ALL,
    query: z.object({
      market: MarketCode,
      from: z.iso.date(),
      to: z.iso.date(),
      groupBy: z.enum(['niche', 'product', 'angle', 'account', 'campaign']),
    }),
    response: AnalyticsSummary,
    handler: ({ query }) => domain.summarizeAnalytics(pool, query),
  });

  route({
    method: 'GET',
    url: '/analytics/snapshots',
    roles: READ_ALL,
    query: z.object({
      market: MarketCode.optional(),
      publicationId: z.uuid().optional(),
      ...pageQuery,
    }),
    response: AnalyticsSnapshotPage,
    handler: ({ query }) => domain.listSnapshots(pool, query, query),
  });

  route({
    method: 'POST',
    url: '/analytics/snapshots',
    roles: ['owner', 'automation'],
    body: AnalyticsSnapshotInput,
    response: AnalyticsSnapshot,
    status: 201,
    handler: ({ domain: ctx, body }) => domain.ingestSnapshot(ctx, body),
  });

  route({
    method: 'GET',
    url: '/analytics/orders',
    roles: READ_ALL,
    query: z.object({
      market: MarketCode.optional(),
      accountId: z.uuid().optional(),
      orderStatus: OrderStatus.optional(),
      ...pageQuery,
    }),
    response: AffiliateOrderPage,
    handler: ({ query }) => domain.listOrders(pool, query, query),
  });

  route({
    method: 'GET',
    url: '/costs',
    roles: READ_ALL,
    query: z.object({
      market: MarketCode.optional(),
      from: z.iso.date().optional(),
      to: z.iso.date().optional(),
      ...pageQuery,
    }),
    response: OperatingCostPage,
    handler: ({ query }) => domain.listCosts(pool, query, query),
  });

  route({
    method: 'POST',
    url: '/costs',
    roles: ['owner', 'automation'],
    body: OperatingCostInput,
    response: OperatingCost,
    status: 201,
    handler: ({ domain: ctx, body }) => domain.recordCost(ctx, body),
  });
}
