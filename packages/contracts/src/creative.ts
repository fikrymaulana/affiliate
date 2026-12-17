import { z } from 'zod';
import { MarketCode } from './enums.js';
import { DateTime, page, Uuid } from './primitives.js';

// AI Creative Studio: product → concepts → storyboard → prompts for external video tools.
// Every generated or edited piece is stored as a numbered revision; nothing is overwritten.

export const CreativeStyle = z.enum([
  'faceless_showcase',
  'ugc',
  'demonstration',
  'problem_solution',
  'educational',
  'storytelling',
  'comparison',
  'unboxing',
]);
export type CreativeStyle = z.infer<typeof CreativeStyle>;
export const CreativeTone = z.enum([
  'casual',
  'persuasive',
  'educational',
  'entertaining',
  'professional',
]);
export const CreativePlatform = z.enum(['tiktok']);
export const CreativeLanguage = z.enum(['id-ID', 'en-US']);
export const CreativeAspectRatio = z.enum(['9:16']);
export const CreativeDuration = z.union([
  z.literal(15),
  z.literal(30),
  z.literal(45),
  z.literal(60),
]);
/** External tools the prompts are written for. Adding one means adding a prompt adapter. */
export const VideoPromptTarget = z.enum(['google_flow', 'gemini_veo', 'generic']);
export type VideoPromptTarget = z.infer<typeof VideoPromptTarget>;
export const CreativeProjectStatus = z.enum([
  'draft',
  'concepts_ready',
  'concept_selected',
  'storyboard_ready',
  'prompts_ready',
  'handed_off',
  'archived',
]);
export type CreativeProjectStatus = z.infer<typeof CreativeProjectStatus>;
export const CreativeRevisionKind = z.enum(['concepts', 'storyboard', 'prompts']);
export type CreativeRevisionKind = z.infer<typeof CreativeRevisionKind>;
export const CreativeRevisionSource = z.enum(['ai', 'user', 'system']);
export const CreativeAssetKind = z.enum([
  'product_image',
  'reference_image',
  'brand_asset',
  'logo',
  'generated_clip',
  'other',
]);
export const CreativeGenerateStep = z.enum(['concepts', 'storyboard', 'scene']);
/** product: a video for one catalog product. growth: a follower-growth video with no product. */
export const CreativeProjectKind = z.enum(['product', 'growth']);
/** The evidence reference growth videos cite: general knowledge the creator checks before filming. */
export const GENERAL_KNOWLEDGE = 'general-knowledge';

const text = (max: number) => z.string().trim().max(max);
const SceneKey = z.string().regex(/^s[0-9]{1,3}$/);

/** A fact the owner typed in. Shown to the writer, but never counted as recorded evidence. */
export const CreativeUserFact = z.object({ text: text(300).min(1) });

export const CreativeSettings = z.object({
  language: CreativeLanguage,
  platform: CreativePlatform,
  durationSeconds: CreativeDuration,
  aspectRatio: CreativeAspectRatio,
  /** null: the writer recommends a style for the product. */
  style: CreativeStyle.nullable(),
  tone: CreativeTone,
  targetAudience: text(300),
  objective: text(300),
  ctaPreference: text(200),
  instructions: text(2000),
  userFacts: z.array(CreativeUserFact).max(10),
});
export type CreativeSettings = z.infer<typeof CreativeSettings>;
export const CreativeSettingsUpdate = CreativeSettings.partial();

export const CreativeClaim = z.object({
  claim: text(500).min(1),
  evidenceRefs: z.array(z.string().min(1).max(80)).min(1),
});

export const CreativeConcept = z.object({
  id: z.string().regex(/^c[0-9]{1,2}$/),
  title: text(120).min(1),
  description: text(600),
  style: CreativeStyle,
  targetAudience: text(300),
  motivation: text(400),
  angle: text(300),
  hook: text(300).min(1),
  coreMessage: text(400),
  usp: CreativeClaim,
  structure: z.array(text(200)).min(1).max(10),
  cta: text(200),
  durationSeconds: CreativeDuration,
  visualStyle: text(400),
  rationale: text(600),
});
export type CreativeConcept = z.infer<typeof CreativeConcept>;
export const CreativeConceptSet = z.object({ concepts: z.array(CreativeConcept).min(1).max(5) });

export const CreativeScene = z.object({
  key: SceneKey,
  number: z.number().int().min(1),
  startSeconds: z.number().min(0),
  endSeconds: z.number().positive(),
  durationSeconds: z.number().positive().max(15),
  purpose: text(200),
  visual: text(1000).min(1),
  subject: text(400),
  action: text(400),
  camera: text(300),
  environment: text(400),
  lighting: text(200),
  composition: text(200),
  onScreenText: text(200),
  voiceover: text(600),
  audio: text(300),
  transition: text(200),
  assetsNeeded: text(400),
  assetIds: z.array(Uuid).max(10),
});
export type CreativeScene = z.infer<typeof CreativeScene>;

