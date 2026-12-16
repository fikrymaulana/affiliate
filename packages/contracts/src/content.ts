import { z } from 'zod';
import {
  CampaignProductStatus,
  CampaignStatus,
  ComplianceResult,
  ContentAngle,
  ContentStatus,
  LinkStatus,
  MarketCode,
  RenderStatus,
} from './enums.js';
import { DateOnly, DateTime, JsonObject, page, Uuid, Version } from './primitives.js';

const VideosPerDay = z.number().min(0).max(10);

export const CampaignInput = z.object({
  market: MarketCode,
  name: z.string().min(1).max(200),
  objective: z.string().optional(),
  startDate: DateOnly.optional(),
  endDate: DateOnly.optional(),
  targetVideosPerDay: VideosPerDay.default(1),
  scoringModelVersion: z.string().optional(),
});

export const CampaignUpdate = z.object({
  version: Version,
  name: z.string().min(1).max(200).optional(),
  objective: z.string().optional(),
  startDate: DateOnly.optional(),
  endDate: DateOnly.optional(),
  targetVideosPerDay: VideosPerDay.optional(),
  status: CampaignStatus.optional(),
});

export const Campaign = z.object({
  id: Uuid,
  market: MarketCode,
  name: z.string(),
  objective: z.string().nullable(),
  startDate: DateOnly.nullable(),
  endDate: DateOnly.nullable(),
  status: CampaignStatus,
  targetVideosPerDay: z.number(),
  scoringModelVersion: z.string().nullable(),
  version: z.number().int(),
  createdAt: DateTime,
});
export type Campaign = z.infer<typeof Campaign>;
export const CampaignPage = page(Campaign);

export const CampaignPlanInput = z.object({
  maxProducts: z.number().int().min(1).max(50).default(10),
  minConfidence: z.number().min(0).max(100).default(40),
  maxPerNiche: z.number().int().min(1).max(50).default(3),
});

export const CampaignProductInput = z.object({
  productId: Uuid,
  productScoreId: Uuid.optional(),
  status: CampaignProductStatus,
  rationale: z.string().min(1),
});

export const CampaignProduct = z.object({
  id: Uuid,
  campaignId: Uuid,
  productId: Uuid,
  productScoreId: Uuid.nullable(),
  status: CampaignProductStatus,
  rationale: z.string(),
  selectedBy: z.string().nullable(),
  version: z.number().int(),
});
export const CampaignProductPage = page(CampaignProduct);

export const StoryboardScene = z.object({
  order: z.number().int().min(1),
  durationSeconds: z.number().positive(),
  visual: z.string(),
  voiceover: z.string().optional(),
  onScreenText: z.string().optional(),
  assetIds: z.array(Uuid).optional(),
});

export const ClaimEvidence = z.object({
  claim: z.string(),
  evidenceRefs: z.array(z.string()).min(1),
});

export const AiDisclosure = z.object({
  required: z.boolean(),
  reason: z.string(),
  label: z.string().optional(),
});

const editableContent = {
  hook: z.string().min(1),
  openingVisual: z.string(),
  script: z.string().min(1),
  targetDurationSeconds: z.number().int().min(1),
  storyboard: z.array(StoryboardScene),
  voiceoverText: z.string(),
  onScreenText: z.array(z.string()),
  caption: z.string(),
  hashtags: z.array(z.string()),
  cta: z.string(),
  disclosureText: z.string(),
  claimEvidence: z.array(ClaimEvidence),
  aiDisclosure: AiDisclosure,
  affiliateLinkId: Uuid,
};

export const ContentInput = z.object({
  productId: Uuid,
  campaignId: Uuid.optional(),
  market: MarketCode,
  angle: ContentAngle,
  language: z.string().min(2).max(20),
  hook: editableContent.hook,
  script: editableContent.script,
  openingVisual: editableContent.openingVisual.optional(),
  targetDurationSeconds: editableContent.targetDurationSeconds.optional(),
  storyboard: editableContent.storyboard.optional(),
  voiceoverText: editableContent.voiceoverText.optional(),
  onScreenText: editableContent.onScreenText.optional(),
  caption: editableContent.caption.optional(),
  hashtags: editableContent.hashtags.optional(),
  cta: editableContent.cta.optional(),
  disclosureText: editableContent.disclosureText.optional(),
  claimEvidence: editableContent.claimEvidence.optional(),
  aiDisclosure: editableContent.aiDisclosure.optional(),
  affiliateLinkId: editableContent.affiliateLinkId.optional(),
});
export type ContentInput = z.infer<typeof ContentInput>;

