import type { FastifyInstance } from 'fastify';
import type { Pool } from '@autopilot/database';
import * as domain from '@autopilot/domain';
import { AppError } from '@autopilot/observability';
import type { BlobStore } from '@autopilot/storage';
import { READ_ALL } from './kit.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const notRendered = () =>
  new AppError('NOT_FOUND', 'This video has no rendered file.', { statusCode: 404 });

/** Parses a single `bytes=a-b` range; null if absent or unsatisfiable. */
export function parseRange(header: string | undefined, size: number): [number, number] | null {
  const match = header ? /^bytes=(\d*)-(\d*)$/.exec(header.trim()) : null;
  if (!match || (match[1] === '' && match[2] === '')) return null;
  let start: number;
  let end: number;
  if (match[1] === '') {
    // Suffix range: the last N bytes.
    start = Math.max(0, size - Number(match[2]));
    end = size - 1;
  } else {
    start = Number(match[1]);
    end = match[2] === '' ? size - 1 : Math.min(Number(match[2]), size - 1);
  }
  return start <= end && start < size ? [start, end] : null;
}

/**
 * GET /v1/videos/{videoId}/file: the rendered MP4, for previewing in the dashboard. Byte ranges
 * are supported because browsers (Safari in particular) need them to play video.
 */
export function videoFileRoutes(app: FastifyInstance, pool: Pool, blobs: BlobStore): void {
  app.get<{ Params: { videoId: string } }>(
    '/videos/:videoId/file',
    { config: { roles: READ_ALL } },
    async (request, reply) => {
      const { videoId } = request.params;
      if (!UUID.test(videoId))
        throw new AppError('VALIDATION_FAILED', 'videoId must be a UUID.', { statusCode: 400 });
      const video = await domain.getVideo(pool, videoId);
      if (!video.storageKey || video.renderStatus !== 'rendered') throw notRendered();
      const file = await blobs.get(video.storageKey);

      void reply.headers({
        'content-type': video.mimeType ?? 'video/mp4',
        'accept-ranges': 'bytes',
        'cache-control': 'private, no-store',
        'content-disposition': `inline; filename="video-${video.id}.mp4"`,
        'x-content-type-options': 'nosniff',
      });
      const range = request.headers.range;
      if (!range) return reply.status(200).send(file);
      const bounds = parseRange(range, file.length);
      if (!bounds)
        return reply.status(416).header('content-range', `bytes */${file.length}`).send();
      const [start, end] = bounds;
      return reply
        .status(206)
        .header('content-range', `bytes ${start}-${end}/${file.length}`)
        .send(file.subarray(start, end + 1));
    },
  );
}
