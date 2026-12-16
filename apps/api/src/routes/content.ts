import { z } from 'zod';
import {
  CampaignPlanInput,
  JobAccepted,
  AffiliateLink,
  AffiliateLinkInput,
  AffiliateLinkPage,
  Campaign,
  CampaignInput,
  CampaignPage,
  CampaignProduct,
  CampaignProductInput,
  CampaignProductPage,
  CampaignStatus,
  ComplianceCheckPage,
  ComplianceResult,
  ContentInput,
  ContentPackage,
  ContentPage,
  ContentStatus,
  ContentUpdate,
  MarketCode,
  RenderStatus,
  Video,
  VideoPage,
  CampaignUpdate,
} from '@autopilot/contracts';
import * as domain from '@autopilot/domain';
import { idParam, pageQuery } from '../route.js';
import { READ_ALL, type RouteKit } from './kit.js';

export function contentRoutes({ route, pool }: RouteKit): void {
  route({
    method: 'GET',
    url: '/campaigns',
    roles: READ_ALL,
    query: z.object({
      market: MarketCode.optional(),
      status: CampaignStatus.optional(),
      ...pageQuery,
    }),
    response: CampaignPage,
    handler: ({ query }) => domain.listCampaigns(pool, query, query),
  });

  route({
    method: 'POST',
    url: '/campaigns',
    roles: ['owner', 'reviewer', 'automation'],
    body: CampaignInput,
    response: Campaign,
    status: 201,
    handler: ({ domain: ctx, body }) => domain.createCampaign(ctx, body),
  });

  route({
    method: 'GET',
    url: '/campaigns/:campaignId',
    roles: READ_ALL,
    params: idParam('campaignId'),
    response: Campaign,
    handler: ({ params }) => domain.getCampaign(pool, params.campaignId),
  });

  route({
    method: 'PATCH',
    url: '/campaigns/:campaignId',
    roles: ['owner', 'reviewer'],
    params: idParam('campaignId'),
    body: CampaignUpdate,
    response: Campaign,
    handler: ({ domain: ctx, params, body }) => domain.updateCampaign(ctx, params.campaignId, body),
  });

  route({
    method: 'POST',
    url: '/campaigns/:campaignId/plan',
    roles: ['owner', 'reviewer', 'automation'],
    params: idParam('campaignId'),
    body: CampaignPlanInput,
    response: JobAccepted,
    status: 202,
    handler: ({ domain: ctx, params, body }) =>
      domain.requestCampaignPlan(ctx, params.campaignId, body),
  });

  route({
    method: 'GET',
    url: '/campaigns/:campaignId/products',
    roles: READ_ALL,
    params: idParam('campaignId'),
    response: CampaignProductPage,
    handler: ({ params }) => domain.listCampaignProducts(pool, params.campaignId),
  });

  route({
    method: 'POST',
    url: '/campaigns/:campaignId/products',
    roles: ['owner', 'reviewer'],
    params: idParam('campaignId'),
    body: CampaignProductInput,
    response: CampaignProduct,
    handler: ({ domain: ctx, params, body }) =>
      domain.upsertCampaignProduct(ctx, params.campaignId, body),
  });

  route({
    method: 'GET',
    url: '/content',
    roles: READ_ALL,
    query: z.object({
      market: MarketCode.optional(),
      campaignId: z.uuid().optional(),
      status: ContentStatus.optional(),
      complianceStatus: ComplianceResult.optional(),
      ...pageQuery,
    }),
    response: ContentPage,
    handler: ({ query }) => domain.listContent(pool, query, query),
  });

  route({
    method: 'POST',
    url: '/content',
    roles: ['owner', 'reviewer', 'automation'],
    body: ContentInput,
    response: ContentPackage,
    status: 201,
    handler: ({ domain: ctx, body }) => domain.createContent(ctx, body),
  });

  route({
    method: 'GET',
    url: '/content/:contentId',
    roles: READ_ALL,
    params: idParam('contentId'),
    response: ContentPackage,
    handler: ({ params }) => domain.getContent(pool, params.contentId),
  });

  route({
    method: 'PATCH',
    url: '/content/:contentId',
    roles: ['owner', 'reviewer'],
    params: idParam('contentId'),
    body: ContentUpdate,
    response: ContentPackage,
    handler: ({ domain: ctx, params, body }) => domain.updateContent(ctx, params.contentId, body),
  });

  route({
    method: 'POST',
    url: '/content/:contentId/render',
    roles: ['owner', 'reviewer', 'automation'],
    params: idParam('contentId'),
    // Optional: use a generated clip uploaded in the Creative Studio instead of rendering.
    body: z.object({ clipAssetId: z.uuid().optional() }),
    response: JobAccepted,
    status: 202,
    handler: ({ domain: ctx, params, body }) =>
      domain.requestContentRender(ctx, params.contentId, body),
  });

  route({
    method: 'POST',
    url: '/content/:contentId/compliance',
    roles: ['owner', 'reviewer', 'automation'],
    params: idParam('contentId'),
    body: z.object({ videoId: z.uuid().optional() }),
    response: JobAccepted,
    status: 202,
    handler: ({ domain: ctx, params, body }) =>
      domain.requestComplianceCheck(ctx, params.contentId, body.videoId),
  });

  route({
    method: 'GET',
    url: '/content/:contentId/compliance',
    roles: READ_ALL,
    params: idParam('contentId'),
    response: ComplianceCheckPage,
    handler: ({ params }) => domain.listComplianceChecks(pool, params.contentId),
  });

  route({
    method: 'GET',
    url: '/videos',
    roles: READ_ALL,
    query: z.object({
      market: MarketCode.optional(),
      contentId: z.uuid().optional(),
      renderStatus: RenderStatus.optional(),
      ...pageQuery,
    }),
    response: VideoPage,
    handler: ({ query }) => domain.listVideos(pool, query, query),
  });

  route({
    method: 'GET',
    url: '/videos/:videoId',
    roles: READ_ALL,
    params: idParam('videoId'),
    response: Video,
    handler: ({ params }) => domain.getVideo(pool, params.videoId),
  });

  route({
    method: 'GET',
    url: '/affiliate-links',
    roles: READ_ALL,
    query: z.object({
      market: MarketCode.optional(),
      accountId: z.uuid().optional(),
      productId: z.uuid().optional(),
      ...pageQuery,
    }),
    response: AffiliateLinkPage,
    handler: ({ query }) => domain.listAffiliateLinks(pool, query, query),
  });

  route({
    method: 'POST',
    url: '/affiliate-links',
    roles: ['owner'],
    body: AffiliateLinkInput,
    response: AffiliateLink,
    status: 201,
    handler: ({ domain: ctx, body }) => domain.registerAffiliateLink(ctx, body),
  });
}
