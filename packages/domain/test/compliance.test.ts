import { describe, expect, it } from 'vitest';
import { evaluateCompliance, type ComplianceInput, type Policies } from '../src/index.js';

const policies: Policies = {
  claims: {
    patterns: [
      { pattern: '\\bcures?\\b', result: 'fail', reason: 'health claim' },
      { pattern: '\\bbest\\b', result: 'review', reason: 'superlative' },
    ],
    firstPerson: ['\\bI\\s+(tried|use)\\b'],
  },
  disclosure: {
    status: 'researched',
    requiredAny: ['#ad', 'affiliate link'],
    fields: ['caption', 'onScreenText'],
  },
  overlay: { result: 'review', patterns: ['\\blink\\s+in\\s+bio\\b'] },
  products: {
    ineligibleResult: 'fail',
    restrictedNicheResult: 'fail',
    elevatedNicheResult: 'review',
  },
  media: { allowedRights: ['owned', 'licensed', 'generated'], syntheticRequiresAiLabel: true },
  versions: {
    claims: 'claims@v1',
    disclosure: 'disclosure@v1',
    overlay: 'overlay@v1',
    products: 'products@v1',
    media: 'media@v1',
  },
};

const input = (
  overrides: Partial<ComplianceInput['content']> = {},
  extra: Partial<ComplianceInput> = {},
): ComplianceInput => ({
  market: 'US',
  marketLocale: 'en-US',
  content: {
    language: 'en-US',
    hook: 'The blender: the facts',
    script: 'Listed price: $24.99.',
    caption: 'Blender. This post contains affiliate links.',
    voiceoverText: 'Listed price: $24.99.',
    cta: 'Details are in the product link.',
    disclosureText: 'This post contains affiliate links.',
    onScreenText: ['The blender: the facts', 'Listed price: $24.99.'],
    hashtags: ['#affiliate'],
    claimEvidence: [{ claim: 'Listed price: $24.99.', evidenceRefs: ['obs-1'] }],
    aiDisclosure: null,
    ...overrides,
  },
  productEvidenceIds: ['obs-1'],
  product: { eligibility: 'unknown', nichePolicyRisk: 'normal', nicheName: 'Home and Kitchen' },
  ...extra,
});

const rules = (result: ReturnType<typeof evaluateCompliance>) =>
  result.findings.map((f) => `${f.result}:${f.rule}`);

describe('evaluateCompliance', () => {
  it('passes evidenced, disclosed content', () => {
    expect(evaluateCompliance(input(), policies)).toEqual({ result: 'pass', findings: [] });
  });

  it("fails a claim citing evidence that is not this product's", () => {
    const result = evaluateCompliance(
      input({ claimEvidence: [{ claim: 'x', evidenceRefs: ['someone-else'] }] }),
      policies,
    );
    expect(result.result).toBe('fail');
    expect(rules(result)).toContain('fail:unsupported_claim');
  });

  it('holds a package without any claim-to-evidence mapping for review', () => {
    expect(rules(evaluateCompliance(input({ claimEvidence: [] }), policies))).toEqual([
      'review:unsupported_claim',
    ]);
  });

  it('finds prohibited and first-person claims in any text field, with the field and policy version', () => {
    const result = evaluateCompliance(
      input({ script: 'It cures colds.', voiceoverText: 'I tried it.' }),
      policies,
    );
    expect(result.result).toBe('fail');
    expect(result.findings).toEqual(
      expect.arrayContaining([
        {
          rule: 'prohibited_claim',
          result: 'fail',
          message: 'script: "cures" (health claim).',
          policyVersion: 'claims@v1',
        },
        expect.objectContaining({ rule: 'first_person_claim', result: 'fail' }),
      ]),
    );
  });

  it('reviews a superlative and promotional on-screen text', () => {
    const result = evaluateCompliance(
      input({ hook: 'The best blender', onScreenText: ['Link in bio', 'affiliate link'] }),
      policies,
    );
    expect(result.result).toBe('review');
    expect(rules(result)).toEqual(
      expect.arrayContaining(['review:prohibited_claim', 'review:promotional_overlay']),
    );
  });

  it('fails a package without the required disclosure', () => {
    const result = evaluateCompliance(
      input({ caption: 'Blender.', onScreenText: ['Blender'] }),
      policies,
    );
    expect(rules(result)).toContain('fail:missing_disclosure');
  });

  it('reviews everything in a market whose disclosure rules are unresearched', () => {
    const result = evaluateCompliance(input(), {
      ...policies,
      disclosure: { status: 'unresearched', note: 'not researched' },
    });
    expect(result).toMatchObject({
      result: 'review',
      findings: [{ rule: 'policy_unresearched', message: 'not researched' }],
    });
  });

  it('treats a missing policy as review, never as pass', () => {
    const { claims: _ignored, ...withoutClaims } = policies;
    expect(rules(evaluateCompliance(input(), withoutClaims))).toEqual(['review:policy_missing']);
  });

  it('fails content in the wrong language for the market', () => {
    expect(rules(evaluateCompliance(input({ language: 'id-ID' }), policies))).toContain(
      'fail:market_language',
    );
  });

  it('applies product eligibility and niche risk', () => {
    expect(
      evaluateCompliance(
        input(
          {},
          { product: { eligibility: 'ineligible', nichePolicyRisk: 'normal', nicheName: null } },
        ),
        policies,
      ).result,
    ).toBe('fail');
    expect(
      evaluateCompliance(
        input(
          {},
          { product: { eligibility: 'unknown', nichePolicyRisk: 'restricted', nicheName: 'X' } },
        ),
        policies,
      ).result,
    ).toBe('fail');
    expect(
      evaluateCompliance(
        input(
          {},
          { product: { eligibility: 'unknown', nichePolicyRisk: 'elevated', nicheName: 'X' } },
        ),
        policies,
      ).result,
    ).toBe('review');
  });

  it('requires verified rights and an AI label for synthetic media in a rendered video', () => {
    const video = { sha256: 'a'.repeat(64), assets: [{ rights: 'generated', synthetic: true }] };
    expect(rules(evaluateCompliance(input({}, { video }), policies))).toEqual(['fail:ai_label']);
    expect(
      evaluateCompliance(input({ aiDisclosure: { required: true } }, { video }), policies).result,
    ).toBe('pass');
    const unknownRights = {
      sha256: 'a'.repeat(64),
      assets: [{ rights: 'unknown', synthetic: false }],
    };
    expect(rules(evaluateCompliance(input({}, { video: unknownRights }), policies))).toEqual([
      'fail:asset_rights',
    ]);
  });
});
