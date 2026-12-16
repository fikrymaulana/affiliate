import { z } from 'zod';
import type { MarketCode } from '@autopilot/contracts';
import { withTransaction, type Queryable } from '@autopilot/database';
import { recordAudit } from './audit.js';
import { raiseException } from './operations.js';
import { notFound, type DomainContext } from './shared.js';

export type CheckResult = 'pass' | 'fail' | 'review';

export interface Finding {
  rule: string;
  result: CheckResult;
  message: string;
  policyVersion?: string;
}

const Pattern = z.object({
  pattern: z.string(),
  result: z.enum(['fail', 'review']),
  reason: z.string(),
});
const POLICY_SCHEMAS = {
  claims: z.object({ patterns: z.array(Pattern), firstPerson: z.array(z.string()) }),
  disclosure: z.discriminatedUnion('status', [
    z.object({
      status: z.literal('researched'),
      requiredAny: z.array(z.string()).min(1),
      fields: z.array(z.enum(['caption', 'onScreenText'])),
    }),
    z.object({ status: z.literal('unresearched'), note: z.string() }),
  ]),
  overlay: z.object({ result: z.enum(['fail', 'review']), patterns: z.array(z.string()) }),
  products: z.object({
    ineligibleResult: z.enum(['fail', 'review']),
    restrictedNicheResult: z.enum(['fail', 'review']),
    elevatedNicheResult: z.enum(['fail', 'review', 'pass']),
  }),
  media: z.object({ allowedRights: z.array(z.string()), syntheticRequiresAiLabel: z.boolean() }),
} as const;
export type PolicyKey = keyof typeof POLICY_SCHEMAS;
const POLICY_KEYS = Object.keys(POLICY_SCHEMAS) as PolicyKey[];

export interface Policies {
  claims?: z.infer<(typeof POLICY_SCHEMAS)['claims']>;
  disclosure?: z.infer<(typeof POLICY_SCHEMAS)['disclosure']>;
  overlay?: z.infer<(typeof POLICY_SCHEMAS)['overlay']>;
  products?: z.infer<(typeof POLICY_SCHEMAS)['products']>;
  media?: z.infer<(typeof POLICY_SCHEMAS)['media']>;
  /** policy key → `key@version` label recorded with each finding. */
  versions: Partial<Record<PolicyKey, string>>;
}

export interface ComplianceInput {
  market: MarketCode;
  marketLocale: string;
  content: {
    language: string;
    hook: string;
    script: string;
    caption: string;
    voiceoverText: string;
    cta: string;
    disclosureText: string;
    onScreenText: string[];
    hashtags: string[];
    claimEvidence: { claim: string; evidenceRefs: string[] }[];
    aiDisclosure: { required?: boolean } | null;
  };
  /** Observation ids recorded for the product: the only valid claim evidence. */
  productEvidenceIds: string[];
  product: { eligibility: string; nichePolicyRisk: string | null; nicheName: string | null };
  /** Present when checking a rendered video. */
  video?: { sha256: string; assets: { rights: string; synthetic: boolean }[] };
}

const regex = (pattern: string) => new RegExp(pattern, 'iu');

/**
 * Evaluates a content package (and, when given, its rendered video) against the market's
 * policies. Any `fail` fails the package; otherwise any `review` holds it for a person. A policy
 * that is missing is itself a `review`: an unknown rule never passes silently.
 */
