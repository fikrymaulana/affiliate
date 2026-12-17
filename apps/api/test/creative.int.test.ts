import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type {
  CreativeConcept,
  CreativeProject,
  CreativePromptSet,
  CreativeRevision,
  CreativeStoryboard,
} from '@autopilot/contracts';
import {
  recordCost,
  recordObservation,
  runCreativeGeneration,
  SYSTEM_ACTOR,
  type DomainContext,
} from '@autopilot/domain';
import { MockCreativeWriter } from '@autopilot/providers';
import { createHarness, type Harness } from './harness.js';

// A 1×1 PNG: enough for the type sniffer.
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

describe('Creative Studio (PostgreSQL)', () => {
  let h: Harness;
  let ctx: DomainContext;
  let productId: string;
  let observationId: string;
  const writer = new MockCreativeWriter();

  /** Runs the queued writer run the way the worker would. */
  async function work(projectId: string, runId: string, budget = 10) {
    const { rows } = await h.db.pool.query<{ input: Record<string, unknown> }>(
      'SELECT input FROM agent_runs WHERE id = $1',
      [runId],
    );
    const input = rows[0]?.input as {
      step: 'concepts' | 'storyboard' | 'scene';
      sceneKey?: string;
    };
    return runCreativeGeneration(ctx, writer, {
      projectId,
      runId,
      monthlyBudgetUsd: budget,
      request: { step: input.step, sceneKey: input.sceneKey },
    });
  }

  const project = async (id: string) =>
    (await h.call<CreativeProject>('reviewer', 'GET', `/v1/creative/projects/${id}`)).body;

  beforeAll(async () => {
    h = await createHarness();
    ctx = { pool: h.db.pool, actor: SYSTEM_ACTOR };
    const product = await recordObservation(ctx, {
      market: 'ID',
      provider: 'manual',
      externalProductId: `sku-${randomUUID()}`,
      title: 'Power bank 10.000 mAh',
      currency: 'IDR',
      price: '249000',
      rating: 4.8,
      reviewCount: 1200,
      sourceUrl: 'https://seller.example.test/pb',
      evidenceType: 'owner_export',
    });
    productId = product.id;
    const { rows } = await h.db.pool.query<{ id: string }>(
      'SELECT id FROM product_observations WHERE product_id = $1',
      [productId],
    );
    observationId = rows[0]?.id ?? '';
  });

  afterAll(async () => {
    await h.close();
  });

  it('runs product → concepts → storyboard → prompts → hand-off, keeping every version', async () => {
    const created = await h.call<CreativeProject>('owner', 'POST', '/v1/creative/projects', {
      body: {
        productId,
        settings: { durationSeconds: 15, userFacts: [{ text: 'Two USB-C ports' }] },
      },
    });
    expect(created.status).toBe(201);
    const p = created.body;
    expect(p.settings).toMatchObject({
      language: 'id-ID',
      durationSeconds: 15,
      style: null,
      aspectRatio: '9:16',
    });
    expect(p.product?.facts.map((f) => f.source)).toEqual(['recorded', 'recorded', 'user']);
    expect(p.product?.missing.join(' ')).toMatch(/No product URL/);

    // Storyboard before a concept is refused.
    const early = await h.call('owner', 'POST', `/v1/creative/projects/${p.id}/generate`, {
      body: { step: 'storyboard' },
    });
    expect(early.status).toBe(409);

    const job = await h.call<{ runId: string }>(
      'owner',
      'POST',
      `/v1/creative/projects/${p.id}/generate`,
      { body: { step: 'concepts' } },
    );
    expect(job.status).toBe(202);
    const again = await h.call<{ code: string }>(
      'owner',
      'POST',
      `/v1/creative/projects/${p.id}/generate`,
      { body: { step: 'concepts' } },
    );
    expect(again.status).toBe(409);
    expect(again.body.code).toBe('GENERATION_IN_PROGRESS');
    expect((await project(p.id)).pendingRunId).toBe(job.body.runId);

    await work(p.id, job.body.runId);
    let current = await project(p.id);
    expect(current.pendingRunId).toBeNull();
    expect(current.status).toBe('concepts_ready');
    const concepts = current.latest.concepts?.data.concepts as CreativeConcept[];
    expect(concepts).toHaveLength(3);
    expect(concepts[0]?.usp.evidenceRefs).toEqual([observationId]);

    // A person's edit is a new revision, and a stale base is refused.
    const edited = concepts.map((c, i) => (i === 0 ? { ...c, hook: 'Edited hook' } : c));
    const save = await h.call<CreativeRevision>(
      'reviewer',
      'POST',
      `/v1/creative/projects/${p.id}/revisions`,
      {
        body: { kind: 'concepts', baseRevision: 1, data: { concepts: edited } },
      },
    );
    expect(save.status).toBe(201);
    expect(save.body).toMatchObject({ revision: 2, source: 'user' });
    const stale = await h.call<{ code: string }>(
      'reviewer',
      'POST',
      `/v1/creative/projects/${p.id}/revisions`,
      {
        body: { kind: 'concepts', baseRevision: 1, data: { concepts } },
      },
    );
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe('REVISION_CONFLICT');

    const chosen = await h.call<CreativeProject>(
      'owner',
      'POST',
      `/v1/creative/projects/${p.id}/concept`,
      { body: { conceptId: 'c2' } },
    );
    expect(chosen.body.selectedConceptId).toBe('c2');

    const sbJob = await h.call<{ runId: string }>(
      'owner',
      'POST',
      `/v1/creative/projects/${p.id}/generate`,
      { body: { step: 'storyboard' } },
    );
    await work(p.id, sbJob.body.runId);
    current = await project(p.id);
    const sb = current.latest.storyboard?.data as CreativeStoryboard;
    expect(sb.conceptId).toBe('c2');
    expect(sb.scenes.at(-1)?.endSeconds).toBe(15);
    expect(sb.scenes.map((s) => s.key)).toEqual(['s1', 's2', 's3', 's4']);
    expect(sb.claims.every((c) => c.evidenceRefs.every((r) => r === observationId))).toBe(true);

    // Rewriting one scene keeps the others.
    const sceneJob = await h.call<{ runId: string }>(
      'owner',
      'POST',
      `/v1/creative/projects/${p.id}/generate`,
      { body: { step: 'scene', sceneKey: 's2' } },
    );
    await work(p.id, sceneJob.body.runId);
    current = await project(p.id);
    const rewritten = current.latest.storyboard?.data as CreativeStoryboard;
    expect(current.latest.storyboard?.revision).toBe(2);
    expect(rewritten.scenes[1]?.visual).toMatch(/^\[mock rewrite\]/);
    expect(rewritten.scenes[0]).toEqual(sb.scenes[0]);

    // Prompts for every tool, each from the same storyboard.
    for (const target of ['google_flow', 'gemini_veo', 'generic'] as const) {
      const res = await h.call<CreativeRevision>(
        'reviewer',
        'POST',
        `/v1/creative/projects/${p.id}/prompts`,
        { body: { target } },
      );
      expect(res.status).toBe(201);
      const set = res.body.data as CreativePromptSet;
      expect(set.basedOnStoryboard).toBe(2);
      expect(set.scenes.map((s) => s.sceneKey)).toEqual(['s1', 's2', 's3', 's4']);
      expect(set.master).toContain('9:16');
    }
    current = await project(p.id);
    expect(current.status).toBe('prompts_ready');
    expect(current.latest.prompts.map((r) => r.target).sort()).toEqual([
      'gemini_veo',
      'generic',
      'google_flow',
    ]);

    const history = await h.call<{ items: CreativeRevision[] }>(
      'reviewer',
      'GET',
      `/v1/creative/projects/${p.id}/revisions`,
    );
    expect(history.body.items).toHaveLength(7);

    // Hand-off creates one content package in the normal pipeline.
    const handoff = await h.call<{
      id: string;
      status: string;
      claimEvidence: unknown[];
      aiDisclosure: { required: boolean };
    }>('owner', 'POST', `/v1/creative/projects/${p.id}/handoff`);
    expect(handoff.status).toBe(201);
    expect(handoff.body.status).toBe('draft');
    expect(handoff.body.aiDisclosure.required).toBe(true);
    expect((await project(p.id)).contentId).toBe(handoff.body.id);
    const twice = await h.call<{ code: string }>(
      'owner',
      'POST',
      `/v1/creative/projects/${p.id}/handoff`,
    );
    expect(twice.body.code).toBe('ALREADY_HANDED_OFF');
  });

  it('stores files privately, checks their real type and serves byte ranges', async () => {
    const p = (
      await h.call<CreativeProject>('owner', 'POST', '/v1/creative/projects', {
        body: { productId },
      })
    ).body;
    const upload = (body: Buffer, query: string) =>
      h.call<{ id: string; mimeType: string; code?: string }>(
        'owner',
        'POST',
        `/v1/creative/projects/${p.id}/assets?${query}`,
        {
          body: body as unknown as string,
          contentType: 'application/octet-stream',
        },
      );
    const png = await upload(PNG, 'kind=product_image&fileName=front.png');
    expect(png.status).toBe(201);
    expect(png.body.mimeType).toBe('image/png');

    const fake = await upload(
      Buffer.from('<html><script>alert(1)</script></html>'),
      'kind=reference_image&fileName=x.png',
    );
    expect(fake.status).toBe(400);
    expect(fake.body.code).toBe('UNSUPPORTED_FILE');
    const notClip = await upload(PNG, 'kind=generated_clip&fileName=clip.png');
    expect(notClip.status).toBe(400);

    const file = await h.app.inject({
      method: 'GET',
      url: `/v1/creative/assets/${png.body.id}/file`,
      headers: { authorization: `Bearer ${await keyFor('reviewer')}`, range: 'bytes=0-7' },
    });
    expect(file.statusCode).toBe(206);
    expect(file.headers['content-type']).toBe('image/png');
    expect(file.headers['content-security-policy']).toContain('sandbox');
    expect(file.rawPayload.equals(PNG.subarray(0, 8))).toBe(true);

    const attach = await h.call<{ sceneKey: string | null }>(
      'reviewer',
      'PATCH',
      `/v1/creative/projects/${p.id}/assets/${png.body.id}`,
      { body: { sceneKey: 's1' } },
    );
    expect(attach.body.sceneKey).toBe('s1');
    const removed = await h.call(
      'reviewer',
      'DELETE',
      `/v1/creative/projects/${p.id}/assets/${png.body.id}`,
    );
    expect(removed.status).toBe(204);
    expect((await project(p.id)).assets).toEqual([]);
  });

  it('refuses automation writes and stops at the monthly AI budget', async () => {
    const denied = await h.call('automation', 'POST', '/v1/creative/projects', {
      body: { productId },
    });
    expect(denied.status).toBe(403);

    const p = (
      await h.call<CreativeProject>('owner', 'POST', '/v1/creative/projects', {
        body: { productId },
      })
    ).body;
    await recordCost(ctx, {
      market: 'ID',
      category: 'content_generation',
      description: 'Creative Studio (test)',
      amount: '5.00',
      currency: 'USD',
      periodStart: new Date().toISOString().slice(0, 10),
      periodEnd: new Date().toISOString().slice(0, 10),
      source: 'metered',
    });
    const job = await h.call<{ runId: string }>(
      'owner',
      'POST',
      `/v1/creative/projects/${p.id}/generate`,
      { body: { step: 'concepts' } },
    );
    await expect(work(p.id, job.body.runId, 5)).rejects.toMatchObject({
      code: 'AI_BUDGET_REACHED',
    });
    const after = await project(p.id);
    expect(after.pendingRunId).toBeNull();
    expect(after.latest.concepts).toBeNull();
  });

  it('accepts only a generated clip from the same project for rendering', async () => {
    const p = (
      await h.call<CreativeProject>('owner', 'POST', '/v1/creative/projects', {
        body: { productId },
      })
    ).body;
    const contentId = (
      await h.db.pool.query<{ content_id: string }>(
        `SELECT content_id FROM creative_projects WHERE content_id IS NOT NULL LIMIT 1`,
      )
    ).rows[0]?.content_id;
    expect(contentId).toBeDefined();
    await h.db.pool.query(`UPDATE content_ideas SET status = 'approved' WHERE id = $1`, [
      contentId,
    ]);
    const png = await h.call<{ id: string }>(
      'owner',
      'POST',
      `/v1/creative/projects/${p.id}/assets?kind=product_image&fileName=a.png`,
      {
        body: PNG as unknown as string,
        contentType: 'application/octet-stream',
      },
    );
    const res = await h.call<{ code: string }>('owner', 'POST', `/v1/content/${contentId}/render`, {
      body: { clipAssetId: png.body.id },
    });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('UNKNOWN_CLIP');
  });

  it('growth projects: no product, general-knowledge facts, phone-filming defaults, no hand-off', async () => {
    const { rows } = await h.db.pool.query<{ id: string }>(
      `INSERT INTO niches (name) VALUES ('Gadgets growth test') RETURNING id`,
    );
    const nicheId = rows[0]?.id ?? '';
    const created = await h.call<CreativeProject>('owner', 'POST', '/v1/creative/projects', {
      body: { kind: 'growth', market: 'ID', nicheId, topic: 'Mitos baterai HP' },
    });
    expect(created.status).toBe(201);
    const p = created.body;
    expect(p).toMatchObject({
      kind: 'growth',
      product: null,
      title: 'Mitos baterai HP',
      growth: { topic: 'Mitos baterai HP', niche: { id: nicheId, name: 'Gadgets growth test' } },
    });
    expect(p.settings).toMatchObject({ language: 'id-ID', style: 'educational' });
    expect(p.settings.instructions).toMatch(/hands and voice/);

    const bad = await h.call<{ code: string }>('owner', 'POST', '/v1/creative/projects', {
      body: { kind: 'growth', market: 'ID', productId },
    });
    expect(bad.body.code).toBe('GROWTH_HAS_NO_PRODUCT');

    const job = await h.call<{ runId: string }>(
      'owner',
      'POST',
      `/v1/creative/projects/${p.id}/generate`,
      { body: { step: 'concepts' } },
    );
    await work(p.id, job.body.runId);
    let current = await project(p.id);
    const concepts = current.latest.concepts?.data.concepts as CreativeConcept[];
    expect(concepts).toHaveLength(3);
    expect(concepts[0]?.usp.evidenceRefs).toEqual(['general-knowledge']);
    await h.call('owner', 'POST', `/v1/creative/projects/${p.id}/concept`, {
      body: { conceptId: 'c1' },
    });
    const sbJob = await h.call<{ runId: string }>(
      'owner',
      'POST',
      `/v1/creative/projects/${p.id}/generate`,
      { body: { step: 'storyboard' } },
    );
    await work(p.id, sbJob.body.runId);
    current = await project(p.id);
    const sb = current.latest.storyboard?.data as CreativeStoryboard;
    expect(sb.claims.map((c) => c.evidenceRefs)).toEqual([['general-knowledge']]);

    const prompts = await h.call('owner', 'POST', `/v1/creative/projects/${p.id}/prompts`, {
      body: { target: 'generic' },
    });
    expect(prompts.status).toBe(201);
    const handoff = await h.call<{ code: string }>(
      'owner',
      'POST',
      `/v1/creative/projects/${p.id}/handoff`,
    );
    expect(handoff.status).toBe(409);
    expect(handoff.body.code).toBe('NOT_A_PRODUCT_PROJECT');

    const renamed = await h.call<CreativeProject>(
      'owner',
      'PATCH',
      `/v1/creative/projects/${p.id}`,
      { body: { topic: 'Cara cek watt charger' } },
    );
    expect(renamed.body.growth?.topic).toBe('Cara cek watt charger');
    const list = await h.call<{
      items: { id: string; kind: string; topic: string | null; productId: string | null }[];
    }>('reviewer', 'GET', '/v1/creative/projects?market=ID');
    expect(list.body.items.find((x) => x.id === p.id)).toMatchObject({
      kind: 'growth',
      productId: null,
      topic: 'Cara cek watt charger',
    });
  });

  async function keyFor(role: 'reviewer'): Promise<string> {
    // The harness keeps keys private; mint a fresh one for raw requests.
    const { PgApiClientStore } = await import('@autopilot/database');
    return (
      await new PgApiClientStore(h.db.pool).create(`${role}-raw-${randomUUID().slice(0, 8)}`, role)
    ).key;
  }
});
