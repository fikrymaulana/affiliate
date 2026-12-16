import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { raiseException, relayOutbox, type PendingEvent } from '@autopilot/domain';
import { createHarness, type Harness } from './harness.js';

type Obj = Record<string, unknown>;
type Page = { items: Obj[]; nextCursor: string | null };

describe('campaign → content → publication workflow (PostgreSQL)', () => {
  let h: Harness;
  const ids: Record<string, string> = {};

  async function createProduct(market: 'ID' | 'US', sku: string): Promise<string> {
    const res = await h.call('reviewer', 'POST', '/v1/products', {
      body: {
        market,
        provider: 'manual',
        externalProductId: sku,
        title: `Product ${sku}`,
        currency: market === 'ID' ? 'IDR' : 'USD',
        sourceUrl: `https://shop.example.test/${sku}`,
        evidenceType: 'manual_entry',
      },
    });
    return res.body.id as string;
  }

  /** Rendering arrives in Phase 5; insert a rendered video directly. */
  async function insertVideo(contentId: string, status = 'rendered'): Promise<string> {
    const { rows } = await h.db.pool.query<{ id: string }>(
      `INSERT INTO videos (content_idea_id, market_id, render_status, storage_key, sha256)
       SELECT id, market_id, $2, 'videos/test.mp4', repeat('a', 64) FROM content_ideas WHERE id = $1 RETURNING id`,
      [contentId, status],
    );
    return (rows[0] as { id: string }).id;
  }

  beforeAll(async () => {
    h = await createHarness();
    ids.idAccount = (
      await h.call('owner', 'POST', '/v1/accounts', {
        body: { market: 'ID', timezone: 'Asia/Jakarta' },
      })
    ).body.id as string;
    ids.idAccount2 = (
      await h.call('owner', 'POST', '/v1/accounts', {
        body: { market: 'ID', timezone: 'Asia/Makassar' },
      })
    ).body.id as string;
    ids.usAccount = (
      await h.call('owner', 'POST', '/v1/accounts', {
        body: { market: 'US', timezone: 'America/New_York' },
      })
    ).body.id as string;
    ids.idProduct = await createProduct('ID', 'id-1');
    ids.usProduct = await createProduct('US', 'us-1');
  });
  afterAll(async () => {
    await h.close();
  });

  describe('campaigns', () => {
    it('creates a draft campaign on the active scoring model', async () => {
      const res = await h.call('automation', 'POST', '/v1/campaigns', {
        body: { market: 'ID', name: 'December ID' },
      });
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({
        status: 'draft',
        scoringModelVersion: 'v1',
        targetVideosPerDay: 1,
      });
      ids.campaign = res.body.id as string;
    });

    it('cannot activate without a selected, eligible product', async () => {
      const res = await h.call('owner', 'PATCH', `/v1/campaigns/${ids.campaign}`, {
        body: { version: 1, status: 'active' },
      });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('NO_ELIGIBLE_PRODUCTS');
    });

    it('rejects a product from another market', async () => {
      const res = await h.call('owner', 'POST', `/v1/campaigns/${ids.campaign}/products`, {
        body: { productId: ids.usProduct, status: 'selected', rationale: 'wrong market' },
      });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('INVALID_REFERENCE');
    });

    it('activates once a product is selected, then follows the state machine', async () => {
      const selected = await h.call('reviewer', 'POST', `/v1/campaigns/${ids.campaign}/products`, {
        body: { productId: ids.idProduct, status: 'selected', rationale: 'strong demo potential' },
      });
      expect(selected.body).toMatchObject({ status: 'selected', selectedBy: 'reviewer-test' });

      const active = await h.call('owner', 'PATCH', `/v1/campaigns/${ids.campaign}`, {
        body: { version: 1, status: 'active' },
      });
      expect(active.body).toMatchObject({ status: 'active', version: 2 });

      const backToDraft = await h.call('owner', 'PATCH', `/v1/campaigns/${ids.campaign}`, {
        body: { version: 2, status: 'draft' },
      });
      expect(backToDraft.body.code).toBe('INVALID_TRANSITION');

      const listed = await h.call<Page>(
        'operator_agent',
        'GET',
        `/v1/campaigns/${ids.campaign}/products`,
      );
      expect(listed.body.items).toHaveLength(1);
    });

    it('treats a completed campaign as closed', async () => {
      const other = await h.call('owner', 'POST', '/v1/campaigns', {
        body: { market: 'ID', name: 'Short' },
      });
      const cancelled = await h.call('owner', 'PATCH', `/v1/campaigns/${other.body.id as string}`, {
        body: { version: 1, status: 'cancelled' },
      });
      expect(cancelled.body.status).toBe('cancelled');
      const edit = await h.call('owner', 'PATCH', `/v1/campaigns/${other.body.id as string}`, {
        body: { version: 2, name: 'x' },
      });
      expect(edit.body.code).toBe('CAMPAIGN_CLOSED');
    });

    it('rejects an end date before the start date', async () => {
      const res = await h.call('owner', 'POST', '/v1/campaigns', {
        body: { market: 'ID', name: 'Bad dates', startDate: '2026-12-20', endDate: '2026-12-01' },
      });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('CONSTRAINT_VIOLATION');
    });
  });

  describe('affiliate links', () => {
    it('rejects a product and account from different markets', async () => {
      const res = await h.call('owner', 'POST', '/v1/affiliate-links', {
        body: {
          productId: ids.idProduct,
          accountId: ids.usAccount,
          provider: 'manual',
          url: 'https://aff.example.test/x',
        },
      });
      expect(res.body.code).toBe('MARKET_MISMATCH');
    });

    it('registers a link for the account and rejects a duplicate URL', async () => {
      const body = {
        productId: ids.idProduct,
        accountId: ids.idAccount,
        provider: 'manual',
        url: 'https://aff.example.test/id-1',
      };
      const res = await h.call('owner', 'POST', '/v1/affiliate-links', { body });
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({ market: 'ID', status: 'active' });
      ids.link = res.body.id as string;
      expect((await h.call('owner', 'POST', '/v1/affiliate-links', { body })).body.code).toBe(
        'DUPLICATE',
      );
    });
  });

  describe('content', () => {
    const content = (overrides: Obj = {}) => ({
      productId: ids.idProduct,
      campaignId: ids.campaign,
      market: 'ID',
      angle: 'problem',
      language: 'id-ID',
      hook: 'Capek blender ribet?',
      script: 'Skrip contoh.',
      ...overrides,
    });

    it('requires the market language', async () => {
      const res = await h.call('automation', 'POST', '/v1/content', {
        body: content({ language: 'en-US' }),
      });
      expect(res.body.code).toBe('LANGUAGE_MISMATCH');
    });

    it('rejects a product from another market', async () => {
      const res = await h.call('automation', 'POST', '/v1/content', {
        body: content({ productId: ids.usProduct }),
      });
      expect(res.body.code).toBe('INVALID_REFERENCE');
    });

    it('creates a draft with compliance pending and omits absent optional fields', async () => {
      const res = await h.call('automation', 'POST', '/v1/content', {
        body: content({ affiliateLinkId: ids.link }),
      });
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({
        status: 'draft',
        complianceStatus: 'pending',
        approvedBy: null,
      });
      expect(res.body).not.toHaveProperty('caption');
      expect(res.body).not.toHaveProperty('aiDisclosure');
      ids.content = res.body.id as string;
    });

    it('approval is recorded and any compliance-relevant edit sends it back to draft', async () => {
      const approved = await h.call('reviewer', 'PATCH', `/v1/content/${ids.content}`, {
        body: { version: 1, status: 'approved' },
      });
      expect(approved.body).toMatchObject({ status: 'approved', approvedBy: 'reviewer-test' });

      const edited = await h.call('reviewer', 'PATCH', `/v1/content/${ids.content}`, {
        body: { version: 2, caption: 'Caption baru', hashtags: ['#dapur'] },
      });
      expect(edited.body).toMatchObject({
        status: 'draft',
        complianceStatus: 'pending',
        approvedBy: null,
        caption: 'Caption baru',
        hashtags: ['#dapur'],
      });

      const reapproved = await h.call('reviewer', 'PATCH', `/v1/content/${ids.content}`, {
        body: { version: 3, status: 'approved' },
      });
      expect(reapproved.body.status).toBe('approved');
    });

    it('lists compliance checks (none until Phase 5)', async () => {
      const res = await h.call<Page>('owner', 'GET', `/v1/content/${ids.content}/compliance`);
      expect(res.body.items).toEqual([]);
    });
  });

  describe('publications', () => {
    it('only schedules rendered videos', async () => {
      const pending = await insertVideo(ids.content as string, 'pending');
      const res = await h.call('automation', 'POST', '/v1/publications', {
        body: { videoId: pending, accountId: ids.idAccount, scheduledAt: '2026-12-20T03:00:00Z' },
      });
      expect(res.body.code).toBe('VIDEO_NOT_RENDERED');
      ids.video = await insertVideo(ids.content as string);
    });

    it('reports a missing referenced video as an invalid reference', async () => {
      const res = await h.call('automation', 'POST', '/v1/publications', {
        body: {
          videoId: '00000000-0000-4000-8000-000000000000',
          accountId: ids.idAccount,
          scheduledAt: '2026-12-20T03:00:00Z',
        },
      });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('INVALID_REFERENCE');
    });

    it('rejects a video and account from different markets', async () => {
      const res = await h.call('automation', 'POST', '/v1/publications', {
        body: { videoId: ids.video, accountId: ids.usAccount, scheduledAt: '2026-12-20T03:00:00Z' },
      });
      expect(res.body.code).toBe('MARKET_MISMATCH');
    });

    it("rejects another account's affiliate link", async () => {
      const res = await h.call('automation', 'POST', '/v1/publications', {
        body: {
          videoId: ids.video,
          accountId: ids.idAccount2,
          affiliateLinkId: ids.link,
          scheduledAt: '2026-12-20T03:00:00Z',
        },
      });
      expect(res.body.code).toBe('LINK_ACCOUNT_MISMATCH');
    });

    it('schedules with the Idempotency-Key as the publication key', async () => {
      const res = await h.call('automation', 'POST', '/v1/publications', {
        body: {
          videoId: ids.video,
          accountId: ids.idAccount,
          affiliateLinkId: ids.link,
          scheduledAt: '2026-12-20T03:00:00Z',
        },
        idempotencyKey: 'pub-2026-12-20-id-1',
      });
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({
        status: 'queued',
        publishMode: null,
        productLinkStatus: 'unknown',
        idempotencyKey: 'pub-2026-12-20-id-1',
        provider: 'tiktok',
      });
      ids.publication = res.body.id as string;
    });

    it('filters due publications', async () => {
      const due = await h.call<Page>(
        'automation',
        'GET',
        '/v1/publications?status=queued&dueBefore=2026-12-21T00:00:00Z',
      );
      expect(due.body.items.map((p) => p.id)).toContain(ids.publication);
      const notYet = await h.call<Page>(
        'automation',
        'GET',
        '/v1/publications?dueBefore=2026-12-19T00:00:00Z',
      );
      expect(notYet.body.items).toEqual([]);
    });

    it('cancels before submission but never after', async () => {
      const second = await h.call('automation', 'POST', '/v1/publications', {
        body: { videoId: ids.video, accountId: ids.idAccount, scheduledAt: '2026-12-21T03:00:00Z' },
      });
      await h.db.pool.query(
        "UPDATE publications SET status = 'submitting', publish_mode = 'draft' WHERE id = $1",
        [second.body.id],
      );
      const refused = await h.call(
        'reviewer',
        'POST',
        `/v1/publications/${second.body.id as string}/cancel`,
      );
      expect(refused.body.code).toBe('PUBLICATION_SUBMITTED');

      const cancelled = await h.call(
        'reviewer',
        'POST',
        `/v1/publications/${ids.publication}/cancel`,
      );
      expect(cancelled.body).toMatchObject({
        status: 'cancelled',
        statusReason: 'cancelled by reviewer-test',
      });
    });
  });

  describe('analytics and costs', () => {
    it('requires a currency for money and the market currency', async () => {
      const base = {
        publicationId: ids.publication,
        provider: 'manual',
        metricWindow: 'lifetime',
        observedAt: '2026-12-21T00:00:00Z',
      };
      expect(
        (
          await h.call('automation', 'POST', '/v1/analytics/snapshots', {
            body: { ...base, estimatedCommission: '1000.00' },
          })
        ).body.code,
      ).toBe('CURRENCY_REQUIRED');
      expect(
        (
          await h.call('automation', 'POST', '/v1/analytics/snapshots', {
            body: { ...base, estimatedCommission: '1.00', currency: 'USD' },
          })
        ).body.code,
      ).toBe('CURRENCY_MISMATCH');
    });

    it('stores an immutable snapshot and omits metrics that were not reported', async () => {
      const body = {
        publicationId: ids.publication,
        provider: 'manual',
        metricWindow: 'lifetime',
        attributionWindow: '7d-click',
        observedAt: '2026-12-21T00:00:00Z',
        views: 1200,
        productClicks: 30,
        currency: 'IDR',
        estimatedCommission: '45000.00',
      };
      const res = await h.call('automation', 'POST', '/v1/analytics/snapshots', { body });
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({
        market: 'ID',
        views: 1200,
        productClicks: 30,
        estimatedCommission: '45000.00',
      });
      expect(res.body).not.toHaveProperty('settledCommission');
      expect(res.body).not.toHaveProperty('likes');
      const duplicate = await h.call('automation', 'POST', '/v1/analytics/snapshots', { body });
      expect(duplicate.body.code).toBe('DUPLICATE');
      const listed = await h.call<Page>(
        'operator_agent',
        'GET',
        `/v1/analytics/snapshots?publicationId=${ids.publication}`,
      );
      expect(listed.body.items).toHaveLength(1);
    });

    it('lists affiliate orders (imported from Phase 3)', async () => {
      const res = await h.call<Page>('owner', 'GET', '/v1/analytics/orders?market=ID');
      expect(res.body.items).toEqual([]);
    });

    it('records a USD-billed cost against the ID market with its FX conversion', async () => {
      const res = await h.call('owner', 'POST', '/v1/costs', {
        body: {
          market: 'ID',
          category: 'content_generation',
          description: 'LLM usage December',
          amount: '12.50',
          currency: 'USD',
          amountMarketCurrency: '203125.00',
          fxRate: 16250,
          fxSource: 'owner bank statement',
          periodStart: '2026-12-01',
          periodEnd: '2026-12-31',
        },
      });
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({
        currency: 'USD',
        amountMarketCurrency: '203125.00',
        periodStart: '2026-12-01',
      });
      const missingRate = await h.call('owner', 'POST', '/v1/costs', {
        body: {
          market: 'ID',
          category: 'other',
          description: 'x',
          amount: '1.00',
          currency: 'USD',
          amountMarketCurrency: '16000.00',
          periodStart: '2026-12-01',
          periodEnd: '2026-12-01',
        },
      });
      expect(missingRate.status).toBe(400);
      const listed = await h.call<Page>(
        'owner',
        'GET',
        '/v1/costs?market=ID&from=2026-12-15&to=2026-12-16',
      );
      expect(listed.body.items).toHaveLength(1);
    });
  });

  describe('agent runs and the outbox', () => {
    it('queues a run and its outbox event in one transaction', async () => {
      const res = await h.call('automation', 'POST', '/v1/agent/runs', {
        body: { workflow: 'product-discovery', market: 'ID', input: { niche: 'kitchen' } },
      });
      expect(res.status).toBe(202);
      expect(res.body).toMatchObject({
        status: 'queued',
        triggerType: 'scheduled',
        market: 'ID',
        agentName: 'automation-test',
      });
      const { rows } = await h.db.pool.query<{ id: string; payload: Obj }>(
        "SELECT id, payload FROM outbox_events WHERE event_type = 'agent_run.requested' AND published_at IS NULL",
      );
      expect(rows).toHaveLength(1);
      expect(rows[0]?.id).toBe(res.body.jobId);
      expect(rows[0]?.payload).toMatchObject({ runId: res.body.id, workflow: 'product-discovery' });

      const detail = await h.call(
        'operator_agent',
        'GET',
        `/v1/agent/runs/${res.body.id as string}`,
      );
      expect(detail.body).toMatchObject({ input: { niche: 'kitchen' }, actions: [] });
    });

    it('relays events once and backs off on delivery failure', async () => {
      const failing = await relayOutbox(h.db.pool, () => Promise.reject(new Error('redis down')));
      expect(failing).toEqual({ delivered: 0, failed: 1 });
      const { rows: afterFail } = await h.db.pool.query<{
        attempts: number;
        last_error: string;
        due: boolean;
      }>('SELECT attempts, last_error, available_at > now() AS due FROM outbox_events');
      expect(afterFail[0]).toMatchObject({ attempts: 1, last_error: 'redis down', due: true });

      // Not yet due: nothing is picked up.
      expect(await relayOutbox(h.db.pool, () => Promise.resolve())).toEqual({
        delivered: 0,
        failed: 0,
      });
      await h.db.pool.query('UPDATE outbox_events SET available_at = now()');

      const delivered: PendingEvent[] = [];
      const ok = await relayOutbox(h.db.pool, (event) => {
        delivered.push(event);
        return Promise.resolve();
      });
      expect(ok).toEqual({ delivered: 1, failed: 0 });
      expect(delivered[0]?.eventType).toBe('agent_run.requested');
      expect(await relayOutbox(h.db.pool, () => Promise.resolve())).toEqual({
        delivered: 0,
        failed: 0,
      });
    });

    it('refuses to start runs while the market is paused', async () => {
      const controls = await h.call<Page>('owner', 'GET', '/v1/controls');
      const us = controls.body.items.find((s) => s.market === 'US') as Obj;
      await h.call('owner', 'PUT', '/v1/controls', {
        body: {
          scope: 'market',
          market: 'US',
          jobsEnabled: false,
          reason: 'pause test',
          version: us.version,
        },
      });
      const res = await h.call('automation', 'POST', '/v1/agent/runs', {
        body: { workflow: 'product-discovery', market: 'US' },
      });
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('JOBS_PAUSED');
    });

    it('rejects an unknown workflow', async () => {
      const res = await h.call('automation', 'POST', '/v1/agent/runs', {
        body: { workflow: 'scrape-tiktok', market: 'ID' },
      });
      expect(res.status).toBe(400);
    });
  });

  describe('exceptions and reports', () => {
    it('moves exceptions forward only', async () => {
      const id = await raiseException(h.db.pool, {
        severity: 'warning',
        category: 'workflow_failed',
        title: 'Discovery failed for ID',
        details: { runId: 'x' },
      });
      const open = await h.call<Page>('operator_agent', 'GET', '/v1/exceptions?status=open');
      expect(open.body.items.map((e) => e.id)).toContain(id);

      const resolved = await h.call('reviewer', 'PATCH', `/v1/exceptions/${id}`, {
        body: { status: 'resolved', note: 'rerun ok' },
      });
      expect(resolved.body).toMatchObject({ status: 'resolved', resolvedBy: 'reviewer-test' });
      expect(resolved.body.acknowledgedAt).toEqual(expect.any(String));

      const reopen = await h.call('reviewer', 'PATCH', `/v1/exceptions/${id}`, {
        body: { status: 'acknowledged' },
      });
      expect(reopen.body.code).toBe('INVALID_TRANSITION');
    });

    it('lists reports (generated from Phase 7)', async () => {
      expect((await h.call<Page>('operator_agent', 'GET', '/v1/reports')).body.items).toEqual([]);
    });
  });
});
