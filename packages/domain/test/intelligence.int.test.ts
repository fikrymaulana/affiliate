import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase, type TestDatabase } from '@autopilot/database/testing';
import {
  computeScore,
  createCampaign,
  loadScoringModel,
  planCampaign,
  recordObservation,
  scoreProducts,
  SYSTEM_ACTOR,
  upsertCampaignProduct,
  type DomainContext,
  type ScoringEvidence,
} from '../src/index.js';

describe('scoring and planning (PostgreSQL)', () => {
  let db: TestDatabase;
  let ctx: DomainContext;
  const ids: Record<string, string> = {};
  const recent = () => new Date(Date.now() - 3_600_000).toISOString();

  async function product(
    sku: string,
    niche: string | null,
    overrides: Record<string, unknown> = {},
  ) {
    const nicheId = niche
      ? (await db.pool.query<{ id: string }>('SELECT id FROM niches WHERE name = $1', [niche]))
          .rows[0]?.id
      : undefined;
    const created = await recordObservation(ctx, {
      market: 'ID',
      provider: 'manual',
      externalProductId: sku,
      title: sku,
      currency: 'IDR',
      price: '100000.00',
      commissionRate: 0.1,
      reviewCount: 500,
      rating: 4.6,
      availability: 'available',
      sourceUrl: `https://seller.example.test/${sku}`,
      evidenceType: 'owner_export',
      observedAt: recent(),
      ...(nicheId ? { nicheId } : {}),
      ...overrides,
    });
    ids[sku] = created.id;
    return created.id;
  }

  beforeAll(async () => {
    db = await createTestDatabase({ migrate: true });
    ctx = { pool: db.pool, actor: SYSTEM_ACTOR };
    // Kitchen: five strong products; gadgets: two; plus one product per exclusion rule.
    for (let i = 0; i < 5; i += 1)
      await product(`kitchen-${i}`, 'Home and Kitchen', { reviewCount: 5000 - i * 500 });
    await product('gadget-0', 'Gadgets and Technology', { reviewCount: 300 });
    await product('gadget-1', 'Gadgets and Technology', { reviewCount: 200 });
    await product('stale', 'Gadgets and Technology', { observedAt: '2026-01-01T00:00:00Z' });
    await product('ineligible', 'Gadgets and Technology');
    await product('low-confidence', 'Gadgets and Technology', {
      commissionRate: undefined,
      reviewCount: undefined,
      rating: undefined,
      availability: undefined,
    });
    await product('restricted-niche', 'Beauty and Personal Care');
    await product('unavailable', 'Travel and Lifestyle', { availability: 'unavailable' });
    await db.pool.query(`UPDATE products SET eligibility_status = 'ineligible' WHERE id = $1`, [
      ids.ineligible,
    ]);
    await db.pool.query(
      `UPDATE niches SET policy_risk = 'restricted' WHERE name = 'Beauty and Personal Care'`,
    );
  });
  afterAll(async () => {
    await db.drop();
  });

  describe('scoreProducts', () => {
    it('scores a market, stores the inputs and advances discovered products to candidates', async () => {
      const asOf = new Date();
      const result = await scoreProducts(ctx, { market: 'ID', asOf });
      expect(result.scored).toBe(Object.keys(ids).length);
      const { rows } = await db.pool.query<{ lifecycle_status: string }>(
        'SELECT DISTINCT lifecycle_status FROM products',
      );
      expect(rows.map((r) => r.lifecycle_status)).toEqual(['candidate']);
    });

    it('stores scores that recompute exactly from their recorded inputs', async () => {
      const model = await loadScoringModel(db.pool, 'v1');
      const { rows } = await db.pool.query<{
        total_score: string;
        confidence: string;
        inputs: { evidence: ScoringEvidence; freshnessHours: number };
        as_of: Date;
        evidence_refs: string[];
        rationale: string;
      }>(
        'SELECT total_score, confidence, inputs, as_of, evidence_refs, rationale FROM product_scores',
      );
      for (const row of rows) {
        const again = computeScore(
          row.inputs.evidence,
          model,
          row.as_of,
          row.inputs.freshnessHours,
        );
        expect(again.totalScore).toBe(Number(row.total_score));
        expect(again.confidence).toBe(Number(row.confidence));
        expect(row.evidence_refs).toEqual([row.inputs.evidence.observationId]);
        expect(row.rationale).toContain(row.inputs.evidence.observationId);
      }
    });

    it('lowers confidence for stale evidence and missing facts', async () => {
      const confidenceOf = async (sku: string) =>
        Number(
          (
            await db.pool.query<{ confidence: string }>(
              'SELECT confidence FROM product_scores WHERE product_id = $1',
              [ids[sku]],
            )
          ).rows[0]?.confidence,
        );
      expect(await confidenceOf('kitchen-0')).toBe(70);
      expect(await confidenceOf('stale')).toBe(35);
      expect(await confidenceOf('low-confidence')).toBe(15); // only price is known
    });

    it('rejects unknown products', async () => {
      await expect(
        scoreProducts(ctx, { productIds: ['00000000-0000-4000-8000-000000000000'] }),
      ).rejects.toMatchObject({
        code: 'INVALID_REFERENCE',
      });
    });
  });

  describe('planCampaign', () => {
    let campaignId: string;

    beforeAll(async () => {
      campaignId = (
        await createCampaign(ctx, { market: 'ID', name: 'Plan test', targetVideosPerDay: 1 })
      ).id;
      // A person already selected one product; the planner must not touch it.
      await upsertCampaignProduct(ctx, campaignId, {
        productId: ids['kitchen-4'] as string,
        status: 'selected',
        rationale: 'owner pick',
      });
    });

    it('proposes the best eligible products with a niche cap and leaves human decisions alone', async () => {
      const result = await planCampaign(ctx, campaignId, { maxPerNiche: 3, maxProducts: 10 });
      const proposedSkus = result.proposed.map((p) =>
        Object.keys(ids).find((sku) => ids[sku] === p.productId),
      );
      expect(proposedSkus).toEqual(['kitchen-0', 'kitchen-1', 'kitchen-2', 'gadget-0', 'gadget-1']);
      expect(result.skippedByNicheCap).toBe(1); // kitchen-3
      expect(result.proposed.map((p) => p.totalScore)).toEqual(
        [...result.proposed.map((p) => p.totalScore)].sort((a, b) => b - a),
      );

      const { rows } = await db.pool.query<{
        product_id: string;
        status: string;
        rationale: string;
        selected_by: string | null;
      }>(
        'SELECT product_id, status, rationale, selected_by FROM campaign_products WHERE campaign_id = $1',
        [campaignId],
      );
      const kept = rows.find((r) => r.product_id === ids['kitchen-4']);
      expect(kept).toMatchObject({ status: 'selected', rationale: 'owner pick' });
      const first = rows.find((r) => r.product_id === ids['kitchen-0']);
      expect(first?.status).toBe('proposed');
      expect(first?.rationale).toMatch(/Rank 1 of \d+ eligible candidates/);
      expect(first?.rationale).toMatch(/eligibility for this product is unknown/);
      for (const excluded of [
        'stale',
        'ineligible',
        'low-confidence',
        'restricted-niche',
        'unavailable',
      ]) {
        expect(
          rows.some((r) => r.product_id === ids[excluded]),
          excluded,
        ).toBe(false);
      }
    });

    it('re-plans without duplicating proposals', async () => {
      await planCampaign(ctx, campaignId, { maxPerNiche: 3 });
      const { rows } = await db.pool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM campaign_products WHERE campaign_id = $1 AND status = 'proposed'`,
        [campaignId],
      );
      expect(rows[0]?.n).toBe(5);
    });

    it('refuses to plan a closed campaign', async () => {
      const closed = await createCampaign(ctx, {
        market: 'ID',
        name: 'Closed',
        targetVideosPerDay: 1,
      });
      await db.pool.query(`UPDATE campaigns SET status = 'cancelled' WHERE id = $1`, [closed.id]);
      await expect(planCampaign(ctx, closed.id)).rejects.toMatchObject({ code: 'CAMPAIGN_CLOSED' });
    });
  });
});
