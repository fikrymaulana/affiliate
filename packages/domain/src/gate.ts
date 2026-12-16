import type { PublishMode } from '@autopilot/contracts';

export type GateName =
  | 'publish_mode'
  | 'control_switch'
  | 'account_authorization'
  | 'capability'
  | 'compliance'
  | 'creator_consent'
  | 'app_audit'
  | 'rate_limit'
  | 'idempotency'
  | 'mock_provider_in_production';

export interface GateReason {
  gate: GateName;
  detail: string;
}

type CapabilityStatus =
  'available' | 'requires_authorization' | 'requires_approval' | 'not_supported' | 'unknown';

export interface GateInput {
  production: boolean;
  /** PUBLISH_MODE from the environment. */
  environmentMode: PublishMode;
  /** True only when every applicable control switch (global, market, account) allows publishing. */
  publishingSwitchOn: boolean;
  publication: {
    status: string;
    providerPublishId: string | null;
    submittedAt: string | null;
    creatorConsent: unknown;
  };
  account: { publishingMode: PublishMode; authorizationStatus: string; hasCredentials: boolean };
  /** The publishing adapter that would be used, if any. */
  provider: { id: string; isMock: boolean } | null;
  /** Capability statuses for that provider and account. */
  capabilities: { draftUpload: CapabilityStatus | null; directPost: CapabilityStatus | null };
  video: { rendered: boolean; sha256: string | null };
  /** Latest compliance check of this content for exactly this video hash. */
  compliance: { result: 'pass' | 'fail' | 'review' | null };
  content: { aiLabelRequired: boolean; hasDisclosure: boolean };
  rateLimit: { submittedLast24h: number; dailyCap: number };
}

export interface GateResult {
  allowed: boolean;
  /** The mode the publication would use: the most restrictive of every input. */
  effectiveMode: PublishMode;
  reasons: GateReason[];
  /** Notes that do not block (e.g. a simulation with the mock provider). */
  notes: string[];
}

const RANK: Record<PublishMode, number> = { disabled: 0, draft: 1, direct: 2 };
const lowest = (...modes: PublishMode[]): PublishMode =>
  modes.reduce((a, b) => (RANK[b] < RANK[a] ? b : a));

/** Statuses from which a publication may still be (re)submitted. */
export const SUBMITTABLE = new Set(['queued', 'validating', 'ready', 'blocked']);

/**
 * The single publishing gate. Every condition is evaluated (not just the first failure) so the
 * owner sees everything that blocks a publication at once.
 */
export function evaluateGate(input: GateInput): GateResult {
  const reasons: GateReason[] = [];
  const notes: string[] = [];
  const deny = (gate: GateName, detail: string) => reasons.push({ gate, detail });

  // Idempotency: never submit a publication twice.
  if (
    !SUBMITTABLE.has(input.publication.status) ||
    input.publication.providerPublishId ||
    input.publication.submittedAt
  ) {
    deny(
      'idempotency',
      `The publication is ${input.publication.status} and was already submitted or closed.`,
    );
  }

  // Provider and credentials.
  if (!input.provider) {
    deny(
      'capability',
      'No publishing adapter is configured for this platform (see the capability matrix).',
    );
  } else if (input.provider.isMock) {
    if (input.production)
      deny(
        'mock_provider_in_production',
        'The mock publishing provider is never used in production.',
      );
    else notes.push('Simulation: the mock publishing provider is used; nothing is posted.');
  } else if (input.account.authorizationStatus !== 'authorized' || !input.account.hasCredentials) {
    deny(
      'account_authorization',
      `The account is ${input.account.authorizationStatus}; re-authorize it through the official flow.`,
    );
  }

  // Effective mode: the most restrictive of environment, switches, account and capabilities.
  const capabilityMode: PublishMode =
    input.capabilities.directPost === 'available'
      ? 'direct'
      : input.capabilities.draftUpload === 'available'
        ? 'draft'
        : 'disabled';
  const effectiveMode = lowest(
    input.environmentMode,
    input.publishingSwitchOn ? 'direct' : 'disabled',
    input.account.publishingMode,
    capabilityMode,
  );
  if (input.environmentMode === 'disabled')
    deny('publish_mode', 'PUBLISH_MODE is disabled for this deployment.');
  if (!input.publishingSwitchOn)
    deny('control_switch', 'Publishing is switched off for this account, its market, or globally.');
  if (input.account.publishingMode === 'disabled')
    deny('publish_mode', 'The account publishing mode is disabled.');
  if (capabilityMode === 'disabled' && input.provider) {
    deny(
      'capability',
      `Neither draft upload (${input.capabilities.draftUpload ?? 'unknown'}) nor direct posting (${input.capabilities.directPost ?? 'unknown'}) is available.`,
    );
  }

  // Direct posting has its own requirements.
  if (effectiveMode === 'direct') {
    if (!input.publication.creatorConsent) {
      deny(
        'creator_consent',
        "Direct posting needs the creator's confirmation of privacy and interaction settings; none is recorded.",
      );
    }
    if (input.content.aiLabelRequired) {
      deny(
        'app_audit',
        'The content needs an AI-generated label, which no verified interface can set; publish it as a draft.',
      );
    }
  }

  // Content: rendered, and compliant for exactly this file.
  if (!input.video.rendered || !input.video.sha256)
    deny('compliance', 'The video is not rendered.');
  if (input.compliance.result !== 'pass') {
    deny(
      'compliance',
      input.compliance.result
        ? `The latest compliance check for this video is ${input.compliance.result}.`
        : 'No compliance check exists for this exact video.',
    );
  }
  if (!input.content.hasDisclosure) deny('compliance', 'The content has no affiliate disclosure.');

  // Volume.
  if (input.rateLimit.submittedLast24h >= input.rateLimit.dailyCap) {
    deny(
      'rate_limit',
      `The account already submitted ${input.rateLimit.submittedLast24h} publication(s) in 24 h (cap ${input.rateLimit.dailyCap}).`,
    );
  }

  if (effectiveMode === 'disabled' && reasons.length === 0) {
    deny('publish_mode', 'The effective publishing mode is disabled.');
  }
  return { allowed: reasons.length === 0, effectiveMode, reasons, notes };
}