export function evaluateCompliance(
  input: ComplianceInput,
  policies: Policies,
): { result: CheckResult; findings: Finding[] } {
  const findings: Finding[] = [];
  const add = (rule: string, result: CheckResult, message: string, key?: PolicyKey) =>
    findings.push({
      rule,
      result,
      message,
      ...(key && policies.versions[key] ? { policyVersion: policies.versions[key] } : {}),
    });
  const c = input.content;
  const texts: [string, string][] = [
    ['hook', c.hook],
    ['script', c.script],
    ['caption', c.caption],
    ['voiceover', c.voiceoverText],
    ['cta', c.cta],
    ...c.onScreenText.map((t, i): [string, string] => [`onScreenText[${i}]`, t]),
    ...c.hashtags.map((t, i): [string, string] => [`hashtags[${i}]`, t]),
  ];

  for (const key of POLICY_KEYS) {
    if (!policies[key] && !(key === 'media' && !input.video)) {
      add('policy_missing', 'review', `No active ${key} policy for market ${input.market}.`, key);
    }
  }

  if (c.language !== input.marketLocale) {
    add(
      'market_language',
      'fail',
      `Content is in ${c.language}; market ${input.market} requires ${input.marketLocale}.`,
    );
  }

  // Claims: every recorded claim must cite this product's evidence.
  if (c.claimEvidence.length === 0) {
    add(
      'unsupported_claim',
      'review',
      'No claim-to-evidence mapping is recorded for this package.',
    );
  }
  const valid = new Set(input.productEvidenceIds);
  for (const claim of c.claimEvidence) {
    const unknown = claim.evidenceRefs.filter((ref) => !valid.has(ref));
    if (claim.evidenceRefs.length === 0 || unknown.length > 0) {
      add(
        'unsupported_claim',
        'fail',
        `"${claim.claim}" cites evidence that is not recorded for this product.`,
        'claims',
      );
    }
  }
  if (policies.claims) {
    for (const p of policies.claims.patterns) {
      for (const [field, text] of texts) {
        const match = regex(p.pattern).exec(text);
        if (match)
          add('prohibited_claim', p.result, `${field}: "${match[0]}" (${p.reason}).`, 'claims');
      }
    }
    for (const pattern of policies.claims.firstPerson) {
      for (const [field, text] of texts) {
        const match = regex(pattern).exec(text);
        if (match)
          add(
            'first_person_claim',
            'fail',
            `${field}: "${match[0]}" claims personal use that is not verified.`,
            'claims',
          );
      }
    }
  }

  // Disclosure.
  if (!c.disclosureText.trim())
    add('missing_disclosure', 'fail', 'The package has no disclosure text.', 'disclosure');
  if (policies.disclosure?.status === 'unresearched') {
    add('policy_unresearched', 'review', policies.disclosure.note, 'disclosure');
  } else if (policies.disclosure?.status === 'researched') {
    const rule = policies.disclosure;
    const haystack = [
      ...(rule.fields.includes('caption') ? [c.caption] : []),
      ...(rule.fields.includes('onScreenText') ? c.onScreenText : []),
    ]
      .join('\n')
      .toLowerCase();
    if (!rule.requiredAny.some((token) => haystack.includes(token.toLowerCase()))) {
      add(
        'missing_disclosure',
        'fail',
        `The ${rule.fields.join(' or ')} must include one of: ${rule.requiredAny.join(', ')}.`,
        'disclosure',
      );
    }
  }

  // Promotional text burned into the video.
  if (policies.overlay) {
    for (const pattern of policies.overlay.patterns) {
      c.onScreenText.forEach((text, i) => {
        const match = regex(pattern).exec(text);
        if (match)
          add(
            'promotional_overlay',
            policies.overlay?.result ?? 'review',
            `onScreenText[${i}]: "${match[0]}".`,
            'overlay',
          );
      });
    }
  }

  // Product and niche.
  if (policies.products) {
    const rule = policies.products;
    if (input.product.eligibility === 'ineligible' || input.product.eligibility === 'restricted') {
      add(
        'restricted_product',
        rule.ineligibleResult,
        `The product is ${input.product.eligibility}.`,
        'products',
      );
    }
    if (input.product.nichePolicyRisk === 'restricted') {
      add(
        'restricted_product',
        rule.restrictedNicheResult,
        `Niche ${input.product.nicheName ?? ''} is policy-restricted.`,
        'products',
      );
    } else if (
      input.product.nichePolicyRisk === 'elevated' &&
      rule.elevatedNicheResult !== 'pass'
    ) {
      add(
        'restricted_product',
        rule.elevatedNicheResult,
        `Niche ${input.product.nicheName ?? ''} has elevated policy risk.`,
        'products',
      );
    }
  }

  // Media rights and AI labelling (rendered videos only).
  if (input.video && policies.media) {
    const rule = policies.media;
    const bad = input.video.assets.filter((a) => !rule.allowedRights.includes(a.rights));
    if (bad.length)
      add(
        'asset_rights',
        'fail',
        `${bad.length} asset(s) have unverified rights (${bad.map((a) => a.rights).join(', ')}).`,
        'media',
      );
    if (
      rule.syntheticRequiresAiLabel &&
      input.video.assets.some((a) => a.synthetic) &&
      c.aiDisclosure?.required !== true
    ) {
      add(
        'ai_label',
        'fail',
        'The video contains synthetic media but the package is not marked for an AI-generated label.',
        'media',
      );
    }
  }

  const result: CheckResult = findings.some((f) => f.result === 'fail')
    ? 'fail'
    : findings.some((f) => f.result === 'review')
      ? 'review'
      : 'pass';
  return { result, findings };
}

