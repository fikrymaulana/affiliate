import type { CapabilityStatus, MarketCode } from '@autopilot/contracts';
import { CAPABILITY, type CapabilityName } from './types.js';

/**
 * Capabilities of real integrations that have no adapter yet. Every status and evidence URL comes
 * from docs/INTEGRATION-GAPS.md §6 and docs/verification-record.md; change them only when that
 * record changes. Nothing here claims access the owner has not verified.
 */
export interface DeclaredCapability {
  provider: string;
  name: CapabilityName | 'operator.muse_connector';
  status: CapabilityStatus;
  markets: (MarketCode | null)[];
  evidenceUrl: string;
  notes: string;
}

const BOTH: MarketCode[] = ['ID', 'US'];
const AFFILIATE_DOCS = 'https://partner.tiktokshop.com/docv2/page/affiliate-integration';
const DIRECT_POST_DOCS =
  'https://developers.tiktok.com/docs/en/content-posting-api-reference-direct-post';

export const DECLARED_CAPABILITIES: DeclaredCapability[] = [
  ...[
    CAPABILITY.productSearch,
    CAPABILITY.commissionTerms,
    CAPABILITY.createLink,
    CAPABILITY.orders,
  ].map((name): DeclaredCapability => ({
    provider: 'tiktok_shop',
    name,
    status: 'unknown',
    markets: BOTH,
    evidenceUrl: AFFILIATE_DOCS,
    notes:
      'Affiliate APIs exist; access depends on app category, scopes and creator authorization. Not verified for the owner (INTEGRATION-GAPS §3).',
  })),
  {
    provider: 'tiktok',
    name: CAPABILITY.draftUpload,
    status: 'requires_approval',
    markets: BOTH,
    evidenceUrl: 'https://developers.tiktok.com/docs/en/content-posting-api-reference-upload-video',
    notes: 'Content Posting API upload (video.upload) needs app approval and user authorization.',
  },
  {
    provider: 'tiktok',
    name: CAPABILITY.directPost,
    status: 'requires_approval',
    markets: BOTH,
    evidenceUrl: DIRECT_POST_DOCS,
    notes:
      'Direct Post (video.publish) needs approval; unaudited clients may only post privately, at most 5 users per 24 h.',
  },
  {
    provider: 'tiktok',
    name: CAPABILITY.productAssociation,
    status: 'not_supported',
    markets: BOTH,
    evidenceUrl: DIRECT_POST_DOCS,
    notes:
      'No evidence that the posting API attaches shop products or affiliate links; anchors are added in-app.',
  },
  {
    provider: 'tiktok',
    name: CAPABILITY.videoMetrics,
    status: 'unknown',
    markets: BOTH,
    evidenceUrl: 'https://developers.tiktok.com/docs/en/content-posting-api-overview',
    notes: 'Video metrics source not verified for the owner app.',
  },
  {
    provider: 'meta_muse',
    name: 'operator.muse_connector',
    status: 'unknown',
    markets: [null],
    evidenceUrl: 'https://www.meta.com/help/superintelligence/1687253048996149/',
    notes:
      'Custom connectors reported by secondary sources only; never called by this system (INTEGRATION-GAPS §4).',
  },
];