export const ContentUpdate = z
  .object(editableContent)
  .partial()
  .extend({ version: Version, status: z.enum(['approved', 'rejected', 'archived']).optional() });
export type ContentUpdate = z.infer<typeof ContentUpdate>;

/** Fields whose change invalidates a previous compliance result. */
export const COMPLIANCE_RELEVANT_FIELDS = [
  'hook',
  'openingVisual',
  'script',
  'storyboard',
  'voiceoverText',
  'onScreenText',
  'caption',
  'hashtags',
  'cta',
  'disclosureText',
  'claimEvidence',
  'aiDisclosure',
  'affiliateLinkId',
] as const;

// ContentPackage is allOf(ContentInput, …) in openapi.yaml: optional input fields are omitted
// when absent rather than sent as null.
export const ContentPackage = z.object({
  id: Uuid,
  productId: Uuid,
  campaignId: Uuid.optional(),
  affiliateLinkId: Uuid.optional(),
  market: MarketCode,
  angle: ContentAngle,
  language: z.string(),
  hook: z.string(),
  openingVisual: z.string().optional(),
  script: z.string(),
  targetDurationSeconds: z.number().int().optional(),
  storyboard: z.array(StoryboardScene).optional(),
  voiceoverText: z.string().optional(),
  onScreenText: z.array(z.string()).optional(),
  caption: z.string().optional(),
  hashtags: z.array(z.string()).optional(),
  cta: z.string().optional(),
  disclosureText: z.string().optional(),
  claimEvidence: z.array(ClaimEvidence).optional(),
  aiDisclosure: AiDisclosure.optional(),
  status: ContentStatus,
  complianceStatus: ComplianceResult,
  generationProvider: z.string().nullable(),
  modelVersion: z.string().nullable(),
  promptVersion: z.string().nullable(),
  approvedBy: z.string().nullable(),
  approvedAt: DateTime.nullable(),
  version: z.number().int(),
  createdAt: DateTime,
});
export type ContentPackage = z.infer<typeof ContentPackage>;
export const ContentPage = page(ContentPackage);

export const ComplianceFinding = z.object({
  rule: z.string(),
  result: z.enum(['pass', 'fail', 'review']),
  message: z.string(),
  policyVersion: z.string().optional(),
});

export const ComplianceCheck = z.object({
  id: Uuid,
  contentId: Uuid,
  videoId: Uuid.nullable(),
  videoSha256: z.string().nullable(),
  result: z.enum(['pass', 'fail', 'review']),
  findings: z.array(ComplianceFinding),
  policyVersion: z.string(),
  checkedAt: DateTime,
});
export const ComplianceCheckPage = page(ComplianceCheck);

export const Video = z.object({
  id: Uuid,
  contentId: Uuid,
  market: MarketCode,
  renderStatus: RenderStatus,
  storageKey: z.string().nullable(),
  mimeType: z.string().nullable(),
  durationSeconds: z.number().int().nullable(),
  width: z.number().int().nullable(),
  height: z.number().int().nullable(),
  sizeBytes: z.number().int().nullable(),
  sha256: z.string().nullable(),
  validationReport: JsonObject,
  provenance: JsonObject,
  createdAt: DateTime,
});
export type Video = z.infer<typeof Video>;
export const VideoPage = page(Video);

export const AffiliateLinkInput = z.object({
  productId: Uuid,
  accountId: Uuid,
  provider: z.string().min(1).max(80),
  url: z.url(),
  externalLinkId: z.string().max(255).optional(),
  trackingCode: z.string().max(255).optional(),
  expiresAt: DateTime.optional(),
});

export const AffiliateLink = z.object({
  id: Uuid,
  productId: Uuid,
  accountId: Uuid,
  market: MarketCode,
  provider: z.string(),
  url: z.string(),
  externalLinkId: z.string().nullable(),
  trackingCode: z.string().nullable(),
  status: LinkStatus,
  expiresAt: DateTime.nullable(),
  createdAt: DateTime,
});
export const AffiliateLinkPage = page(AffiliateLink);