// ---- persistence -----------------------------------------------------------------------------

async function loadPolicies(
  db: Queryable,
  marketId: string,
): Promise<Policies & { ids: string[] }> {
  const { rows } = await db.query<{
    id: string;
    policy_key: string;
    version: string;
    rules: unknown;
  }>(
    `SELECT DISTINCT ON (policy_key) id, policy_key, version, rules
       FROM compliance_policies
      WHERE (market_id = $1 OR market_id IS NULL) AND is_active
        AND (effective_from IS NULL OR effective_from <= current_date)
      ORDER BY policy_key, market_id NULLS LAST, effective_from DESC NULLS LAST, created_at DESC`,
    [marketId],
  );
  const policies: Policies & { ids: string[] } = { versions: {}, ids: [] };
  for (const row of rows) {
    const key = row.policy_key as PolicyKey;
    const schema = POLICY_SCHEMAS[key] as z.ZodType | undefined;
    if (!schema) continue;
    const parsed = schema.safeParse(row.rules);
    if (!parsed.success) continue; // an unreadable policy counts as missing, i.e. review
    Object.assign(policies, { [key]: parsed.data });
    policies.versions[key] = `${key}@${row.version}`;
    policies.ids.push(row.id);
  }
  return policies;
}

export interface CheckTarget {
  contentId: string;
  videoId?: string | undefined;
}

/**
 * Runs the compliance check for a package (and optionally one rendered video), stores it with the
 * policy versions used, and updates the package. A package becomes `ready` only when a check that
 * includes its rendered video passes. Failures and reviews raise an exception for a person.
 */
