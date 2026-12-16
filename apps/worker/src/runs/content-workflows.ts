import type { ContentAngle } from '@autopilot/contracts';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  assertClipForContent,
  beginRender,
  checkCompliance,
  completeRender,
  failRender,
  generateContent,
  getCreativeAssetFile,
  recordAction,
  recordAsset,
  type ContentGenerator,
} from '@autopilot/domain';
import { probeVideo, renderVideo, RenderError, type MediaTools } from '@autopilot/media';
import { isAppError } from '@autopilot/observability';
import { CAPABILITY, ProviderError } from '@autopilot/providers';
import type { BlobStore } from '@autopilot/storage';
import type { WorkflowContext, WorkflowDeps } from './workflows.js';

export interface ContentDeps extends WorkflowDeps {
  blobs: BlobStore;
  media: MediaTools;
}

const BADGE = { ID: 'Iklan', US: 'Ad' } as const;
const ANGLES: ContentAngle[] = ['review', 'problem', 'gift', 'hack'];

function generator(deps: ContentDeps): ContentGenerator {
  const provider = deps.providers.content[0];
  if (!provider)
    throw new ProviderError('content', 'not_supported', 'No content generator is configured.');
  return provider;
}

export async function contentGeneration(
  deps: ContentDeps,
  wf: WorkflowContext,
): Promise<Record<string, unknown>> {
  const input = wf.run.input as {
    productId?: string;
    angle?: ContentAngle;
    campaignId?: string;
    targetDurationSeconds?: number;
  };
  if (!input.productId)
    throw new ProviderError(
      'content',
      'invalid_request',
      'content-generation requires input.productId',
    );
  const productId = input.productId;
  const content = await recordAction(
    deps.pool,
    wf.run.id,
    { name: 'content.generate', resourceType: 'product', resourceId: productId, input },
    () =>
      generateContent(wf.ctx, generator(deps), {
        productId,
        angle: input.angle ?? 'review',
        campaignId: input.campaignId,
        targetDurationSeconds: input.targetDurationSeconds,
      }),
    (c) => ({ contentId: c.id }),
  );
  return { contentId: content.id, status: content.status };
}

/** Synthetic voice-over, when a media provider offers it. Recorded as a generated asset. */
async function voiceover(
  deps: ContentDeps,
  wf: WorkflowContext,
  contentId: string,
  text: string,
  language: 'id-ID' | 'en-US',
) {
  const provider = deps.providers.media.find((p) => p.generateVoice !== undefined);
  if (!provider?.generateVoice || !text.trim()) return undefined;
  const capability = (await provider.getCapabilities()).find(
    (c) => c.name === CAPABILITY.voiceGeneration,
  );
  if (capability?.status !== 'available') return undefined;
  const asset = await provider.generateVoice({ text, language });
  const blob = await deps.blobs.put(
    `assets/${wf.market.toLowerCase()}/voice`,
    asset.content,
    'wav',
  );
  await recordAsset(deps.pool, contentId, {
    assetType: 'voice',
    storageProvider: deps.blobs.kind,
    storageKey: blob.key,
    mimeType: asset.mimeType,
    sizeBytes: blob.sizeBytes,
    sha256: blob.sha256,
    rights: asset.provenance.rights,
    provenance: { ...asset.provenance },
  });
  return asset.content;
}

/**
 * Uses a clip generated in an external AI video tool and uploaded to the Creative Studio as the
 * package's video. It is probed, not re-encoded; the AI label becomes required.
 */