/** What must look the same in every scene, so separately generated clips cut together. */
export const CreativeContinuity = z.object({
  subject: text(400),
  product: text(400),
  wardrobe: text(300),
  palette: text(200),
  environment: text(400),
});

export const CreativeStoryboard = z.object({
  conceptId: z.string(),
  title: text(120).min(1),
  script: text(4000).min(1),
  caption: text(1000),
  hashtags: z.array(text(60)).max(10),
  cta: text(200),
  continuity: CreativeContinuity,
  scenes: z.array(CreativeScene).min(1).max(20),
  claims: z.array(CreativeClaim).max(20),
});
export type CreativeStoryboard = z.infer<typeof CreativeStoryboard>;

export const ScenePrompt = z.object({
  sceneKey: SceneKey,
  label: text(120),
  prompt: text(6000).min(1),
  references: z.array(text(300)).max(10),
});

export const CreativePromptSet = z.object({
  target: VideoPromptTarget,
  /** Storyboard revision the prompts were written from. */
  basedOnStoryboard: z.number().int().min(1),
  master: text(6000).min(1),
  scenes: z.array(ScenePrompt).min(1).max(20),
  assembly: text(8000),
});
export type CreativePromptSet = z.infer<typeof CreativePromptSet>;

export const CreativeRevision = z.object({
  id: Uuid,
  kind: CreativeRevisionKind,
  target: VideoPromptTarget.nullable(),
  revision: z.number().int().min(1),
  source: CreativeRevisionSource,
  generator: z.string().nullable(),
  modelVersion: z.string().nullable(),
  note: z.string().nullable(),
  createdBy: z.string(),
  createdAt: DateTime,
  data: z.record(z.string(), z.unknown()),
});
export type CreativeRevision = z.infer<typeof CreativeRevision>;
export const CreativeRevisionPage = page(CreativeRevision);

export const CreativeRevisionInput = z.object({
  kind: CreativeRevisionKind,
  target: VideoPromptTarget.optional(),
  /** Revision this edit started from; refused if a newer one exists (no silent overwrite). */
  baseRevision: z.number().int().min(1),
  note: text(300).optional(),
  data: z.record(z.string(), z.unknown()),
});

export const CreativeAsset = z.object({
  id: Uuid,
  projectId: Uuid,
  sceneKey: z.string().nullable(),
  kind: CreativeAssetKind,
  fileName: z.string(),
  mimeType: z.string(),
  sizeBytes: z.number().int(),
  sha256: z.string(),
  notes: z.string().nullable(),
  createdBy: z.string(),
  createdAt: DateTime,
});
export type CreativeAsset = z.infer<typeof CreativeAsset>;

export const CreativeAssetUpdate = z.object({
  sceneKey: SceneKey.nullable().optional(),
  kind: CreativeAssetKind.optional(),
  notes: text(500).nullable().optional(),
});

export const CreativeFact = z.object({
  text: z.string(),
  evidenceRef: z.string(),
  /** recorded: from a product observation. user: typed in by the owner, not evidence. */
  source: z.enum(['recorded', 'user']),
});

export const CreativeProduct = z.object({
  id: Uuid,
  title: z.string(),
  currency: z.string(),
  productUrl: z.string().nullable(),
  facts: z.array(CreativeFact),
  /** Information that is missing and limits what the content may say. */
  missing: z.array(z.string()),
});

export const CreativeProject = z.object({
  id: Uuid,
  market: MarketCode,
  title: z.string(),
  status: CreativeProjectStatus,
  campaignId: Uuid.nullable(),
  contentId: Uuid.nullable(),
  selectedConceptId: z.string().nullable(),
  pendingRunId: Uuid.nullable(),
  settings: CreativeSettings,
  kind: CreativeProjectKind,
  /** Product projects only. */
  product: CreativeProduct.nullable(),
  /** Growth projects only: what the videos are about. */
  growth: z
    .object({ topic: z.string(), niche: z.object({ id: Uuid, name: z.string() }).nullable() })
    .nullable(),
  latest: z.object({
    concepts: CreativeRevision.nullable(),
    storyboard: CreativeRevision.nullable(),
    prompts: z.array(CreativeRevision),
  }),
  assets: z.array(CreativeAsset),
  createdBy: z.string(),
  createdAt: DateTime,
  updatedAt: DateTime,
});
export type CreativeProject = z.infer<typeof CreativeProject>;

export const CreativeProjectSummary = z.object({
  id: Uuid,
  market: MarketCode,
  title: z.string(),
  status: CreativeProjectStatus,
  kind: CreativeProjectKind,
  productId: Uuid.nullable(),
  productTitle: z.string().nullable(),
  topic: z.string().nullable(),
  campaignId: Uuid.nullable(),
  updatedAt: DateTime,
});
export const CreativeProjectPage = page(CreativeProjectSummary);

