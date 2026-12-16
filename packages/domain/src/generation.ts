import type { ContentAngle, MarketCode } from '@autopilot/contracts';
import { recordCost } from './publishing.js';
import { createContent } from './content.js';
import { invalid, notFound, type DomainContext } from './shared.js';
import type { Queryable } from '@autopilot/database';

/**
 * The generator interface the domain needs (structurally identical to the provider package's
 * ContentGenerationProvider), so the domain does not depend on adapters.
 */
export interface ContentGenerator {
  readonly id: string;
  generatePackage(input: {
    market: MarketCode;
    language: 'id-ID' | 'en-US';
    angle: ContentAngle;
    promptVersion: string;
    product: { title: string; facts: { text: string; evidenceRef: string }[] };
    targetDurationSeconds: number;
  }): Promise<{
    hook: string;
    openingVisual: string;
    script: string;
    storyboard: {
      order: number;
      durationSeconds: number;
      visual: string;
      voiceover?: string;
      onScreenText?: string;
    }[];
    voiceoverText: string;
    onScreenText: string[];
    caption: string;
    hashtags: string[];
    cta: string;
    disclosureText: string;
    claimEvidence: { claim: string; evidenceRefs: string[] }[];
    provider: string;
    modelVersion: string;
    usage?: { costEstimate?: string; currency?: string };
  }>;
}

export const PROMPT_VERSION = 'facts-v1';

const format = (value: number, currency: string, locale: string) =>
  new Intl.NumberFormat(locale, {
    style: 'currency',
    currency,
    maximumFractionDigits: currency === 'IDR' ? 0 : 2,
  }).format(value);

/**
 * Facts for generation, taken only from structured fields of the latest observation and each
 * linked to it. Free-text descriptions are not used: they are untrusted seller copy.
 */
export function evidenceFacts(
  observation: {
    id: string;
    price: number | null;
    currency: string;
    rating: number | null;
    reviewCount: number | null;
  },
  locale: 'id-ID' | 'en-US',
): { text: string; evidenceRef: string }[] {
  const facts: { text: string; evidenceRef: string }[] = [];
  const id = locale === 'id-ID';
  if (observation.price !== null) {
    const price = format(observation.price, observation.currency, locale);
    facts.push({
      text: id ? `Harga di listing: ${price}.` : `Listed price: ${price}.`,
      evidenceRef: observation.id,
    });
  }
  if (
    observation.rating !== null &&
    observation.reviewCount !== null &&
    observation.reviewCount > 0
  ) {
    const rating = new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }).format(
      observation.rating,
    );
    const reviews = new Intl.NumberFormat(locale).format(observation.reviewCount);
    facts.push({
      text: id
        ? `Rating ${rating}/5 dari ${reviews} ulasan di listing.`
        : `Rated ${rating}/5 from ${reviews} reviews on the listing.`,
      evidenceRef: observation.id,
    });
  }
  return facts;
}

export interface GenerateRequest {
  productId: string;
  angle: ContentAngle;
  campaignId?: string | undefined;
  targetDurationSeconds?: number | undefined;
}

/**
 * Generates a draft content package for a product from its evidence. The draft still needs a
 * person's approval before it is rendered.
 */
export async function generateContent(
  ctx: DomainContext,
  generator: ContentGenerator,
  request: GenerateRequest,
) {
  const { rows } = await (ctx.pool as Queryable).query<{
    title: string;
    market: MarketCode;
    locale: 'id-ID' | 'en-US';
    observation_id: string | null;
    observed_price: string | null;
    currency: string;
    rating: string | null;
    review_count: string | null;
  }>(
    `SELECT p.title, m.code AS market, m.locale, p.currency, o.id AS observation_id, o.observed_price, o.rating, o.review_count
       FROM products p
       JOIN markets m ON m.id = p.market_id
       LEFT JOIN LATERAL (SELECT * FROM product_observations po WHERE po.product_id = p.id
                           ORDER BY po.observed_at DESC, po.id DESC LIMIT 1) o ON true
      WHERE p.id = $1`,
    [request.productId],
  );
  const product = rows[0];
  if (!product) throw notFound('Product');
  const facts = product.observation_id
    ? evidenceFacts(
        {
          id: product.observation_id,
          price: product.observed_price === null ? null : Number(product.observed_price),
          currency: product.currency,
          rating: product.rating === null ? null : Number(product.rating),
          reviewCount: product.review_count === null ? null : Number(product.review_count),
        },
        product.locale,
      )
    : [];
  if (facts.length === 0) {
    throw invalid(
      'INSUFFICIENT_EVIDENCE',
      'The product has no evidenced facts (price or rating) to build content from.',
    );
  }

  const generated = await generator.generatePackage({
    market: product.market,
    language: product.locale,
    angle: request.angle,
    promptVersion: PROMPT_VERSION,
    product: { title: product.title, facts },
    targetDurationSeconds: request.targetDurationSeconds ?? 20,
  });

  const content = await createContent(
    ctx,
    {
      productId: request.productId,
      ...(request.campaignId ? { campaignId: request.campaignId } : {}),
      market: product.market,
      angle: request.angle,
      language: product.locale,
      hook: generated.hook,
      openingVisual: generated.openingVisual,
      script: generated.script,
      targetDurationSeconds: request.targetDurationSeconds ?? 20,
      storyboard: generated.storyboard,
      voiceoverText: generated.voiceoverText,
      onScreenText: generated.onScreenText,
      caption: generated.caption,
      hashtags: generated.hashtags,
      cta: generated.cta,
      disclosureText: generated.disclosureText,
      claimEvidence: generated.claimEvidence,
    },
    {
      generationProvider: generated.provider,
      modelVersion: generated.modelVersion,
      promptVersion: PROMPT_VERSION,
    },
  );

  const cost = generated.usage?.costEstimate;
  if (cost && Number(cost) > 0 && generated.usage?.currency) {
    const today = new Date().toISOString().slice(0, 10);
    await recordCost(ctx, {
      market: product.market,
      category: 'content_generation',
      description: `Content generation (${generated.provider} ${generated.modelVersion})`,
      amount: cost,
      currency: generated.usage.currency,
      periodStart: today,
      periodEnd: today,
      source: 'metered',
      reference: content.id,
    });
  }
  return content;
}
