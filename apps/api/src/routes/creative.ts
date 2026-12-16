import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  ContentPackage,
  CreativeAsset,
  CreativeAssetKind,
  CreativeAssetUpdate,
  CreativeConceptSelection,
  CreativeGenerateInput,
  CreativeProject,
  CreativeProjectInput,
  CreativeProjectPage,
  CreativeProjectStatus,
  CreativeProjectUpdate,
  CreativePromptInput,
  CreativeRevision,
  CreativeRevisionInput,
  CreativeRevisionKind,
  CreativeRevisionPage,
  JobAccepted,
  MarketCode,
  VideoPromptTarget,
} from '@autopilot/contracts';
import type { Pool } from '@autopilot/database';
import * as domain from '@autopilot/domain';
import { AppError } from '@autopilot/observability';
import type { BlobStore } from '@autopilot/storage';
import { idParam, pageQuery } from '../route.js';
import { READ_ALL, type RouteKit } from './kit.js';
import { parseRange } from './video-files.js';

const PEOPLE = ['owner', 'reviewer'] as const;
const projectParam = idParam('projectId');
const assetParams = z.object({ projectId: z.uuid(), assetId: z.uuid() });

export function creativeRoutes({ route, pool, settings }: RouteKit): void {
  route({
    method: 'GET',
    url: '/creative/projects',
    roles: READ_ALL,
    query: z.object({
      market: MarketCode.optional(),
      status: CreativeProjectStatus.optional(),
      ...pageQuery,
    }),
    response: CreativeProjectPage,
    handler: ({ query }) => domain.listCreativeProjects(pool, query, query),
  });

  route({
    method: 'POST',
    url: '/creative/projects',
    roles: PEOPLE,
    body: CreativeProjectInput,
    response: CreativeProject,
    status: 201,
    handler: ({ domain: ctx, body }) => domain.createCreativeProject(ctx, body),
  });

  route({
    method: 'GET',
    url: '/creative/projects/:projectId',
    roles: READ_ALL,
    params: projectParam,
    response: CreativeProject,
    handler: ({ params }) => domain.getCreativeProject(pool, params.projectId),
  });

  route({
    method: 'PATCH',
    url: '/creative/projects/:projectId',
    roles: PEOPLE,
    params: projectParam,
    body: CreativeProjectUpdate,
    response: CreativeProject,
    handler: ({ domain: ctx, params, body }) =>
      domain.updateCreativeProject(ctx, params.projectId, body),
  });

  route({
    method: 'POST',
    url: '/creative/projects/:projectId/generate',
    roles: PEOPLE,
    params: projectParam,
    body: CreativeGenerateInput,
    response: JobAccepted,
    status: 202,
    handler: ({ domain: ctx, params, body }) =>
      domain.requestCreativeGeneration(ctx, params.projectId, body),
  });

  route({
    method: 'POST',
    url: '/creative/projects/:projectId/concept',
    roles: PEOPLE,
    params: projectParam,
    body: CreativeConceptSelection,
    response: CreativeProject,
    handler: ({ domain: ctx, params, body }) =>
      domain.selectCreativeConcept(ctx, params.projectId, body.conceptId),
  });

  route({
    method: 'GET',
    url: '/creative/projects/:projectId/revisions',
    roles: READ_ALL,
    params: projectParam,
    query: z.object({
      kind: CreativeRevisionKind.optional(),
      target: VideoPromptTarget.optional(),
    }),
    response: CreativeRevisionPage,
    handler: ({ params, query }) => domain.listCreativeRevisions(pool, params.projectId, query),
  });

  route({
    method: 'POST',
    url: '/creative/projects/:projectId/revisions',
    roles: PEOPLE,
    params: projectParam,
    body: CreativeRevisionInput,
    response: CreativeRevision,
    status: 201,
    handler: ({ domain: ctx, params, body }) =>
      domain.saveCreativeRevision(ctx, params.projectId, body),
  });

  route({
    method: 'GET',
    url: '/creative/projects/:projectId/revisions/:revisionId',
    roles: READ_ALL,
    params: z.object({ projectId: z.uuid(), revisionId: z.uuid() }),
    response: CreativeRevision,
    handler: ({ params }) => domain.getCreativeRevision(pool, params.projectId, params.revisionId),
  });

  route({
    method: 'POST',
    url: '/creative/projects/:projectId/prompts',
    roles: PEOPLE,
    params: projectParam,
    body: CreativePromptInput,
    response: CreativeRevision,
    status: 201,
    handler: ({ domain: ctx, params, body }) =>
      domain.buildCreativePrompts(ctx, params.projectId, body.target),
  });

  route({
    method: 'POST',
    url: '/creative/projects/:projectId/assets',
    roles: PEOPLE,
    params: projectParam,
    query: z.object({
      kind: CreativeAssetKind,
      fileName: z.string().trim().min(1).max(255),
      sceneKey: z
        .string()
        .regex(/^s[0-9]{1,3}$/)
        .optional(),
      notes: z.string().trim().max(500).optional(),
    }),
    body: z.instanceof(Buffer, { message: 'Send the file as application/octet-stream.' }),
    bodyLimit: domain.CREATIVE_UPLOAD_LIMIT,
    response: CreativeAsset,
    status: 201,
    handler: ({ domain: ctx, params, query, body }) =>
      domain.addCreativeAsset(ctx, settings.blobs, params.projectId, { ...query, content: body }),
  });

  route({
    method: 'PATCH',
    url: '/creative/projects/:projectId/assets/:assetId',
    roles: PEOPLE,
    params: assetParams,
    body: CreativeAssetUpdate,
    response: CreativeAsset,
    handler: ({ domain: ctx, params, body }) =>
      domain.updateCreativeAsset(ctx, params.projectId, params.assetId, body),
  });

  route({
    method: 'DELETE',
    url: '/creative/projects/:projectId/assets/:assetId',
    roles: PEOPLE,
    params: assetParams,
    response: z.undefined(),
    status: 204,
    handler: async ({ domain: ctx, params }) => {
      await domain.removeCreativeAsset(ctx, params.projectId, params.assetId);
      return undefined;
    },
  });

  route({
    method: 'POST',
    url: '/creative/projects/:projectId/handoff',
    roles: PEOPLE,
    params: projectParam,
    response: ContentPackage,
    status: 201,
    handler: ({ domain: ctx, params }) => domain.handOffCreativeProject(ctx, params.projectId),
  });
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** GET /v1/creative/assets/{assetId}/file: a project file, for previews. Ranges for video. */
export function creativeFileRoutes(app: FastifyInstance, pool: Pool, blobs: BlobStore): void {
  app.get<{ Params: { assetId: string } }>(
    '/creative/assets/:assetId/file',
    { config: { roles: READ_ALL } },
    async (request, reply) => {
      const { assetId } = request.params;
      if (!UUID.test(assetId))
        throw new AppError('VALIDATION_FAILED', 'assetId must be a UUID.', { statusCode: 400 });
      const { asset, content } = await domain.getCreativeAssetFile(pool, blobs, assetId);
      void reply.headers({
        'content-type': asset.mimeType,
        'accept-ranges': 'bytes',
        'cache-control': 'private, no-store',
        // Never rendered inline as a document: images and video only display through tags.
        'content-disposition': `${asset.mimeType === 'application/pdf' ? 'attachment' : 'inline'}; filename="asset-${asset.id}"`,
        'x-content-type-options': 'nosniff',
        'content-security-policy': "default-src 'none'; sandbox",
      });
      const range = request.headers.range;
      if (!range) return reply.status(200).send(content);
      const bounds = parseRange(range, content.length);
      if (!bounds)
        return reply.status(416).header('content-range', `bytes */${content.length}`).send();
      const [start, end] = bounds;
      return reply
        .status(206)
        .header('content-range', `bytes ${start}-${end}/${content.length}`)
        .send(content.subarray(start, end + 1));
    },
  );
}
