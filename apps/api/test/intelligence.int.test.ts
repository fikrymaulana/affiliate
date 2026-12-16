import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  claimRun,
  completeRun,
  planCampaign,
  scoreProducts,
  SYSTEM_ACTOR,
} from '@autopilot/domain';
import { createHarness, type Harness } from './harness.js';

type Obj = Record<string, unknown>;
type Page = { items: Obj[]; nextCursor: string | null };

describe('product intelligence API (PostgreSQL)', () => {
  let h: Harness;
  let productId: string;

  /** Does what the worker does for a run, so the API can be tested without it. */
  async function executeRun(runId: string, work: (input: Obj) => Promise<Obj>) {
    const run = await claimRun(h.db.pool, runId);
    if (!run) throw new Error('run not claimable');
    await completeRun(h.db.pool, runId, await work(run.input));
  }

  beforeAll(async () => {
    h = await createHarness();
    const res = await h.call('reviewer', 'POST', '/v1/products', {
      body: {
        market: 'ID',
        provider: 'manual',
        externalProductId: 'sku-intel',
        title: 'Rice Cooker',
        currency: 'IDR',
        price: '349000.00',
        commissionRate: 0.08,
        reviewCount: 1200,
        rating: 4.7,
        sourceUrl: 'https://seller.example.test/rc',
        evidenceType: 'owner_export',
      },
    });
    productId = res.body.id as string;
  });
  afterAll(async () => {
    await h.close();
  });

  it('exposes and updates the per-market freshness window', async () => {
    const markets = await h.call<Page>('operator_agent', 'GET', '/v1/markets');
    expect(markets.body.items.map((m) => m.freshnessHours)).toEqual([72, 72]);
    const updated = await h.call('owner', 'PATCH', '/v1/markets/ID', {
      body: { freshnessHours: 48 },
    });
    expect(updated.body.freshnessHours).toBe(48);
    expect(
      (await h.call('owner', 'PATCH', '/v1/markets/ID', { body: { freshnessHours: 0 } })).status,
    ).toBe(400);
  });

  it('queues scoring as a job whose status follows the run to completion', async () => {
    const accepted = await h.call('automation', 'POST', `/v1/products/${productId}/score`, {
      body: {},
    });
    expect(accepted.status).toBe(202);
    expect(accepted.body).toMatchObject({
      status: 'queued',
      jobId: expect.any(String) as unknown,
      runId: expect.any(String) as unknown,
    });

    const jobId = accepted.body.jobId as string;
    expect((await h.call('operator_agent', 'GET', `/v1/jobs/${jobId}`)).body).toMatchObject({
      status: 'queued',
      queue: 'agent-runs',
      attempts: 0,
      result: null,
    });

    await executeRun(accepted.body.runId as string, async (input) =>
      scoreProducts(
        { pool: h.db.pool, actor: SYSTEM_ACTOR },
        { productIds: input.productIds as string[] },
      ),
    );
    const done = await h.call('operator_agent', 'GET', `/v1/jobs/${jobId}`);
    expect(done.body).toMatchObject({ status: 'completed', attempts: 1, result: { scored: 1 } });
    expect(done.body.finishedAt).toEqual(expect.any(String));

    const product = await h.call('owner', 'GET', `/v1/products/${productId}`);
    expect(product.body.lifecycleStatus).toBe('candidate');
    expect(product.body.latestScore).toMatchObject({ modelVersion: 'v1', confidence: 70 });
    const ranked = await h.call<Page>('owner', 'GET', '/v1/scores?market=ID');
    expect(ranked.body.items[0]?.productId).toBe(productId);
    expect(String(ranked.body.items[0]?.rationale)).toMatch(
      /A prioritization heuristic, not a sales prediction/,
    );
  });

  it('queues campaign planning and validates its options', async () => {
    const campaign = await h.call('owner', 'POST', '/v1/campaigns', {
      body: { market: 'ID', name: 'Intel' },
    });
    const campaignId = campaign.body.id as string;
    expect(
      (
        await h.call('owner', 'POST', `/v1/campaigns/${campaignId}/plan`, {
          body: { maxProducts: 0 },
        })
      ).status,
    ).toBe(400);

    const accepted = await h.call('reviewer', 'POST', `/v1/campaigns/${campaignId}/plan`, {
      body: { maxPerNiche: 2 },
    });
    expect(accepted.status).toBe(202);
    await executeRun(accepted.body.runId as string, async (input) => {
      const result = await planCampaign(
        { pool: h.db.pool, actor: SYSTEM_ACTOR },
        input.campaignId as string,
        input.options as Obj,
      );
      return { proposed: result.proposed.length };
    });
    const products = await h.call<Page>('owner', 'GET', `/v1/campaigns/${campaignId}/products`);
    expect(products.body.items).toEqual([
      expect.objectContaining({ productId, status: 'proposed' }),
    ]);
  });

  it('returns 404 for unknown products, campaigns and jobs', async () => {
    const missing = '00000000-0000-4000-8000-000000000000';
    expect(
      (await h.call('owner', 'POST', `/v1/products/${missing}/score`, { body: {} })).status,
    ).toBe(404);
    expect(
      (await h.call('owner', 'POST', `/v1/campaigns/${missing}/plan`, { body: {} })).status,
    ).toBe(404);
    expect((await h.call('owner', 'GET', '/v1/jobs/no-such-job')).status).toBe(404);
  });

  it('starts resource workflows only through their endpoint', async () => {
    for (const [workflow, endpoint] of [
      ['publication-execute', 'POST /publications/{publicationId}/execute'],
      ['optimization-report', 'POST /reports'],
      ['content-render', 'POST /content/{contentId}/render'],
    ]) {
      const res = await h.call('automation', 'POST', '/v1/agent/runs', {
        body: { workflow, market: 'ID', input: { publicationId: productId } },
      });
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ code: 'WORKFLOW_HAS_ENDPOINT', details: { endpoint } });
    }
  });

  it('lets operator_agent read job status but not start scoring', async () => {
    expect(
      (await h.call('operator_agent', 'POST', `/v1/products/${productId}/score`, { body: {} }))
        .status,
    ).toBe(403);
  });
});