async function useClip(deps: ContentDeps, wf: WorkflowContext, contentId: string, assetId: string) {
  await assertClipForContent(deps.pool, contentId, assetId);
  const {
    asset,
    content: bytes,
    storageKey,
  } = await getCreativeAssetFile(deps.pool, deps.blobs, assetId);
  const { videoId } = await beginRender(wf.ctx, contentId);
  const dir = await mkdtemp(join(tmpdir(), 'aa-clip-'));
  try {
    const path = join(dir, 'clip');
    await writeFile(path, bytes);
    const probe = await probeVideo(deps.media, path);
    const checks = [
      { check: 'videoStream', expected: 'present', actual: probe.videoCodec ?? 'none' },
      { check: 'orientation', expected: 'portrait', actual: `${probe.width}x${probe.height}` },
      {
        check: 'duration',
        expected: '1 to 600 s',
        actual: `${probe.durationSeconds ?? 'unknown'}s`,
      },
    ].map((c) => ({
      ...c,
      ok:
        c.check === 'videoStream'
          ? probe.videoCodec !== null
          : c.check === 'orientation'
            ? (probe.height ?? 0) > (probe.width ?? 0)
            : (probe.durationSeconds ?? 0) >= 1 && (probe.durationSeconds ?? 0) <= 600,
    }));
    const validation = { ok: checks.every((c) => c.ok), checks };
    if (!validation.ok)
      throw new RenderError('The clip is not a usable portrait video.', { validation, probe });
    await recordAsset(deps.pool, contentId, {
      assetType: 'video',
      storageProvider: deps.blobs.kind,
      storageKey,
      mimeType: asset.mimeType,
      sizeBytes: asset.sizeBytes,
      sha256: asset.sha256,
      rights: 'generated',
      provenance: {
        source: 'creative-studio-upload',
        assetId,
        fileName: asset.fileName,
        uploadedBy: asset.createdBy,
      },
    });
    await completeRender(wf.ctx, videoId, {
      storageKey,
      sha256: asset.sha256,
      sizeBytes: asset.sizeBytes,
      mimeType: asset.mimeType,
      durationSeconds: probe.durationSeconds ?? 0,
      width: probe.width ?? 0,
      height: probe.height ?? 0,
      validationReport: { ...validation, probe },
      provenance: { source: 'creative-studio-upload', assetId, storage: deps.blobs.kind },
      synthetic: true,
    });
  } catch (error) {
    await failRender(
      deps.pool,
      videoId,
      error instanceof RenderError ? error.report : { error: String(error) },
    );
    throw error;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  const check = await checkCompliance(wf.ctx, { contentId, videoId });
  return {
    videoId,
    clipAssetId: assetId,
    compliance: check.result,
    findings: check.findings.filter((f) => f.result !== 'pass').length,
  };
}

async function renderOne(deps: ContentDeps, wf: WorkflowContext, contentId: string) {
  const { videoId, content } = await beginRender(wf.ctx, contentId);
  try {
    const language = content.language === 'id-ID' ? 'id-ID' : 'en-US';
    const audio = await voiceover(
      deps,
      wf,
      contentId,
      content.voiceoverText ?? content.script,
      language,
    );
    const scenes = (content.storyboard ?? []).map((scene) => ({
      durationSeconds: scene.durationSeconds,
      text: scene.onScreenText ?? scene.voiceover ?? '',
    }));
    const result = await renderVideo(
      {
        scenes: scenes.length
          ? scenes
          : [{ durationSeconds: content.targetDurationSeconds ?? 15, text: content.hook }],
        badge: BADGE[content.market],
        ...(audio ? { audio } : {}),
      },
      deps.media,
    );
    const blob = await deps.blobs.put(
      `videos/${content.market.toLowerCase()}`,
      result.content,
      'mp4',
    );
    await completeRender(wf.ctx, videoId, {
      storageKey: blob.key,
      sha256: blob.sha256,
      sizeBytes: blob.sizeBytes,
      mimeType: 'video/mp4',
      durationSeconds: result.durationSeconds,
      width: result.probe.width ?? 0,
      height: result.probe.height ?? 0,
      validationReport: { ...result.validation, probe: result.probe },
      provenance: {
        renderer: result.tools.renderer,
        ffmpeg: result.tools.ffmpeg,
        storage: deps.blobs.kind,
        voiceover: audio ? 'generated' : 'none',
        synthetic: Boolean(audio),
      },
      synthetic: Boolean(audio),
    });
  } catch (error) {
    await failRender(
      deps.pool,
      videoId,
      error instanceof RenderError ? error.report : { error: String(error) },
    );
    throw error;
  }
  const check = await checkCompliance(wf.ctx, { contentId, videoId });
  return {
    videoId,
    compliance: check.result,
    findings: check.findings.filter((f) => f.result !== 'pass').length,
  };
}

export async function contentRender(
  deps: ContentDeps,
  wf: WorkflowContext,
): Promise<Record<string, unknown>> {
  const input = wf.run.input as { contentId?: string; clipAssetId?: string };
  if (!input.contentId)
    throw new ProviderError(
      'content',
      'invalid_request',
      'content-render requires input.contentId',
    );
  const contentId = input.contentId;
  const clipAssetId = input.clipAssetId;
  const result = await recordAction(
    deps.pool,
    wf.run.id,
    { name: 'content.render', resourceType: 'content', resourceId: contentId },
    () =>
      clipAssetId ? useClip(deps, wf, contentId, clipAssetId) : renderOne(deps, wf, contentId),
    (r) => ({ ...r }),
  );
  return { contentId, ...result };
}

export async function complianceCheck(
  deps: ContentDeps,
  wf: WorkflowContext,
): Promise<Record<string, unknown>> {
  const input = wf.run.input as { contentId?: string; videoId?: string };
  if (!input.contentId)
    throw new ProviderError(
      'content',
      'invalid_request',
      'compliance-check requires input.contentId',
    );
  const target = { contentId: input.contentId, videoId: input.videoId };
  const result = await recordAction(
    deps.pool,
    wf.run.id,
    {
      name: 'content.compliance',
      resourceType: 'content',
      resourceId: input.contentId,
      input: target,
    },
    () => checkCompliance(wf.ctx, target),
    (r) => ({ result: r.result, checkId: r.checkId }),
  );
  return {
    contentId: input.contentId,
    checkId: result.checkId,
    result: result.result,
    findings: result.findings,
  };
}

/**
 * WF-03 for one campaign: drafts a package for each selected product that has none (rotating
 * angles), and renders every approved package. Approval stays with a person; nothing here
 * approves content.
 */
export async function contentProduction(
  deps: ContentDeps,
  wf: WorkflowContext,
): Promise<Record<string, unknown>> {
  const input = wf.run.input as { campaignId?: string };
  if (!input.campaignId)
    throw new ProviderError(
      'content',
      'invalid_request',
      'content-production requires input.campaignId',
    );
  const campaignId = input.campaignId;

  const { rows: needContent } = await deps.pool.query<{ product_id: string }>(
    `SELECT cp.product_id FROM campaign_products cp
      WHERE cp.campaign_id = $1 AND cp.status = 'selected'
        AND NOT EXISTS (SELECT 1 FROM content_ideas ci
                         WHERE ci.campaign_id = cp.campaign_id AND ci.product_id = cp.product_id AND ci.status <> 'archived')
      ORDER BY cp.created_at, cp.product_id`,
    [campaignId],
  );
  const generated: string[] = [];
  const skipped: { productId: string; reason: string }[] = [];
  for (const [i, { product_id: productId }] of needContent.entries()) {
    try {
      const content = await recordAction(
        deps.pool,
        wf.run.id,
        { name: 'content.generate', resourceType: 'product', resourceId: productId },
        () =>
          generateContent(wf.ctx, generator(deps), {
            productId,
            campaignId,
            angle: ANGLES[i % ANGLES.length] ?? 'review',
          }),
        (c) => ({ contentId: c.id }),
      );
      generated.push(content.id);
    } catch (error) {
      if (!isAppError(error) || error.statusCode >= 500) throw error;
      skipped.push({ productId, reason: error.message });
    }
  }

  const { rows: approved } = await deps.pool.query<{ id: string }>(
    `SELECT id FROM content_ideas WHERE campaign_id = $1 AND status = 'approved' ORDER BY created_at, id`,
    [campaignId],
  );
  const rendered: Record<string, unknown>[] = [];
  for (const { id } of approved) {
    rendered.push(
      await recordAction(
        deps.pool,
        wf.run.id,
        { name: 'content.render', resourceType: 'content', resourceId: id },
        () => renderOne(deps, wf, id),
        (r) => ({ ...r }),
      ),
    );
  }
  return { campaignId, generated, rendered, skipped, awaitingApproval: generated.length };
}