export async function checkCompliance(
  ctx: DomainContext,
  target: CheckTarget,
): Promise<{ checkId: string; result: CheckResult; findings: Finding[] }> {
  return withTransaction(ctx.pool, async (tx) => {
    const { rows } = await tx.query<{
      id: string;
      market: MarketCode;
      market_id: string;
      locale: string;
      status: string;
      product_id: string;
      language: string;
      hook: string;
      script: string;
      caption: string | null;
      voiceover_text: string | null;
      cta: string | null;
      disclosure_text: string | null;
      on_screen_text: string[];
      storyboard: { voiceover?: string; onScreenText?: string }[];
      hashtags: string[];
      claim_evidence: { claim: string; evidenceRefs: string[] }[];
      ai_disclosure: { required?: boolean } | null;
      eligibility_status: string;
      policy_risk: string | null;
      niche_name: string | null;
    }>(
      `SELECT ci.*, m.code AS market, m.locale, p.eligibility_status, n.policy_risk, n.name AS niche_name
         FROM content_ideas ci
         JOIN markets m ON m.id = ci.market_id
         JOIN products p ON p.id = ci.product_id
         LEFT JOIN niches n ON n.id = p.niche_id
        WHERE ci.id = $1 FOR UPDATE OF ci`,
      [target.contentId],
    );
    const content = rows[0];
    if (!content) throw notFound('Content');

    let video: ComplianceInput['video'];
    if (target.videoId) {
      const { rows: videos } = await tx.query<{
        sha256: string | null;
        render_status: string;
        content_idea_id: string;
      }>('SELECT sha256, render_status, content_idea_id FROM videos WHERE id = $1', [
        target.videoId,
      ]);
      const v = videos[0];
      if (!v || v.content_idea_id !== content.id) throw notFound('Video for this content');
      const { rows: assets } = await tx.query<{
        rights_status: string;
        provenance: { isSynthetic?: boolean };
      }>('SELECT rights_status, provenance FROM content_assets WHERE content_idea_id = $1', [
        content.id,
      ]);
      video = {
        sha256: v.sha256 ?? '',
        assets: assets.map((a) => ({
          rights: a.rights_status,
          synthetic: a.provenance.isSynthetic === true,
        })),
      };
      if (v.render_status !== 'rendered' || !v.sha256) {
        video = { sha256: '', assets: [{ rights: 'unknown', synthetic: false }] };
      }
    }

    const { rows: evidence } = await tx.query<{ id: string }>(
      'SELECT id FROM product_observations WHERE product_id = $1',
      [content.product_id],
    );
    const policies = await loadPolicies(tx, content.market_id);
    const outcome = evaluateCompliance(
      {
        market: content.market,
        marketLocale: content.locale,
        content: {
          language: content.language,
          hook: content.hook,
          script: content.script,
          caption: content.caption ?? '',
          // What is spoken and shown includes each storyboard scene, which is what the video renders.
          voiceoverText: [
            content.voiceover_text ?? '',
            ...content.storyboard.map((s) => s.voiceover ?? ''),
          ].join('\n'),
          cta: content.cta ?? '',
          disclosureText: content.disclosure_text ?? '',
          onScreenText: [
            ...content.on_screen_text,
            ...content.storyboard.flatMap((s) => (s.onScreenText ? [s.onScreenText] : [])),
          ],
          hashtags: content.hashtags,
          claimEvidence: content.claim_evidence,
          aiDisclosure: content.ai_disclosure,
        },
        productEvidenceIds: evidence.map((e) => e.id),
        product: {
          eligibility: content.eligibility_status,
          nichePolicyRisk: content.policy_risk,
          nicheName: content.niche_name,
        },
        ...(video ? { video } : {}),
      },
      policies,
    );

    const policyVersion = Object.values(policies.versions).sort().join(',') || 'none';
    const { rows: inserted } = await tx.query<{ id: string }>(
      `INSERT INTO compliance_checks (content_idea_id, video_id, video_sha256, policy_version, result, findings)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
      [
        content.id,
        target.videoId ?? null,
        video?.sha256 || null,
        policyVersion,
        outcome.result,
        JSON.stringify(outcome.findings),
      ],
    );
    const checkId = (inserted[0] as { id: string }).id;
    for (const policyId of policies.ids) {
      await tx.query(
        'INSERT INTO compliance_check_policies (compliance_check_id, compliance_policy_id) VALUES ($1, $2)',
        [checkId, policyId],
      );
    }

    const ready =
      outcome.result === 'pass' && video !== undefined && content.status === 'in_production';
    await tx.query(
      `UPDATE content_ideas SET compliance_status = $2, status = CASE WHEN $3 THEN 'ready' ELSE status END WHERE id = $1`,
      [content.id, outcome.result, ready],
    );
    await recordAudit(tx, ctx, {
      action: 'content.compliance_checked',
      resourceType: 'content',
      resourceId: content.id,
      marketId: content.market_id,
      details: { checkId, result: outcome.result, videoId: target.videoId ?? null, policyVersion },
    });
    if (outcome.result !== 'pass') {
      await raiseException(tx, {
        marketId: content.market_id,
        severity: outcome.result === 'fail' ? 'warning' : 'info',
        category: 'compliance_blocked',
        title: `Content ${outcome.result === 'fail' ? 'failed' : 'needs review in'} compliance (${outcome.findings.filter((f) => f.result !== 'pass').length} finding(s))`,
        details: { checkId, findings: outcome.findings },
        resourceType: 'content',
        resourceId: content.id,
        ...(ctx.traceId && /^[0-9a-f-]{36}$/i.test(ctx.traceId) ? { traceId: ctx.traceId } : {}),
      });
    }
    return { checkId, ...outcome };
  });
}
