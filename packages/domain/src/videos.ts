import type { ContentPackage, MarketCode } from '@autopilot/contracts';
import { withTransaction, type Queryable } from '@autopilot/database';
import { recordAudit } from './audit.js';
import { getContent } from './content.js';
import { conflict, notFound, type DomainContext } from './shared.js';

const RENDERABLE = new Set(['approved', 'in_production']);

/**
 * Starts a render: the package must be approved (or already in production, for a retry). Moves it
 * to `in_production` and creates a pending video row, so a failed render is recorded too.
 */
export async function beginRender(
  ctx: DomainContext,
  contentId: string,
): Promise<{ videoId: string; content: ContentPackage; market: MarketCode }> {
  return withTransaction(ctx.pool, async (tx) => {
    const { rows } = await tx.query<{ status: string; market_id: string }>(
      'SELECT status, market_id FROM content_ideas WHERE id = $1 FOR UPDATE',
      [contentId],
    );
    const row = rows[0];
    if (!row) throw notFound('Content');
    if (!RENDERABLE.has(row.status)) {
      throw conflict(
        'CONTENT_NOT_APPROVED',
        `Only approved content is rendered; this package is ${row.status}.`,
      );
    }
    await tx.query(`UPDATE content_ideas SET status = 'in_production' WHERE id = $1`, [contentId]);
    const { rows: video } = await tx.query<{ id: string }>(
      `INSERT INTO videos (content_idea_id, market_id, render_status) VALUES ($1, $2, 'rendering') RETURNING id`,
      [contentId, row.market_id],
    );
    const content = await getContent(tx, contentId);
    return { videoId: (video[0] as { id: string }).id, content, market: content.market };
  });
}

export interface AssetRecord {
  assetType: 'voice' | 'image' | 'video' | 'card';
  storageProvider: string;
  storageKey: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  rights: 'owned' | 'licensed' | 'generated';
  provenance: Record<string, unknown>;
}

export async function recordAsset(
  db: Queryable,
  contentId: string,
  asset: AssetRecord,
): Promise<string> {
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO content_assets (content_idea_id, asset_type, storage_provider, storage_key, mime_type, size_bytes,
                                 sha256, rights_status, provenance)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
    [
      contentId,
      asset.assetType,
      asset.storageProvider,
      asset.storageKey,
      asset.mimeType,
      asset.sizeBytes,
      asset.sha256,
      asset.rights,
      asset.provenance,
    ],
  );
  return (rows[0] as { id: string }).id;
}

export interface RenderedVideo {
  storageKey: string;
  sha256: string;
  sizeBytes: number;
  mimeType: string;
  durationSeconds: number;
  width: number;
  height: number;
  validationReport: Record<string, unknown>;
  provenance: Record<string, unknown>;
  /** Whether any media in the video is synthetic (AI-generated). */
  synthetic: boolean;
}

/**
 * Stores the rendered video and the package's AI-label assessment derived from the media used:
 * synthetic voice or visuals require an AI-generated label; the renderer's own text cards do not.
 */
export async function completeRender(
  ctx: DomainContext,
  videoId: string,
  video: RenderedVideo,
): Promise<void> {
  await withTransaction(ctx.pool, async (tx) => {
    const { rows } = await tx.query<{ content_idea_id: string; market_id: string }>(
      `UPDATE videos
          SET render_status = 'rendered', storage_key = $2, sha256 = $3, size_bytes = $4, mime_type = $5,
              duration_seconds = $6, width = $7, height = $8, validation_report = $9, provenance = $10
        WHERE id = $1 RETURNING content_idea_id, market_id`,
      [
        videoId,
        video.storageKey,
        video.sha256,
        video.sizeBytes,
        video.mimeType,
        Math.round(video.durationSeconds),
        video.width,
        video.height,
        video.validationReport,
        video.provenance,
      ],
    );
    const row = rows[0];
    if (!row) throw notFound('Video');
    await tx.query('UPDATE content_ideas SET ai_disclosure = $2 WHERE id = $1', [
      row.content_idea_id,
      video.synthetic
        ? {
            required: true,
            reason: 'The video contains AI-generated voice or visuals.',
            label: 'AI-generated',
          }
        : { required: false, reason: 'No AI-generated media: text cards rendered by the system.' },
    ]);
    await recordAudit(tx, ctx, {
      action: 'video.rendered',
      resourceType: 'video',
      resourceId: videoId,
      marketId: row.market_id,
      details: { contentId: row.content_idea_id, sha256: video.sha256, synthetic: video.synthetic },
    });
  });
}

export async function failRender(
  db: Queryable,
  videoId: string,
  report: Record<string, unknown>,
): Promise<void> {
  await db.query(
    `UPDATE videos SET render_status = 'failed', validation_report = $2 WHERE id = $1`,
    [videoId, report],
  );
}
