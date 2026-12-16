import { describe, expect, it } from 'vitest';
import { computeScore, type ScoringEvidence, type ScoringModel } from '../src/index.js';

const model: ScoringModel = {
  version: 'v1',
  weights: {
    demand: 25,
    commission: 20,
    demonstration: 20,
    price: 15,
    competition: 10,
    seller: 10,
  },
  normalization: {
    demand: { method: 'log10_review_count', pointsPerDecade: 25 },
    commission: { method: 'commission_per_sale_vs_target', target: { ID: 20000, US: 2 } },
    price: {
      method: 'linear_low_is_better',
      low: { ID: 50000, US: 10 },
      high: { ID: 1000000, US: 100 },
    },
    seller: {
      method: 'rating_3_to_5_times_availability',
      availabilityFactor: {
        available: 1,
        limited: 0.5,
        unavailable: 0,
        discontinued: 0,
        unknown: 1,
      },
    },
    confidence: { method: 'known_weight_share', staleFactor: 0.5 },
  },
};

const asOf = new Date('2026-12-16T00:00:00Z');
const evidence = (overrides: Partial<ScoringEvidence> = {}): ScoringEvidence => ({
  market: 'US',
  currency: 'USD',
  observationId: 'obs-1',
  observedAt: '2026-12-15T00:00:00Z',
  price: 20,
  commissionRate: 0.1,
  commissionFixed: null,
  reviewCount: 999,
  rating: 4.5,
  availability: 'available',
  ...overrides,
});

describe('computeScore', () => {
  it('computes each component from the evidence', () => {
    const { components } = computeScore(evidence(), model, asOf, 72);
    expect(components.demand.score).toBe(75); // 25 × log10(1000)
    expect(components.commission.score).toBe(100); // 0.1 × 20 = 2.00 = target
    expect(components.price.score).toBeCloseTo(88.89, 2); // (100 − 20) / 90
    expect(components.seller.score).toBe(75); // (4.5 − 3) / 2
    expect(components.demonstration.score).toBeNull();
    expect(components.competition.score).toBeNull();
  });

  it('weights known components; unknown ones count as zero and reduce confidence', () => {
    const result = computeScore(evidence(), model, asOf, 72);
    // 25×0.75 + 20×1 + 15×0.8889 + 10×0.75
    expect(result.totalScore).toBeCloseTo(18.75 + 20 + 13.33 + 7.5, 1);
    expect(result.confidence).toBe(70);
    expect(result.stale).toBe(false);
  });

  it('never raises a score when a fact becomes unknown', () => {
    const full = computeScore(evidence(), model, asOf, 72);
    for (const field of ['price', 'commissionRate', 'reviewCount', 'rating'] as const) {
      const partial = computeScore(evidence({ [field]: null }), model, asOf, 72);
      expect(partial.totalScore, field).toBeLessThanOrEqual(full.totalScore);
      expect(partial.confidence, field).toBeLessThan(full.confidence);
    }
  });

  it('marks a component unknown with the reason, not zero', () => {
    const { components } = computeScore(
      evidence({ commissionRate: null, reviewCount: null }),
      model,
      asOf,
      72,
    );
    expect(components.commission).toEqual({
      score: null,
      explanation: 'unknown (no commission terms in the evidence)',
    });
    expect(components.demand.explanation).toMatch(/no review count/);
  });

  it('needs a price to use a commission rate, but a fixed commission stands alone', () => {
    expect(
      computeScore(evidence({ price: null }), model, asOf, 72).components.commission.score,
    ).toBeNull();
    const fixed = computeScore(
      evidence({ price: null, commissionRate: null, commissionFixed: 1 }),
      model,
      asOf,
      72,
    );
    expect(fixed.components.commission.score).toBe(50);
  });

  it('normalizes per market currency', () => {
    const id = computeScore(
      evidence({ market: 'ID', currency: 'IDR', price: 200_000, commissionRate: 0.05 }),
      model,
      asOf,
      72,
    );
    expect(id.components.commission.score).toBe(50); // IDR 10,000 vs 20,000 target
    expect(id.components.price.score).toBeCloseTo(84.21, 2);
  });

  it('scores an unavailable product 0 for seller reliability even without a rating', () => {
    expect(
      computeScore(evidence({ rating: null, availability: 'discontinued' }), model, asOf, 72)
        .components.seller.score,
    ).toBe(0);
    expect(
      computeScore(evidence({ availability: 'limited' }), model, asOf, 72).components.seller.score,
    ).toBe(37.5);
  });

  it('clamps to 0–100', () => {
    const result = computeScore(
      evidence({ price: 1, commissionRate: 1, reviewCount: 10 ** 9, rating: 5 }),
      model,
      asOf,
      72,
    );
    for (const component of Object.values(result.components)) {
      if (component.score !== null) expect(component.score).toBeLessThanOrEqual(100);
    }
    expect(computeScore(evidence({ price: 10_000 }), model, asOf, 72).components.price.score).toBe(
      0,
    );
  });

  it('halves confidence for evidence older than the freshness window', () => {
    const stale = computeScore(evidence({ observedAt: '2026-12-10T00:00:00Z' }), model, asOf, 72);
    expect(stale.stale).toBe(true);
    expect(stale.confidence).toBe(35);
    expect(stale.rationale).toMatch(/halved because the evidence is older than 72 h/);
  });

  it('is deterministic and explains every component with its evidence', () => {
    const a = computeScore(evidence(), model, asOf, 72);
    expect(computeScore(evidence(), model, asOf, 72)).toEqual(a);
    expect(a.rationale).toContain('evidence obs-1');
    for (const name of [
      'demand',
      'commission',
      'demonstration',
      'price',
      'competition',
      'seller',
    ]) {
      expect(a.rationale).toContain(`${name} (weight`);
    }
    expect(a.rationale).toContain('not a sales prediction');
  });
});
