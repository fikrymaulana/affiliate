import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Job } from 'bullmq';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { MarketCode } from '@autopilot/contracts';
import { createTestDatabase, type TestDatabase } from '@autopilot/database/testing';
import {
  createCampaign,
  getContent,
  getJob,
  recordObservation,
  startRun,
  SYSTEM_ACTOR,
  updateContent,
  upsertCampaignProduct,
  type DomainContext,
} from '@autopilot/domain';
import { createLogger } from '@autopilot/observability';
import { MockContentProvider, MockMediaProvider, type CircuitBreaker } from '@autopilot/providers';
import { LocalFsBlobStore } from '@autopilot/storage';
import { createRunProcessor, type RunJobData } from '../src/runs/processor.js';
import type { RunDeps } from '../src/runs/registry.js';

type Workflow = 'content-generation' | 'content-render' | 'compliance-check' | 'content-production';

describe('content generation, rendering and compliance (PostgreSQL + FFmpeg)', () => {
  let db: TestDatabase;
  let ctx: DomainContext;
  let blobDir: string;
  let deps: RunDeps;
  const products: Record<MarketCode, string> = { ID: '', US: '' };

  async function run(
    workflow: Workflow,
    market: MarketCode,
    input: Record<string, unknown>,
    overrides: Partial<RunDeps> = {},
  ) {
    const started = await startRun(ctx, { workflow, market, input });
    const job = {
      data: { runId: started.id, workflow, traceId: started.traceId },
      attemptsMade: 0,
      opts: { attempts: 5 },
    };
    const output = await createRunProcessor({ ...deps, ...overrides })(
      job as unknown as Job<RunJobData>,
    ).catch((error: unknown) => ({ error }));
    return {
      output: output as Record<string, unknown>,
      job: await getJob(db.pool, started.jobId ?? ''),
    };
  }

  async function approve(contentId: string) {
    const content = await getContent(db.pool, contentId);
    await updateContent(ctx, contentId, { version: content.version, status: 'approved' });
  }

  beforeAll(async () => {
    db = await createTestDatabase({ migrate: true });
    ctx = { pool: db.pool, actor: SYSTEM_ACTOR };
    blobDir = await mkdtemp(join(tmpdir(), 'aa-content-'));
    deps = {
      pool: db.pool,
      providers: {
        affiliate: [],
        publishing: [],
        analytics: [],
        media: [new MockMediaProvider()],
        content: [new MockContentProvider()],
        creative: [],
      },
      logger: createLogger({ service: 'test', level: process.env.TEST_LOG_LEVEL ?? 'silent' }),
      discoveryLimit: 10,
      breakers: new Map<string, CircuitBreaker>(),
      aiMonthlyBudgetUsd: 10,
      blobs: new LocalFsBlobStore(blobDir),
      media: { ffmpegPath: 'ffmpeg', ffprobePath: 'ffprobe' },
      publishing: {
        production: false,
        environmentMode: 'disabled',
        dailyCap: 3,
        resolveProvider: () => null,
      },
    };
    for (const market of ['US', 'ID'] as const) {
      products[market] = (
        await recordObservation(ctx, {
          market,
          provider: 'manual',
          externalProductId: `blender-${market}`,
          title: 'Portable Blender',
          currency: market === 'US' ? 'USD' : 'IDR',
          price: market === 'US' ? '24.99' : '349000',
          rating: 4.7,
          reviewCount: 1200,
          sourceUrl: `https://seller.example.test/${market}/blender`,
          evidenceType: 'owner_export',
          description: 'Miracle blender that cures everything!', // untrusted seller copy: must never become a claim
        })
      ).id;
    }
  });
  afterAll(async () => {
    await db.drop();
    await rm(blobDir, { recursive: true, force: true });
  });

  describe('US package', () => {
    let contentId: string;

    it('generates a draft whose claims are the evidenced facts only', async () => {
      const { output, job } = await run('content-generation', 'US', {
        productId: products.US,
        angle: 'review',
      });
      expect(job.status).toBe('completed');
      contentId = output.contentId as string;
      const content = await getContent(db.pool, contentId);
      expect(content).toMatchObject({
        status: 'draft',
        complianceStatus: 'pending',
        language: 'en-US',
        generationProvider: 'mock',
        modelVersion: 'mock-template-v1',
        promptVersion: 'facts-v1',
      });
      const { rows } = await db.pool.query<{ id: string }>(
        'SELECT id FROM product_observations WHERE product_id = $1',
        [products.US],
      );
      expect(content.claimEvidence).toEqual([
        { claim: 'Listed price: $24.99.', evidenceRefs: [rows[0]?.id] },
        { claim: 'Rated 4.7/5 from 1,200 reviews on the listing.', evidenceRefs: [rows[0]?.id] },
      ]);
      expect(JSON.stringify(content)).not.toMatch(/cures/i);
    });

    it('refuses to render a draft that has not been approved', async () => {
      const { job } = await run('content-render', 'US', { contentId });
      expect(job).toMatchObject({ status: 'failed', error: { code: 'CONTENT_NOT_APPROVED' } });
    });

    it('renders approved content, stores the video and its assets, and passes compliance', async () => {
      await approve(contentId);
      const { output, job } = await run('content-render', 'US', { contentId });
      expect(job.status, JSON.stringify(job.error)).toBe('completed');
      expect(output).toMatchObject({ contentId, compliance: 'pass', findings: 0 });

      const { rows: videos } = await db.pool.query<{
        id: string;
        render_status: string;
        storage_key: string;
        sha256: string;
        width: number;
        height: number;
        duration_seconds: number;
        validation_report: { ok: boolean };
        provenance: { renderer: string; synthetic: boolean };
      }>('SELECT * FROM videos WHERE content_idea_id = $1', [contentId]);
      const video = videos.find((v) => v.render_status === 'rendered');
      expect(video).toMatchObject({
        width: 1080,
        height: 1920,
        duration_seconds: 20,
        validation_report: { ok: true },
      });
      expect(video?.provenance).toMatchObject({ renderer: 'text-cards-v1', synthetic: true });
      const file = await readFile(join(blobDir, video?.storage_key ?? ''));
      expect(createHash('sha256').update(file).digest('hex')).toBe(video?.sha256);

      const { rows: assets } = await db.pool.query<{
        asset_type: string;
        rights_status: string;
        provenance: { isSynthetic: boolean };
      }>(
        'SELECT asset_type, rights_status, provenance FROM content_assets WHERE content_idea_id = $1',
        [contentId],
      );
      expect(assets).toEqual([
        {
          asset_type: 'voice',
          rights_status: 'generated',
          provenance: expect.objectContaining({ isSynthetic: true }) as unknown,
        },
      ]);

      const content = await getContent(db.pool, contentId);
      expect(content).toMatchObject({
        status: 'ready',
        complianceStatus: 'pass',
        aiDisclosure: { required: true, label: 'AI-generated' },
      });
      const { rows: checks } = await db.pool.query<{
        video_sha256: string;
        policy_version: string;
        n: number;
      }>(
        `SELECT c.video_sha256, c.policy_version, (SELECT count(*)::int FROM compliance_check_policies p WHERE p.compliance_check_id = c.id) AS n
           FROM compliance_checks c WHERE c.content_idea_id = $1 AND c.video_id IS NOT NULL`,
        [contentId],
      );
      expect(checks[0]).toEqual({
        video_sha256: video?.sha256,
        policy_version: 'claims@v1,disclosure@v1,media@v1,overlay@v1,products@v1',
        n: 5,
      });
    });

    it('re-renders the same package to a byte-identical file', async () => {
      const { rows: before } = await db.pool.query<{ sha256: string }>(
        `SELECT sha256 FROM videos WHERE content_idea_id = $1 AND render_status = 'rendered'`,
        [contentId],
      );
      await db.pool.query(`UPDATE content_ideas SET status = 'approved' WHERE id = $1`, [
        contentId,
      ]);
      await run('content-render', 'US', { contentId });
      const { rows: after } = await db.pool.query<{ sha256: string }>(
        `SELECT DISTINCT sha256 FROM videos WHERE content_idea_id = $1 AND render_status = 'rendered'`,
        [contentId],
      );
      expect(after.map((r) => r.sha256)).toEqual(before.map((r) => r.sha256));
    });

    it('fails compliance when an edit introduces a prohibited claim', async () => {
      const content = await getContent(db.pool, contentId);
      await updateContent(ctx, contentId, {
        version: content.version,
        caption: 'This cures headaches. #ad',
      });
      const { output } = await run('compliance-check', 'US', { contentId });
      expect(output.result).toBe('fail');
      expect(output.findings).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            rule: 'prohibited_claim',
            message: 'caption: "cures" (health or medical claim).',
          }),
        ]),
      );
      const updated = await getContent(db.pool, contentId);
      expect(updated).toMatchObject({ status: 'draft', complianceStatus: 'fail' });
      const { rows } = await db.pool.query(
        `SELECT 1 FROM exceptions WHERE resource_id = $1 AND category = 'compliance_blocked'`,
        [contentId],
      );
      expect(rows.length).toBeGreaterThan(0);
    });
  });

  describe('ID package', () => {
    it('is held for review because Indonesian disclosure rules are unresearched', async () => {
      const { output } = await run('content-generation', 'ID', {
        productId: products.ID,
        angle: 'gift',
      });
      const contentId = output.contentId as string;
      const generated = await getContent(db.pool, contentId);
      expect((generated.claimEvidence ?? []).map((c) => c.claim)).toEqual([
        expect.stringMatching(/^Harga di listing: Rp\s?349\.000\.$/) as unknown,
        'Rating 4,7/5 dari 1.200 ulasan di listing.',
      ]);
      await approve(contentId);
      const render = await run('content-render', 'ID', { contentId });
      expect(render.output).toMatchObject({ compliance: 'review' });
      expect(await getContent(db.pool, contentId)).toMatchObject({
        status: 'in_production',
        complianceStatus: 'review',
      });
    });
  });

  it('records a failed render with its FFmpeg report', async () => {
    const { output } = await run('content-generation', 'US', { productId: products.US });
    const contentId = output.contentId as string;
    await approve(contentId);
    const failed = await run(
      'content-render',
      'US',
      { contentId },
      { media: { ffmpegPath: '/nonexistent/ffmpeg', ffprobePath: 'ffprobe' } },
    );
    expect(failed.job.status).toBe('failed');
    const { rows } = await db.pool.query<{
      render_status: string;
      validation_report: { error?: string };
    }>('SELECT render_status, validation_report FROM videos WHERE content_idea_id = $1', [
      contentId,
    ]);
    expect(rows[0]?.render_status).toBe('failed');
    expect(rows[0]?.validation_report.error).toMatch(/ENOENT/);
  });

  it('content-production drafts for selected products, then renders only what a person approved', async () => {
    const campaign = await createCampaign(ctx, {
      market: 'US',
      name: 'Content run',
      targetVideosPerDay: 1,
    });
    const second = await recordObservation(ctx, {
      market: 'US',
      provider: 'manual',
      externalProductId: 'kettle-US',
      title: 'Kettle',
      currency: 'USD',
      price: '39.00',
      sourceUrl: 'https://seller.example.test/US/kettle',
      evidenceType: 'owner_export',
    });
    for (const productId of [products.US, second.id]) {
      await upsertCampaignProduct(ctx, campaign.id, {
        productId,
        status: 'selected',
        rationale: 'test',
      });
    }

    const first = await run('content-production', 'US', { campaignId: campaign.id });
    expect(first.output).toMatchObject({ rendered: [], awaitingApproval: 2 });
    const drafts = first.output.generated as string[];

    await approve(drafts[0] as string);
    const secondRun = await run('content-production', 'US', { campaignId: campaign.id });
    expect(secondRun.output).toMatchObject({ generated: [], awaitingApproval: 0 });
    expect(secondRun.output.rendered).toEqual([expect.objectContaining({ compliance: 'pass' })]);
    expect((await getContent(db.pool, drafts[1] as string)).status).toBe('draft');
  });
});