/**
 * A product project gives `productId`. A growth project gives `kind: growth` with a market, and
 * optionally a niche and a topic; without a topic the writer proposes ideas in the niche.
 */
export const CreativeProjectInput = z.object({
  kind: CreativeProjectKind.optional(),
  productId: Uuid.optional(),
  market: MarketCode.optional(),
  nicheId: Uuid.optional(),
  topic: text(300).optional(),
  campaignId: Uuid.optional(),
  title: text(120).min(1).optional(),
  settings: CreativeSettingsUpdate.optional(),
});

export const CreativeProjectUpdate = z.object({
  title: text(120).min(1).optional(),
  /** Growth projects only. */
  topic: text(300).optional(),
  settings: CreativeSettingsUpdate.optional(),
  archived: z.boolean().optional(),
});

export const CreativeGenerateInput = z.object({
  step: CreativeGenerateStep,
  /** For step=scene: which scene to rewrite. */
  sceneKey: SceneKey.optional(),
  /** Optional direction for this generation only. */
  note: text(500).optional(),
});

export const CreativeConceptSelection = z.object({ conceptId: z.string().min(1) });
export const CreativePromptInput = z.object({ target: VideoPromptTarget });

// ---- writer output -------------------------------------------------------------------------
// What a creative writer (an LLM or the mock) returns. Deliberately loose: lengths, ids, scene
// keys and timings are normalized by the domain before anything is stored, so a slightly long
// answer is trimmed instead of failing a paid request.

const SceneDraftShape = {
  durationSeconds: z.number(),
  purpose: z.string(),
  visual: z.string(),
  subject: z.string(),
  action: z.string(),
  camera: z.string(),
  environment: z.string(),
  lighting: z.string(),
  composition: z.string(),
  onScreenText: z.string(),
  voiceover: z.string(),
  audio: z.string(),
  transition: z.string(),
  assetsNeeded: z.string(),
};
const ClaimDraft = z.object({ claim: z.string(), evidenceRefs: z.array(z.string()) });

export const CreativeSceneDraft = z.object(SceneDraftShape);
export type CreativeSceneDraft = z.infer<typeof CreativeSceneDraft>;

export const CreativeConceptDraft = z.object({
  title: z.string(),
  description: z.string(),
  style: CreativeStyle,
  targetAudience: z.string(),
  motivation: z.string(),
  angle: z.string(),
  hook: z.string(),
  coreMessage: z.string(),
  usp: ClaimDraft,
  structure: z.array(z.string()),
  cta: z.string(),
  durationSeconds: z.number(),
  visualStyle: z.string(),
  rationale: z.string(),
});
export type CreativeConceptDraft = z.infer<typeof CreativeConceptDraft>;
export const CreativeConceptDrafts = z.object({ concepts: z.array(CreativeConceptDraft) });

export const CreativeStoryboardDraft = z.object({
  title: z.string(),
  script: z.string(),
  caption: z.string(),
  hashtags: z.array(z.string()),
  cta: z.string(),
  continuity: z.object({
    subject: z.string(),
    product: z.string(),
    wardrobe: z.string(),
    palette: z.string(),
    environment: z.string(),
  }),
  scenes: z.array(CreativeSceneDraft),
  claims: z.array(ClaimDraft),
});
export type CreativeStoryboardDraft = z.infer<typeof CreativeStoryboardDraft>;

/** Everything a writer is told about the product and the brief. */
export interface CreativeBrief {
  market: 'ID' | 'US';
  product: { title: string; facts: z.infer<typeof CreativeFact>[] };
  /** Present for growth videos: no product, follower-growth rules apply. */
  growth?: { topic: string; niche: string | null } | undefined;
  settings: CreativeSettings;
  /** One-off direction for this request. */
  note?: string | undefined;
}

export interface CreativeUsage {
  inputTokens: number;
  outputTokens: number;
  /** USD, as a decimal string. */
  costEstimate: string;
  currency: 'USD';
}

export interface CreativeWriterMeta {
  provider: string;
  modelVersion: string;
  usage?: CreativeUsage | undefined;
}

/** Writes concepts, storyboards and single scenes. Implemented by providers; used by the domain. */
export interface CreativeWriter {
  readonly id: string;
  writeConcepts(
    brief: CreativeBrief & { count: number },
  ): Promise<CreativeWriterMeta & { concepts: CreativeConceptDraft[] }>;
  writeStoryboard(
    brief: CreativeBrief & { concept: CreativeConcept },
  ): Promise<CreativeWriterMeta & { storyboard: CreativeStoryboardDraft }>;
  rewriteScene(
    brief: CreativeBrief & {
      concept: CreativeConcept;
      storyboard: CreativeStoryboard;
      sceneKey: string;
    },
  ): Promise<CreativeWriterMeta & { scene: CreativeSceneDraft }>;
}
