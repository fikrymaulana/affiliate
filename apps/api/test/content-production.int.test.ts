import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { checkCompliance, claimRun, completeRun, SYSTEM_ACTOR } from '@autopilot/domain';
import { createHarness, type Harness } from './harness.js';

type Obj = Record<string, unknown>;
type Page = { items: Obj[]; nextCursor: string | null };

describe('render and compliance endpoints (PostgreSQL)', () => {
  let h: Harness;
  let contentId: string;
  let observationId: string;

  beforeAll(async () => {
    h = await createHarness();
    const product = await h.call('reviewer', 'POST', '/v1/products', {
      body: {
        market: 'US',
        provider: 'manual',
        externalProductId: 'sku-cp',
        title: 'Lamp',
        currency: 'USD',
        price: '19.99',
        sourceUrl: 'https://seller.example.test/lamp',
        evidenceType: 'owner_export',
      },
    });
    observationId = (product.body.latestObservation as Obj).id as string;
    const content = await h.call('automation', 'POST', '/v1/content', {
      body: {
        productId: product.body.id,
        market: 'US',
        angle: 'review',
        language: 'en-US',
        hook: 'The lamp: the facts',
        script: 'Listed price: $19.99.',
        caption: 'Lamp. This post contains affiliate links.',
        disclosureText: 'This post contains affiliate links.',
        onScreenText: ['Listed price: $19.99.'],
        claimEvidence: [{ claim: 'Listed price: $19.99.', evidenceRefs: [observationId] }],
      },
    });
    contentId = content.body.id as string;
  });
  afterAll(async () => {
    await h.close();
  });

  it('refuses to queue a render for content that is not approved', async () => {
    const res = await h.call('automation', 'POST', `/v1/content/${contentId}/render`);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('CONTENT_NOT_APPROVED');
  });

  it('queues a render once the content is approved', async () => {
    await h.call('reviewer', 'PATCH', `/v1/content/${contentId}`, {
      body: { version: 1, status: 'approved' },
    });
    const res = await h.call('automation', 'POST', `/v1/content/${contentId}/render`);
    expect(res.status).toBe(202);
    const run = await h.call('owner', 'GET', `/v1/agent/runs/${res.body.runId as string}`);
    expect(run.body).toMatchObject({ workflow: 'content-render', input: { contentId } });
  });

  it('queues a compliance check and lists its result once a worker has run it', async () => {
    const res = await h.call('reviewer', 'POST', `/v1/content/${contentId}/compliance`, {
      body: {},
    });
    expect(res.status).toBe(202);
    const claimed = await claimRun(h.db.pool, res.body.runId as string);
    const check = await checkCompliance({ pool: h.db.pool, actor: SYSTEM_ACTOR }, { contentId });
    await completeRun(h.db.pool, claimed?.id ?? '', { result: check.result });

    const checks = await h.call<Page>(
      'operator_agent',
      'GET',
      `/v1/content/${contentId}/compliance`,
    );
    expect(checks.body.items[0]).toMatchObject({
      result: 'pass',
      videoId: null,
      policyVersion: 'claims@v1,disclosure@v1,media@v1,overlay@v1,products@v1',
      findings: [],
    });
    expect((await h.call('owner', 'GET', `/v1/jobs/${res.body.jobId as string}`)).body.status).toBe(
      'completed',
    );
  });

  it('validates the video reference and the caller role', async () => {
    expect(
      (
        await h.call('reviewer', 'POST', `/v1/content/${contentId}/compliance`, {
          body: { videoId: 'nope' },
        })
      ).status,
    ).toBe(400);
    expect((await h.call('operator_agent', 'POST', `/v1/content/${contentId}/render`)).status).toBe(
      403,
    );
  });
});
