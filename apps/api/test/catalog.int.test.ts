import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHarness, type Harness } from './harness.js';

type Obj = Record<string, unknown>;
type Page = { items: Obj[]; nextCursor: string | null };

const observation = (overrides: Obj = {}) => ({
  market: 'ID',
  provider: 'manual',
  externalProductId: 'sku-blender',
  title: 'Portable Blender',
  currency: 'IDR',
  price: '189000.00',
  commissionRate: 0.12,
  sourceUrl: 'https://shop.example.test/p/blender',
  evidenceType: 'manual_entry',
  ...overrides,
});

describe('catalog API (PostgreSQL)', () => {
  let h: Harness;
  let productId: string;

  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(async () => {
    await h.close();
  });

  describe('product observations', () => {
    it('creates the product head from the first observation', async () => {
      const res = await h.call('reviewer', 'POST', '/v1/products', {
        body: observation({ observedAt: '2026-12-10T08:00:00Z' }),
      });
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({
        market: 'ID',
        currency: 'IDR',
        currentPrice: '189000.00',
        commissionRate: 0.12,
        lifecycleStatus: 'discovered',
        eligibilityStatus: 'unknown',
        latestScore: null,
      });
      expect(res.body.latestObservation).toMatchObject({
        price: '189000.00',
        evidenceType: 'manual_entry',
      });
      productId = res.body.id as string;
    });

    it('updates the head from a newer observation and keeps history', async () => {
      const res = await h.call('reviewer', 'POST', '/v1/products', {
        body: observation({ price: '175000.00', observedAt: '2026-12-12T08:00:00Z' }),
      });
      expect(res.body).toMatchObject({ id: productId, currentPrice: '175000.00' });
    });

    it('appends an older observation without overwriting newer facts', async () => {
      const res = await h.call('reviewer', 'POST', '/v1/products', {
        body: observation({ price: '199000.00', observedAt: '2026-12-01T08:00:00Z' }),
      });
      expect(res.body).toMatchObject({ id: productId, currentPrice: '175000.00' });
      expect((res.body.latestObservation as Obj).price).toBe('175000.00');

      const history = await h.call<Page>('owner', 'GET', `/v1/products/${productId}/observations`);
      expect(history.body.items.map((o) => o.price)).toEqual([
        '175000.00',
        '189000.00',
        '199000.00',
      ]);
    });

    it('rejects a currency that does not match the market', async () => {
      const res = await h.call('reviewer', 'POST', '/v1/products', {
        body: observation({ externalProductId: 'sku-usd', currency: 'USD' }),
      });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('CURRENCY_MISMATCH');
    });

    it('keeps the same external ID separate per market', async () => {
      const us = await h.call('reviewer', 'POST', '/v1/products', {
        body: observation({ market: 'US', currency: 'USD', price: '24.99' }),
      });
      expect(us.status).toBe(201);
      expect(us.body.id).not.toBe(productId);
      expect(us.body.currency).toBe('USD');
    });

    it('reports freshness from the latest evidence', async () => {
      const stale = await h.call('owner', 'GET', `/v1/products/${productId}`);
      // Latest evidence is 2026-12-12; whether it is fresh depends on the 72h window and today.
      expect(typeof stale.body.isFresh).toBe('boolean');
      const now = await h.call('reviewer', 'POST', '/v1/products', {
        body: observation({ externalProductId: 'sku-fresh', title: 'Fresh item' }),
      });
      expect(now.body.isFresh).toBe(true);
      const fresh = await h.call<Page>('owner', 'GET', '/v1/products?market=ID&fresh=true');
      expect(fresh.body.items.map((p) => p.id)).toContain(now.body.id);
    });

    it('filters and paginates products', async () => {
      for (let i = 0; i < 4; i += 1) {
        await h.call('reviewer', 'POST', '/v1/products', {
          body: observation({ externalProductId: `sku-page-${i}`, title: `Item ${i}` }),
        });
      }
      const seen: unknown[] = [];
      let cursor: string | null = null;
      do {
        const page: { body: Page } = await h.call<Page>(
          'owner',
          'GET',
          `/v1/products?market=ID&limit=2${cursor ? `&cursor=${cursor}` : ''}`,
        );
        seen.push(...page.body.items.map((p) => p.id));
        cursor = page.body.nextCursor;
      } while (cursor);
      const { rows } = await h.db.pool.query(
        "SELECT count(*)::int AS n FROM products p JOIN markets m ON m.id = p.market_id WHERE m.code = 'ID'",
      );
      expect(seen).toHaveLength((rows[0] as { n: number }).n);
      expect(new Set(seen).size).toBe(seen.length);
    });

    it('rejects an invalid fresh flag', async () => {
      expect((await h.call('owner', 'GET', '/v1/products?fresh=yes')).status).toBe(400);
    });
  });

  describe('scores', () => {
    const insertScore = async (
      pid: string,
      total: number,
      confidence: number,
      scoredAt: string,
    ) => {
      await h.db.pool.query(
        `INSERT INTO product_scores (product_id, market_id, model_version, demand_score, commission_score,
                                     total_score, confidence, rationale, evidence_refs, scored_at)
         SELECT $1, market_id, 'v1', NULL, 60, $2, $3, 'test', '[]', $4 FROM products WHERE id = $1`,
        [pid, total, confidence, scoredAt],
      );
    };

    it('ranks the latest score per product, highest first', async () => {
      const { rows } = await h.db.pool.query<{ id: string }>(
        "SELECT p.id FROM products p JOIN markets m ON m.id = p.market_id WHERE m.code = 'ID' ORDER BY p.created_at LIMIT 3",
      );
      const [a, b, c] = rows.map((r) => r.id) as [string, string, string];
      await insertScore(a, 90, 40, '2026-12-01T00:00:00Z');
      await insertScore(a, 55, 70, '2026-12-05T00:00:00Z'); // newer score supersedes 90
      await insertScore(b, 80, 80, '2026-12-05T00:00:00Z');
      await insertScore(c, 65, 20, '2026-12-05T00:00:00Z');

      const ranked = await h.call<Page>('operator_agent', 'GET', '/v1/scores?market=ID');
      expect(ranked.body.items.map((s) => [s.productId, s.totalScore])).toEqual([
        [b, 80],
        [c, 65],
        [a, 55],
      ]);
      expect(ranked.body.items[0]?.components).toMatchObject({ demand: null, commission: 60 });

      const confident = await h.call<Page>('owner', 'GET', '/v1/scores?market=ID&minConfidence=50');
      expect(confident.body.items.map((s) => s.productId)).toEqual([b, a]);

      const paged = await h.call<Page>('owner', 'GET', '/v1/scores?market=ID&limit=2');
      const rest = await h.call<Page>(
        'owner',
        'GET',
        `/v1/scores?market=ID&limit=2&cursor=${paged.body.nextCursor}`,
      );
      expect([...paged.body.items, ...rest.body.items].map((s) => s.productId)).toEqual([b, c, a]);

      const product = await h.call('owner', 'GET', `/v1/products/${a}`);
      expect(product.body.latestScore).toMatchObject({
        totalScore: 55,
        confidence: 70,
        modelVersion: 'v1',
      });
      const history = await h.call<Page>('owner', 'GET', `/v1/products/${a}/scores`);
      expect(history.body.items.map((s) => s.totalScore)).toEqual([55, 90]);
    });

    it('requires a market for ranking', async () => {
      expect((await h.call('owner', 'GET', '/v1/scores')).status).toBe(400);
    });

    it('lists scoring model v1 with PRD weights', async () => {
      const res = await h.call<Page>('owner', 'GET', '/v1/scoring-models');
      expect(res.body.items[0]).toMatchObject({
        version: 'v1',
        isActive: true,
        weights: {
          demand: 25,
          commission: 20,
          demonstration: 20,
          price: 15,
          competition: 10,
          seller: 10,
        },
      });
    });
  });
});
