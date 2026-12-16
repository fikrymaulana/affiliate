import { z } from 'zod';
import type { MarketCode } from '@autopilot/contracts';
import { withTransaction } from '@autopilot/database';
import { recordAudit } from './audit.js';
import { CAMPAIGN_TRANSITIONS } from './content.js';
import { conflict, notFound, type DomainContext } from './shared.js';

export const PlanOptions = z.object({
  maxProducts: z.number().int().min(1).max(50).default(10),
  minConfidence: z.number().min(0).max(100).default(40),
  maxPerNiche: z.number().int().min(1).max(50).default(3),
});
export type PlanOptions = z.infer<typeof PlanOptions>;

interface Candidate {
  product_id: string;
  title: string;
  niche_id: string | null;
  niche_name: string | null;
  eligibility_status: string;
  score_id: string;
  total_score: string;
  confidence: string;
}

export interface PlanResult {
  campaignId: string;
  market: MarketCode;
  modelVersion: string;
  considered: number;
  proposed: {
    productId: string;
    productScoreId: string;
    rank: number;
    totalScore: number;
    confidence: number;
  }[];
  skippedByNicheCap: number;
}

/**
 * Proposes products for a campaign. Candidates are the latest score per product in the campaign
 * market under the campaign's model, restricted to fresh, buyable, non-excluded products in
 * allowed niches with enough confidence. They are ranked by total score with at most
 * `maxPerNiche` per niche. The planner only proposes: selection stays with a person, and products
 * already selected, excluded or retired in this campaign are left alone.
 */
export async function planCampaign(
  ctx: DomainContext,
  campaignId: string,
  input: Partial<PlanOptions> = {},
): Promise<PlanResult> {
  const options = PlanOptions.parse(input);
  return withTransaction(ctx.pool, async (tx) => {
    const { rows: campaigns } = await tx.query<{
      market_id: string;
      market: MarketCode;
      status: keyof typeof CAMPAIGN_TRANSITIONS;
      scoring_model_version: string | null;
    }>(
      `SELECT c.market_id, m.code AS market, c.status, c.scoring_model_version
         FROM campaigns c JOIN markets m ON m.id = c.market_id WHERE c.id = $1 FOR UPDATE OF c`,
      [campaignId],
    );
    const campaign = campaigns[0];
    if (!campaign) throw notFound('Campaign');
    if (CAMPAIGN_TRANSITIONS[campaign.status].length === 0) {
      throw conflict('CAMPAIGN_CLOSED', `A ${campaign.status} campaign cannot be planned.`);
    }
    const modelVersion =
      campaign.scoring_model_version ??
      (await tx.query<{ version: string }>('SELECT version FROM scoring_models WHERE is_active'))
        .rows[0]?.version;
    if (!modelVersion) throw conflict('NO_ACTIVE_MODEL', 'No scoring model is active.');

    const { rows: candidates } = await tx.query<Candidate>(
      `SELECT * FROM (
         SELECT DISTINCT ON (p.id) p.id AS product_id, p.title, p.niche_id, n.name AS niche_name,
                p.eligibility_status, s.id AS score_id, s.total_score, s.confidence
           FROM products p
           JOIN markets m ON m.id = p.market_id
           JOIN product_scores s ON s.product_id = p.id AND s.model_version = $2
           LEFT JOIN niches n ON n.id = p.niche_id
          WHERE p.market_id = $1
            AND p.last_seen_at >= now() - make_interval(hours => m.freshness_hours)
            AND p.eligibility_status NOT IN ('ineligible', 'restricted')
            AND p.lifecycle_status NOT IN ('rejected', 'archived', 'paused')
            AND p.availability NOT IN ('unavailable', 'discontinued')
            AND (n.id IS NULL OR (n.status = 'active' AND n.policy_risk <> 'restricted'))
            AND NOT EXISTS (SELECT 1 FROM campaign_products cp
                             WHERE cp.campaign_id = $3 AND cp.product_id = p.id
                               AND cp.status IN ('selected', 'excluded', 'retired'))
          ORDER BY p.id, s.scored_at DESC, s.id DESC
       ) latest
       WHERE latest.confidence >= $4
       ORDER BY latest.total_score DESC, latest.confidence DESC, latest.product_id`,
      [campaign.market_id, modelVersion, campaignId, options.minConfidence],
    );

    const perNiche = new Map<string, number>();
    const proposed: PlanResult['proposed'] = [];
    let skippedByNicheCap = 0;
    for (const candidate of candidates) {
      if (proposed.length >= options.maxProducts) break;
      const niche = candidate.niche_id ?? 'unassigned';
      if ((perNiche.get(niche) ?? 0) >= options.maxPerNiche) {
        skippedByNicheCap += 1;
        continue;
      }
      perNiche.set(niche, (perNiche.get(niche) ?? 0) + 1);
      const rank = proposed.length + 1;
      const notes = [
        `Rank ${rank} of ${candidates.length} eligible candidates: total ${Number(candidate.total_score)}, confidence ${Number(candidate.confidence)} (model ${modelVersion}, score ${candidate.score_id}).`,
        `Niche: ${candidate.niche_name ?? 'unassigned'}.`,
        candidate.eligibility_status === 'unknown'
          ? 'Creator eligibility for this product is unknown: verify before selecting.'
          : '',
        'Proposed by the planner; a person decides whether to select it.',
      ].filter(Boolean);
      await tx.query(
        `INSERT INTO campaign_products (campaign_id, product_id, market_id, product_score_id, status, rationale)
         VALUES ($1, $2, $3, $4, 'proposed', $5)
         ON CONFLICT (campaign_id, product_id) DO UPDATE
            SET product_score_id = EXCLUDED.product_score_id, rationale = EXCLUDED.rationale
          WHERE campaign_products.status = 'proposed'`,
        [campaignId, candidate.product_id, campaign.market_id, candidate.score_id, notes.join(' ')],
      );
      proposed.push({
        productId: candidate.product_id,
        productScoreId: candidate.score_id,
        rank,
        totalScore: Number(candidate.total_score),
        confidence: Number(candidate.confidence),
      });
    }

    await recordAudit(tx, ctx, {
      action: 'campaign.planned',
      resourceType: 'campaign',
      resourceId: campaignId,
      marketId: campaign.market_id,
      details: {
        options,
        considered: candidates.length,
        proposed: proposed.length,
        skippedByNicheCap,
      },
    });
    return {
      campaignId,
      market: campaign.market,
      modelVersion,
      considered: candidates.length,
      proposed,
      skippedByNicheCap,
    };
  });
}
