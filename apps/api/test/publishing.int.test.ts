import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  checkCompliance,
  createAccount,
  createContent,
  recordObservation,
  schedulePublication,
  setPublishingMode,
  SYSTEM_ACTOR,
  updateContent,
  type DomainContext,
} from '@autopilot/domain';
import {
  MockAnalyticsProvider,
  MockPublishingProvider,
  publishingResolver,
  syncCapabilities,
  type ProviderRegistry,
} from '@autopilot/providers';
import { createHarness, type Harness } from './harness.js';

type Obj = Record<string, unknown>;

const registry: ProviderRegistry = {
  affiliate: [],
  publishing: [new MockPublishingProvider()],
  analytics: [new MockAnalyticsProvider()],
  media: [],
  content: [],
  creative: [],
};

describe('publishing endpoints (PostgreSQL)', () => {
  let h: Harness;
  let ctx: DomainContext;
  let accountId: string;

  /** A compliant, rendered US video with a publication due now. */
  async function publication(): Promise<string> {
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
      caption: 'Lamp. This post contains affiliate links.',
      disclosureText: 'This post contains affiliate links.',
      claimEvidence: [
        { claim: 'Listed price: $19.99.', evidenceRefs: [product.latestObservation?.id ?? ''] },
      ],
    });
    await updateContent(ctx, content.id, { version: 1, status: 'approved' });
    const { rows } = await h.db.pool.query<{ id: string }>(
      `INSERT INTO videos (content_idea_id, market_id, render_status, storage_key, sha256, size_bytes, mime_type)
       SELECT id, market_id, 'rendered', 'videos/us/test.mp4', $2, 1024, 'video/mp4' FROM content_ideas WHERE id = $1
       RETURNING id`,
      [content.id, randomUUID().replaceAll('-', '').padEnd(64, '0')],
    );
    const videoId = rows[0]?.id ?? '';
    await checkCompliance(ctx, { contentId: content.id, videoId });
    const pub = await schedulePublication(
      ctx,
      { videoId, accountId, scheduledAt: new Date().toISOString() },
      `pub-${sku}`,
    );
    return pub.id;
  }

  beforeAll(async () => {
    h = await createHarness({
      publishing: {
        environmentMode: 'draft',
        resolveProvider: publishingResolver(registry, false),
      },
    });
    ctx = { pool: h.db.pool, actor: SYSTEM_ACTOR };
    accountId = (
      await createAccount(ctx, { market: 'US', platform: 'tiktok', timezone: 'America/Chicago' })
    ).id;
    await setPublishingMode(ctx, accountId, {
      mode: 'draft',
      reason: 'simulation',
      confirmDirect: false,
      version: 1,
    });
    await syncCapabilities(h.db.pool, registry);
  });
  afterAll(async () => {
    await h.close();
  });

  it('denies execution with every failing gate while publishing is switched off, then allows it', async () => {
    const id = await publication();
    const denied = await h.call('automation', 'POST', `/v1/publications/${id}/execute`);
    expect(denied.status).toBe(403);
    expect(denied.body).toMatchObject({
      code: 'PUBLISHING_BLOCKED',
      effectiveMode: 'disabled',
      reasons: expect.arrayContaining([
        expect.objectContaining({ gate: 'control_switch' }),
      ]) as unknown,
    });
    const blocked = await h.call('owner', 'GET', `/v1/publications/${id}`);
    expect(blocked.body).toMatchObject({ status: 'blocked' });

    await h.db.pool.query('UPDATE control_switches SET publishing_enabled = true');
    const accepted = await h.call('automation', 'POST', `/v1/publications/${id}/execute`);
    expect(accepted.status).toBe(202);
    const run = await h.call('owner', 'GET', `/v1/agent/runs/${accepted.body.runId as string}`);
    expect(run.body).toMatchObject({
      workflow: 'publication-execute',
      input: { publicationId: id },
    });
    expect((await h.call('owner', 'GET', `/v1/publications/${id}`)).body).toMatchObject({
      status: 'ready',
    });
  });

  it('stops one account with its kill switch while publishing is on everywhere else', async () => {
    // The first test switched publishing on globally; turn on the US market too.
    const before = await h.call<{ items: Obj[] }>('owner', 'GET', '/v1/controls');
    const us = before.body.items.find((c) => c.scope === 'market' && c.market === 'US');
    await h.call('owner', 'PUT', '/v1/controls', {
      body: {
        scope: 'market',
        market: 'US',
        publishingEnabled: true,
        reason: 'kill switch test',
        version: us?.version,
      },
    });
    const off = await h.call('owner', 'PUT', '/v1/controls', {
      body: { scope: 'account', accountId, publishingEnabled: false, reason: 'kill switch test' },
    });
    expect(off.status).toBe(200);

    const id = await publication();
    const denied = await h.call('automation', 'POST', `/v1/publications/${id}/execute`);
    expect(denied.status).toBe(403);
    expect(denied.body.reasons).toEqual([expect.objectContaining({ gate: 'control_switch' })]);

    await h.call('owner', 'PUT', '/v1/controls', {
      body: {
        scope: 'account',
        accountId,
        publishingEnabled: true,
        reason: 'kill switch test',
        version: off.body.version,
      },
    });
    expect((await h.call('automation', 'POST', `/v1/publications/${id}/execute`)).status).toBe(202);
    const audit = await h.call<{ items: Obj[] }>(
      'owner',
      'GET',
      `/v1/audit-logs?resourceType=control_switch&resourceId=${off.body.id as string}`,
    );
    expect(audit.body.items.length).toBeGreaterThanOrEqual(2);
  });

  it('refuses to reconcile a publication that was never submitted', async () => {
    const id = await publication();
    const res = await h.call('owner', 'POST', `/v1/publications/${id}/reconcile`);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('NOT_IN_FLIGHT');
  });

  it('records the creator action on a draft, never as a verified link', async () => {
    const id = await publication();
    const early = await h.call('owner', 'POST', `/v1/publications/${id}/creator-action`, {
      body: { version: 1, posted: true, productLinkStatus: 'attached_by_creator' },
    });
    expect(early.status).toBe(409);
    expect(early.body.code).toBe('NOT_AWAITING_CREATOR');

    await h.db.pool.query(
      `UPDATE publications SET status = 'awaiting_creator_action', publish_mode = 'draft', provider = 'mock',
              provider_publish_id = 'mock-pub-1', submitted_at = now() WHERE id = $1`,
      [id],
    );
    const current = await h.call('owner', 'GET', `/v1/publications/${id}`);
    const res = await h.call<Obj>('owner', 'POST', `/v1/publications/${id}/creator-action`, {
      body: {
        version: current.body.version,
        posted: true,
        providerPostId: 'post-1',
        productLinkStatus: 'attached_by_creator',
      },
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      status: 'published',
      providerPostId: 'post-1',
      productLinkStatus: 'attached_by_creator',
    });
  });

  it('summarizes analytics with market totals and rejects an inverted period', async () => {
    const today = new Date().toISOString().slice(0, 10);
    const res = await h.call(
      'operator_agent',
      'GET',
      `/v1/analytics/summary?market=US&from=${today}&to=${today}&groupBy=niche`,
    );
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      market: 'US',
      currency: 'USD',
      rows: [],
      totals: { settledCommission: null, operatingCost: '0.00', netContribution: null },
    });
    const bad = await h.call(
      'owner',
      'GET',
      '/v1/analytics/summary?market=US&from=2026-12-02&to=2026-12-01&groupBy=niche',
    );
    expect(bad.status).toBe(400);
  });
});
