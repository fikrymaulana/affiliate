import { describe, expect, it } from 'vitest';
import { evaluateGate, type GateInput } from '../src/index.js';

/** Everything in place for a direct post with a real (non-mock) provider. */
const open = (): GateInput => ({
  production: true,
  environmentMode: 'direct',
  publishingSwitchOn: true,
  publication: {
    status: 'queued',
    providerPublishId: null,
    submittedAt: null,
    creatorConsent: { privacyLevel: 'public' },
  },
  account: { publishingMode: 'direct', authorizationStatus: 'authorized', hasCredentials: true },
  provider: { id: 'tiktok', isMock: false },
  capabilities: { draftUpload: 'available', directPost: 'available' },
  video: { rendered: true, sha256: 'a'.repeat(64) },
  compliance: { result: 'pass' },
  content: { aiLabelRequired: false, hasDisclosure: true },
  rateLimit: { submittedLast24h: 0, dailyCap: 3 },
});

const gates = (input: GateInput) => evaluateGate(input).reasons.map((r) => r.gate);

describe('evaluateGate', () => {
  it('allows a direct post only when every gate passes', () => {
    expect(evaluateGate(open())).toEqual({
      allowed: true,
      effectiveMode: 'direct',
      reasons: [],
      notes: [],
    });
  });

  // Each gate removed on its own must block the publication.
  it.each<[string, (i: GateInput) => void, string]>([
    ['PUBLISH_MODE disabled', (i) => (i.environmentMode = 'disabled'), 'publish_mode'],
    ['publishing switch off', (i) => (i.publishingSwitchOn = false), 'control_switch'],
    ['account mode disabled', (i) => (i.account.publishingMode = 'disabled'), 'publish_mode'],
    [
      'account not authorized',
      (i) => (i.account.authorizationStatus = 'expired'),
      'account_authorization',
    ],
    ['no stored credentials', (i) => (i.account.hasCredentials = false), 'account_authorization'],
    ['no publishing adapter', (i) => (i.provider = null), 'capability'],
    [
      'no capability verified',
      (i) => (i.capabilities = { draftUpload: 'requires_approval', directPost: 'unknown' }),
      'capability',
    ],
    [
      'mock provider in production',
      (i) => (i.provider = { id: 'mock', isMock: true }),
      'mock_provider_in_production',
    ],
    [
      'no creator consent for direct',
      (i) => (i.publication.creatorConsent = null),
      'creator_consent',
    ],
    ['AI label required for direct', (i) => (i.content.aiLabelRequired = true), 'app_audit'],
    ['video not rendered', (i) => (i.video = { rendered: false, sha256: null }), 'compliance'],
    ['compliance review', (i) => (i.compliance.result = 'review'), 'compliance'],
    ['no compliance check for this file', (i) => (i.compliance.result = null), 'compliance'],
    ['no disclosure', (i) => (i.content.hasDisclosure = false), 'compliance'],
    ['daily cap reached', (i) => (i.rateLimit.submittedLast24h = 3), 'rate_limit'],
    [
      'already submitted',
      (i) => (i.publication.submittedAt = '2026-12-16T00:00:00Z'),
      'idempotency',
    ],
    [
      'provider publish id present',
      (i) => (i.publication.providerPublishId = 'p-1'),
      'idempotency',
    ],
    ['closed status', (i) => (i.publication.status = 'published'), 'idempotency'],
  ])('blocks when %s', (_label, change, gate) => {
    const input = open();
    change(input);
    const result = evaluateGate(input);
    expect(result.allowed).toBe(false);
    expect(result.reasons.map((r) => r.gate)).toContain(gate);
  });

  it('uses the most restrictive mode: direct intent with only draft verified publishes a draft', () => {
    const input = open();
    input.capabilities.directPost = 'requires_approval';
    const result = evaluateGate(input);
    expect(result).toMatchObject({ allowed: true, effectiveMode: 'draft' });
  });

  it('does not apply direct-only gates to drafts', () => {
    const input = open();
    input.account.publishingMode = 'draft';
    input.publication.creatorConsent = null;
    input.content.aiLabelRequired = true;
    expect(evaluateGate(input)).toMatchObject({ allowed: true, effectiveMode: 'draft' });
  });

  it('allows a mock simulation outside production and says so', () => {
    const input = open();
    input.production = false;
    input.provider = { id: 'mock', isMock: true };
    input.account.authorizationStatus = 'not_connected';
    input.account.hasCredentials = false;
    const result = evaluateGate(input);
    expect(result.allowed).toBe(true);
    expect(result.notes).toEqual([
      'Simulation: the mock publishing provider is used; nothing is posted.',
    ]);
  });

  it('reports every failing gate at once', () => {
    const input = open();
    input.environmentMode = 'disabled';
    input.compliance.result = 'fail';
    input.rateLimit.submittedLast24h = 9;
    expect(gates(input)).toEqual(
      expect.arrayContaining(['publish_mode', 'compliance', 'rate_limit']),
    );
  });
});
