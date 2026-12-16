import type { CapabilityStatus, MarketCode } from '@autopilot/contracts';
import { ProviderError } from './errors.js';

/** Market → currency. Adapters must only return amounts in their market's currency. */
export const MARKET_CURRENCY: Record<MarketCode, string> = { ID: 'IDR', US: 'USD' };

/**
 * Capability names used across adapters and the registry. Kept in one place so the capability
 * matrix, publishing gates and adapters agree on spelling.
 */
export const CAPABILITY = {
  productSearch: 'affiliate.product_search',
  commissionTerms: 'affiliate.commission_terms',
  createLink: 'affiliate.create_link',
  orders: 'affiliate.orders',
  draftUpload: 'publish.draft_upload',
  directPost: 'publish.direct',
  productAssociation: 'publish.product_association',
  videoMetrics: 'analytics.video_metrics',
  commissionStatements: 'analytics.commission_statements',
  manualProducts: 'manual_import.products',
  manualAnalytics: 'manual_import.analytics',
  imageGeneration: 'media.image',
  voiceGeneration: 'media.voice',
  videoGeneration: 'media.video',
  contentGeneration: 'content.generate',
  creativeWriting: 'content.creative',
} as const;

export type CapabilityName = (typeof CAPABILITY)[keyof typeof CAPABILITY];

export interface Capability {
  name: CapabilityName;
  status: CapabilityStatus;
  /** Null for capabilities that do not depend on a market (e.g. media generation). */
  market: MarketCode | null;
  accountId?: string;
  evidenceUrl?: string;
  checkedAt: string;
  notes?: string;
}

export interface ProviderPage<T> {
  items: T[];
  nextCursor: string | null;
}

/** Identity shared by every adapter. */
export interface ProviderInfo {
  /** Stored in `provider` columns. `mock` is reserved for mock adapters. */
  readonly id: string;
  /**
   * `pull`: discovery jobs fetch from the provider. `push`: data arrives through owner imports
   * and is already in the database, so discovery must not re-ingest it.
   */
  readonly ingestion: 'pull' | 'push';
}

export const isMockProvider = (provider: { id: string }): boolean => provider.id === 'mock';

/**
 * Throws the matching ProviderError unless the named capability is `available`. Adapters call
 * this at the top of every optional operation so they fail explicitly instead of guessing.
 */
export function requireCapability(
  provider: string,
  capabilities: Capability[],
  name: CapabilityName,
): void {
  const capability = capabilities.find((c) => c.name === name);
  switch (capability?.status) {
    case 'available':
      return;
    case 'requires_authorization':
      throw new ProviderError(provider, 'unauthorized', `${name} requires account authorization.`);
    case 'requires_approval':
      throw new ProviderError(
        provider,
        'scope_not_approved',
        `${name} requires app or scope approval.`,
      );
    case 'not_supported':
      throw new ProviderError(provider, 'not_supported', `${name} is not supported.`);
    default:
      throw new ProviderError(
        provider,
        'not_supported',
        `${name} has not been verified for this provider.`,
      );
  }
}
