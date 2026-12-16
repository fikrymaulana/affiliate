import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import type { Job } from 'bullmq';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase, type TestDatabase } from '@autopilot/database/testing';
import {
  checkCompliance,
  confirmCreatorAction,
  createAccount,
  createContent,
  getPublication,
  recordCost,
  recordObservation,
  schedulePublication,
  setPublishingMode,
  summarizeAnalytics,
  SYSTEM_ACTOR,
  updateContent,
  type DomainContext,
} from '@autopilot/domain';
import { createLogger } from '@autopilot/observability';
import {
  MockAnalyticsProvider,
  MockPublishingProvider,
  publishingResolver,
  syncCapabilities,
  type CircuitBreaker,
  type FaultPlan,
  type ProviderRegistry,
} from '@autopilot/providers';
import { LocalFsBlobStore } from '@autopilot/storage';
import { createRunProcessor, type RunJobData } from '../src/runs/processor.js';
import type { RunDeps } from '../src/runs/registry.js';
import { schedulerTick } from '../src/scheduler.js';

const logger = createLogger({ service: 'test', level: process.env.TEST_LOG_LEVEL ?? 'silent' });

describe('publishing simulation (PostgreSQL)', () => {
  let db: TestDatabase;
  let ctx: DomainContext;
  let accountId: string;

  function setup(faults?: FaultPlan, dailyCap = 20) {
    const publisher = new MockPublishingProvider(faults ? { faults } : {});
    const registry: ProviderRegistry = {
      affiliate: [],
      publishing: [publisher],
      analytics: [new MockAnalyticsProvider()],
      media: [],
      content: [],
      creative: [],
    };
    const publishing = {
      production: false,
      environmentMode: 'draft' as const,
      dailyCap,
      resolveProvider: publishingResolver(registry, false),
    };
    const deps: RunDeps = {
      pool: db.pool,
      providers: registry,
      logger,
      discoveryLimit: 10,
      breakers: new Map<string, CircuitBreaker>(),
      aiMonthlyBudgetUsd: 10,
      blobs: new LocalFsBlobStore(tmpdir()),
      media: { ffmpegPath: 'ffmpeg', ffprobePath: 'ffprobe' },
      publishing,
    };
    return { publisher, registry, deps };
  }

  /** Executes every queued run of a workflow, as the worker would. */
  async function drain(deps: RunDeps, workflow: string) {
    const { rows } = await db.pool.query<{ id: string; trace_id: string }>(
      `SELECT id, trace_id FROM agent_runs WHERE workflow_name = $1 AND status = 'queued' ORDER BY created_at`,
      [workflow],
    );
    const outputs = [];
    for (const run of rows) {
      const job = {
        data: { runId: run.id, workflow, traceId: run.trace_id },
        attemptsMade: 0,
        opts: { attempts: 5 },
      };
      outputs.push(await createRunProcessor(deps)(job as unknown as Job<RunJobData>));
    }
    return outputs;
  }

  /** A compliant, rendered US package and a publication due now. */
  async function duePublication(options: { compliant?: boolean } = {}) {
    const sku = randomUUID().slice(0, 8);
    const product = await recordObservation(ctx, {
      market: 'US',
      provider: 'manual',
      externalProductId: sku,
      title: `Lamp ${sku}`,
      currency: 'USD',
      price: '19.99',
      sourceUrl: `https://seller.example.test/${sku}`,
      evidenceType: 'owner_export',
    });
    const content = await createContent(ctx, {
      productId: product.id,
      market: 'US',
      angle: 'review',
      language: 'en-US',
      hook: 'The lamp: the facts',
      script: 'Listed price: $19.99.',
      caption:
        options.compliant === false
          ? 'The best lamp ever. This post contains affiliate links.'
          : 'Lamp. This post contains affiliate links.',
      disclosureText: 'This post contains affiliate links.',
      claimEvidence: [
        { claim: 'Listed price: $19.99.', evidenceRefs: [product.latestObservation?.id ?? ''] },
      ],
    });
    await updateContent(ctx, content.id, { version: 1, status: 'approved' });
    const { rows } = await db.pool.query<{ id: string }>(
      `INSERT INTO videos (content_idea_id, market_id, render_status, storage_key, sha256, size_bytes, mime_type)
       SELECT id, market_id, 'rendered', 'videos/us/test.mp4', $2, 1024, 'video/mp4' FROM content_ideas WHERE id = $1 RETURNING id`,
      [content.id, randomUUID().replaceAll('-', '').padEnd(64, '0')],
    );
    const videoId = (rows[0] as { id: string }).id;
    await checkCompliance(ctx, { contentId: content.id, videoId });
    const publication = await schedulePublication(
      ctx,
      { videoId, accountId, scheduledAt: new Date(Date.now() - 60_000).toISOString() },
      `pub-${sku}`,
    );
    return publication.id;
  }

  const statusOf = async (id: string) => (await getPublication(db.pool, id)).status;

  beforeAll(async () => {
    db = await createTestDatabase({ migrate: true });
    ctx = { pool: db.pool, actor: SYSTEM_ACTOR };
    const account = await createAccount(ctx, {
      market: 'US',
      platform: 'tiktok',
      timezone: 'America/Chicago',
    });
    accountId = account.id;
    await setPublishingMode(ctx, accountId, {
      mode: 'direct',
      reason: 'owner intent',
      confirmDirect: true,
      version: 1,
    });
    await db.pool.query(`UPDATE control_switches SET publishing_enabled = true`);
    await syncCapabilities(db.pool, setup().registry);
  });
  afterAll(async () => {
    await db.drop();
  });

  it('runs a draft end to end: gate → upload → creator action → published', async () => {
    const { deps } = setup();
    const id = await duePublication();

    expect(await schedulerTick({ ...deps, reconcileAfterSeconds: 0 })).toMatchObject({
      requested: 1,
      blocked: 0,
    });
    expect(await statusOf(id)).toBe('ready');
    const [executed] = await drain(deps, 'publication-execute');
    // Direct was the owner's intent; only draft upload is verified, so the effective mode is draft.
    expect(executed).toMatchObject({ publicationId: id, mode: 'draft', status: 'processing' });

    await schedulerTick({ ...deps, reconcileAfterSeconds: 0 });
    await drain(deps, 'publication-reconcile');
    const awaiting = await getPublication(db.pool, id);
    expect(awaiting).toMatchObject({
      status: 'awaiting_creator_action',
      publishMode: 'draft',
      productLinkStatus: 'unknown',
    });
    expect(awaiting.gateResult).toMatchObject({
      notes: ['Simulation: the mock publishing provider is used; nothing is posted.'],
    });

    await confirmCreatorAction(ctx, id, {
      version: awaiting.version,
      posted: true,
      providerPostId: 'mock-post-live-1',
      productLinkStatus: 'attached_by_creator',
    });
    expect(await getPublication(db.pool, id)).toMatchObject({
      status: 'published',
      providerPostId: 'mock-post-live-1',
      productLinkStatus: 'attached_by_creator',
    });
  });

  it('reconciles an uncertain submission without submitting it twice', async () => {
    const { deps, publisher } = setup({ uploadDraft: { kind: 'uncertain', times: 1 } });
    const id = await duePublication();
    await schedulerTick({ ...deps, reconcileAfterSeconds: 0 });
    expect((await drain(deps, 'publication-execute'))[0]).toMatchObject({ status: 'reconciling' });
    const { rows: exceptions } = await db.pool.query(
      `SELECT 1 FROM exceptions WHERE resource_id = $1 AND category = 'publication_uncertain'`,
      [id],
    );
    expect(exceptions).toHaveLength(1);

    await schedulerTick({ ...deps, reconcileAfterSeconds: 0 });
    await drain(deps, 'publication-reconcile');
    const { rows } = await db.pool.query<{
      status: string;
      submit_attempts: number;
      provider_publish_id: string;
    }>('SELECT status, submit_attempts, provider_publish_id FROM publications WHERE id = $1', [id]);
    expect(rows[0]).toMatchObject({ status: 'awaiting_creator_action', submit_attempts: 1 });
    // The provider holds exactly one operation for this key.
    const again = await publisher.getPublishStatus({
      accountId,
      idempotencyKey: (await getPublication(db.pool, id)).idempotencyKey,
    });
    expect(again?.publishId).toBe(rows[0]?.provider_publish_id);
  });

  it('resubmits only after the provider confirms nothing was posted', async () => {
    const { deps } = setup({ uploadDraft: { kind: 'transient', times: 1 } });
    const id = await duePublication();
    await schedulerTick({ ...deps, reconcileAfterSeconds: 0 });
    expect((await drain(deps, 'publication-execute'))[0]).toMatchObject({ status: 'reconciling' });

    await schedulerTick({ ...deps, reconcileAfterSeconds: 0 });
    expect((await drain(deps, 'publication-reconcile'))[0]).toMatchObject({
      status: 'ready',
      resubmitted: expect.any(String) as unknown,
    });
    expect((await drain(deps, 'publication-execute'))[0]).toMatchObject({ status: 'processing' });
    const { rows } = await db.pool.query<{ submit_attempts: number }>(
      'SELECT submit_attempts FROM publications WHERE id = $1',
      [id],
    );
    expect(rows[0]?.submit_attempts).toBe(2);
  });

  it('blocks on a provider authorization failure instead of retrying', async () => {
    const { deps } = setup({ uploadDraft: { kind: 'unauthorized' } });
    const id = await duePublication();
    await schedulerTick({ ...deps, reconcileAfterSeconds: 0 });
    expect((await drain(deps, 'publication-execute'))[0]).toMatchObject({
      status: 'blocked',
      reason: 'unauthorized',
    });
    const { rows } = await db.pool.query<{ severity: string }>(
      `SELECT severity FROM exceptions WHERE resource_id = $1 AND category = 'publication_rejected'`,
      [id],
    );
    expect(rows).toEqual([{ severity: 'critical' }]);
  });

  it('blocks at the gate when compliance has not passed, recording every reason', async () => {
    const { deps } = setup();
    const id = await duePublication({ compliant: false });
    expect(await schedulerTick({ ...deps, reconcileAfterSeconds: 0 })).toMatchObject({
      requested: 0,
      blocked: 1,
    });
    const publication = await getPublication(db.pool, id);
    expect(publication.status).toBe('blocked');
    expect(publication.gateResult).toMatchObject({
      allowed: false,
      reasons: [
        { gate: 'compliance', detail: 'The latest compliance check for this video is review.' },
      ],
    });
  });

  it('keeps real publishing off by default: every switch and a new account deny on a fresh database', async () => {
    const fresh = await createTestDatabase({ migrate: true });
    try {
      const { rows: switches } = await fresh.pool.query<{ publishing_enabled: boolean }>(
        `SELECT DISTINCT publishing_enabled FROM control_switches WHERE scope = 'market'`,
      );
      expect(switches).toEqual([{ publishing_enabled: false }]);
      const account = await createAccount(
        { pool: fresh.pool, actor: SYSTEM_ACTOR },
        { market: 'ID', platform: 'tiktok', timezone: 'Asia/Jakarta' },
      );
      expect(account.publishingMode).toBe('disabled');
    } finally {
      await fresh.drop();
    }
  });

  it('holds an ID publication at compliance review while the ID disclosure policy is unresearched', async () => {
    const { deps } = setup();
    const idAccount = await createAccount(ctx, {
      market: 'ID',
      platform: 'tiktok',
      timezone: 'Asia/Jakarta',
    });
    await setPublishingMode(ctx, idAccount.id, {
      mode: 'draft',
      reason: 'simulation',
      confirmDirect: false,
      version: 1,
    });
    await db.pool.query(`UPDATE control_switches SET publishing_enabled = true`);
    await syncCapabilities(db.pool, setup().registry);
    const sku = randomUUID().slice(0, 8);
    const product = await recordObservation(ctx, {
      market: 'ID',
      provider: 'manual',
      externalProductId: sku,
      title: `Lampu ${sku}`,
      currency: 'IDR',
      price: '150000.00',
      sourceUrl: `https://seller.example.test/${sku}`,
      evidenceType: 'owner_export',
    });
    const content = await createContent(ctx, {
      productId: product.id,
      market: 'ID',
      angle: 'review',
      language: 'id-ID',
      hook: 'Lampu meja: faktanya',
      script: 'Harga tercantum: Rp150.000.',
      caption: 'Lampu meja. #iklan',
      disclosureText: '#iklan',
      claimEvidence: [
        {
          claim: 'Harga tercantum: Rp150.000.',
          evidenceRefs: [product.latestObservation?.id ?? ''],
        },
      ],
    });
    await updateContent(ctx, content.id, { version: 1, status: 'approved' });
    const { rows } = await db.pool.query<{ id: string }>(
      `INSERT INTO videos (content_idea_id, market_id, render_status, storage_key, sha256, size_bytes, mime_type)
       SELECT id, market_id, 'rendered', 'videos/id/test.mp4', $2, 1024, 'video/mp4' FROM content_ideas WHERE id = $1 RETURNING id`,
      [content.id, randomUUID().replaceAll('-', '').padEnd(64, '1')],
    );
    const videoId = rows[0]?.id ?? '';
    expect((await checkCompliance(ctx, { contentId: content.id, videoId })).result).toBe('review');
    const pub = await schedulePublication(
      ctx,
      {
        videoId,
        accountId: idAccount.id,
        scheduledAt: new Date(Date.now() - 60_000).toISOString(),
      },
      `pub-${sku}`,
    );
    await schedulerTick({ ...deps, reconcileAfterSeconds: 0 });
    const blocked = await getPublication(db.pool, pub.id);
    expect(blocked.status).toBe('blocked');
    expect(blocked.gateResult).toMatchObject({
      reasons: [expect.objectContaining({ gate: 'compliance' })],
    });
  });

  it('enforces the daily cap per account', async () => {
    const { rows } = await db.pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM publications WHERE account_id = $1 AND submitted_at > now() - interval '24 hours'`,
      [accountId],
    );
    const { deps } = setup(undefined, rows[0]?.n ?? 0);
    const id = await duePublication();
    await schedulerTick({ ...deps, reconcileAfterSeconds: 0 });
    expect((await getPublication(db.pool, id)).gateResult).toMatchObject({
      reasons: [expect.objectContaining({ gate: 'rate_limit' })],
    });
  });

  describe('analytics', () => {
    it('ingests metrics, orders and statements, skipping unchanged orders on the next run', async () => {
      const { deps } = setup();
      const { startRun } = await import('@autopilot/domain');
      await startRun(ctx, { workflow: 'analytics-ingestion', market: 'US', input: {} });
      const [first] = await drain(deps, 'analytics-ingestion');
      expect(first).toMatchObject({ market: 'US', snapshots: 1 });
      expect((first as { orders: number }).orders).toBeGreaterThan(0);

      await startRun(ctx, { workflow: 'analytics-ingestion', market: 'US', input: {} });
      const [second] = await drain(deps, 'analytics-ingestion');
      expect(second).toMatchObject({
        orders: 0,
        ordersUnchanged: (first as { orders: number }).orders,
        statements: 0,
      });
    });

    it('summarizes per window and reports net contribution only at market level', async () => {
      const today = new Date().toISOString().slice(0, 10);
      const from = new Date(Date.now() - 92 * 86_400_000).toISOString().slice(0, 10);
      const before = await summarizeAnalytics(db.pool, {
        market: 'US',
        from,
        to: today,
        groupBy: 'niche',
      });
      expect(before.rows[0]).toMatchObject({
        metricWindow: 'lifetime',
        attributionWindow: 'mock-7d-click',
        sampleSize: 1,
        netContribution: null,
      });
      const row = before.rows[0];
      if (row?.views && row.productClicks !== null)
        expect(row.ctr).toBeCloseTo(row.productClicks / row.views, 5);

      await recordCost(ctx, {
        market: 'US',
        category: 'software',
        description: 'Editor',
        amount: '10.00',
        currency: 'USD',
        periodStart: from,
        periodEnd: today,
        source: 'manual',
      });
      const after = await summarizeAnalytics(db.pool, {
        market: 'US',
        from,
        to: today,
        groupBy: 'niche',
      });
      expect(after.totals.operatingCost).toBe('10.00');
      if (after.totals.settledCommission !== null) {
        expect(after.totals.netContribution).toBe(
          (Number(after.totals.settledCommission) - 10).toFixed(2),
        );
      } else {
        expect(after.totals.netContribution).toBeNull();
      }

      await recordCost(ctx, {
        market: 'US',
        category: 'other',
        description: 'IDR invoice',
        amount: '50000.00',
        currency: 'IDR',
        periodStart: today,
        periodEnd: today,
        source: 'manual',
      });
      const unconverted = await summarizeAnalytics(db.pool, {
        market: 'US',
        from,
        to: today,
        groupBy: 'niche',
      });
      expect(unconverted.totals.netContribution).toBeNull();
      expect(unconverted.totals.notes).toContain(
        '1 cost(s) have no amount in USD; net contribution is unknown.',
      );
    });
  });
});
