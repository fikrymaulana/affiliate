import { createHash } from 'node:crypto';
import type { z } from 'zod';
import type { CreativeSettingsUpdate } from '@autopilot/contracts';
import {
  CreativeConceptSet,
  CreativePromptSet,
  CreativeSettings,
  CreativeStoryboard,
  GENERAL_KNOWLEDGE,
  type ContentAngle,
  type CreativeAsset,
  type CreativeBrief,
  type CreativeConcept,
  type CreativeConceptDraft,
  type CreativeProject,
  type CreativeProjectStatus,
  type CreativeRevision,
  type CreativeRevisionKind,
  type CreativeScene,
  type CreativeSceneDraft,
  type CreativeStoryboardDraft,
  type CreativeStyle,
  type CreativeWriter,
  type CreativeWriterMeta,
  type MarketCode,
  type VideoPromptTarget,
} from '@autopilot/contracts';
import {
  keyset,
  sortKey,
  SqlFilter,
  toPage,
  withTransaction,
  type KeysetRow,
  type PageRequest,
  type Queryable,
} from '@autopilot/database';
import { recordAudit } from './audit.js';
import { createContent } from './content.js';
import { PROMPT_ADAPTERS, type PromptAsset } from './creative-prompts.js';
import { evidenceFacts } from './generation.js';
import { startRun } from './operations.js';
import { recordCost } from './publishing.js';
import {
  conflict,
  findMarket,
  forbidden,
  invalid,
  isoRequired,
  missingReference,
  notFound,
  type DomainContext,
} from './shared.js';

export const CREATIVE_PROMPT_VERSION = 'creative-v1';
export const CREATIVE_WORKFLOW = 'creative-generation';
const CONCEPT_COUNT = 3;

type Locale = 'id-ID' | 'en-US';
type SettingsUpdate = z.infer<typeof CreativeSettingsUpdate>;

// ---- settings and evidence -------------------------------------------------------------------

/** Defaults for a new project: the market's language, 30 seconds, the writer picks the style. */
export function defaultSettings(locale: Locale): CreativeSettings {
  return {
    language: locale,
    platform: 'tiktok',
    durationSeconds: 30,
    aspectRatio: '9:16',
    style: null,
    tone: 'casual',
    targetAudience: '',
    objective: '',
    ctaPreference: '',
    instructions: '',
    userFacts: [],
  };
}

interface ProductRow {
  id: string;
  title: string;
  currency: string;
  product_url: string | null;
  commission_rate: string | null;
  observation_id: string | null;
  observed_price: string | null;
  rating: string | null;
  review_count: string | null;
}

async function loadProduct(db: Queryable, productId: string): Promise<ProductRow | undefined> {
  const { rows } = await db.query<ProductRow>(
    `SELECT p.id, p.title, p.currency, p.product_url, p.commission_rate,
            o.id AS observation_id, o.observed_price, o.rating, o.review_count
       FROM products p
       LEFT JOIN LATERAL (SELECT * FROM product_observations po WHERE po.product_id = p.id
                           ORDER BY po.observed_at DESC, po.id DESC LIMIT 1) o ON true
      WHERE p.id = $1`,
    [productId],
  );
  return rows[0];
}

/**
 * What the writer may say about the product: structured facts from the latest observation, plus
 * facts the owner typed in (kept apart; compliance does not accept them as evidence).
 */
export function productEvidence(product: ProductRow, settings: CreativeSettings) {
  const recorded = product.observation_id
    ? evidenceFacts(
        {
          id: product.observation_id,
          price: product.observed_price === null ? null : Number(product.observed_price),
          currency: product.currency,
          rating: product.rating === null ? null : Number(product.rating),
          reviewCount: product.review_count === null ? null : Number(product.review_count),
        },
        settings.language,
      ).map((f) => ({ ...f, source: 'recorded' as const }))
    : [];
  const user = settings.userFacts.map((f, i) => ({
    text: f.text,
    evidenceRef: `user:${i + 1}`,
    source: 'user' as const,
  }));
  const missing: string[] = [];
  if (!product.observation_id)
    missing.push('No observation is recorded, so there are no facts to cite.');
  else {
    if (product.observed_price === null)
      missing.push('No price on record: the video cannot mention price.');
    if (product.rating === null || product.review_count === null)
      missing.push('No rating or review count on record.');
  }
  if (!product.product_url)
    missing.push('No product URL: link the product in TikTok before posting.');
  if (product.commission_rate === null) missing.push('No commission rate recorded.');
  if (recorded.length <= 2)
    missing.push(
      'Features, specifications and materials are not recorded. Add facts you have checked under "Your facts"; they guide the writer but are not evidence for compliance.',
    );
  return {
    id: product.id,
    title: product.title,
    currency: product.currency,
    productUrl: product.product_url,
    facts: [...recorded, ...user],
    missing,
  };
}

// ---- rows ------------------------------------------------------------------------------------

interface ProjectRow extends KeysetRow {
  market: MarketCode;
  locale: Locale;
  market_id: string;
  product_id: string | null;
  product_title: string | null;
  kind: 'product' | 'growth';
  topic: string | null;
  niche_id: string | null;
  niche_name: string | null;
  campaign_id: string | null;
  title: string;
  status: CreativeProjectStatus;
  settings: CreativeSettings;
  selected_concept_id: string | null;
  content_id: string | null;
  pending_run_id: string | null;
  active_run_id: string | null;
  created_by: string;
  created_at: Date;
  updated_at: Date;
}

const PROJECT_KEYSET = { sort: 'cp.updated_at', sortType: 'timestamptz', id: 'cp.id' } as const;
// A pending run only counts while it is queued or running, so a crashed worker can't leave a
// project waiting forever.
const PROJECT_SELECT = `SELECT cp.*, m.code AS market, m.locale, p.title AS product_title, n.name AS niche_name,
                               (SELECT r.id FROM agent_runs r WHERE r.id = cp.pending_run_id
                                  AND r.status IN ('queued','running')) AS active_run_id,
                               ${sortKey(PROJECT_KEYSET)}
                          FROM creative_projects cp
                          JOIN markets m ON m.id = cp.market_id
                          LEFT JOIN products p ON p.id = cp.product_id
                          LEFT JOIN niches n ON n.id = cp.niche_id`;

interface RevisionRow {
  id: string;
  kind: CreativeRevisionKind;
  target: VideoPromptTarget | null;
  revision: number;
  source: 'ai' | 'user' | 'system';
  generator: string | null;
  model_version: string | null;
  note: string | null;
  data: Record<string, unknown>;
  created_by: string;
  created_at: Date;
}

const toRevision = (r: RevisionRow): CreativeRevision => ({
  id: r.id,
  kind: r.kind,
  target: r.target,
  revision: r.revision,
  source: r.source,
  generator: r.generator,
  modelVersion: r.model_version,
  note: r.note,
  createdBy: r.created_by,
  createdAt: isoRequired(r.created_at),
  data: r.data,
});

interface AssetRow {
  id: string;
  project_id: string;
  scene_key: string | null;
  kind: CreativeAsset['kind'];
  file_name: string;
  mime_type: string;
  size_bytes: string;
  sha256: string;
  storage_key: string;
  notes: string | null;
  created_by: string;
  created_at: Date;
}

const toAsset = (r: AssetRow): CreativeAsset => ({
  id: r.id,
  projectId: r.project_id,
  sceneKey: r.scene_key,
  kind: r.kind,
  fileName: r.file_name,
  mimeType: r.mime_type,
  sizeBytes: Number(r.size_bytes),
  sha256: r.sha256,
  notes: r.notes,
  createdBy: r.created_by,
  createdAt: isoRequired(r.created_at),
});

async function projectRow(db: Queryable, id: string, lock = false): Promise<ProjectRow> {
  const { rows } = await db.query<ProjectRow>(
    `${PROJECT_SELECT} WHERE cp.id = $1 ${lock ? 'FOR UPDATE OF cp' : ''}`,
    [id],
  );
  if (!rows[0]) throw notFound('Creative project');
  return rows[0];
}

async function latestRevision(
  db: Queryable,
  projectId: string,
  kind: CreativeRevisionKind,
  target: VideoPromptTarget | null = null,
): Promise<RevisionRow | undefined> {
  const { rows } = await db.query<RevisionRow>(
    `SELECT * FROM creative_revisions WHERE project_id = $1 AND kind = $2 AND target IS NOT DISTINCT FROM $3::varchar
      ORDER BY revision DESC LIMIT 1`,
    [projectId, kind, target],
  );
  return rows[0];
}

async function activeAssets(db: Queryable, projectId: string): Promise<AssetRow[]> {
  const { rows } = await db.query<AssetRow>(
    'SELECT * FROM creative_assets WHERE project_id = $1 AND removed_at IS NULL ORDER BY created_at, id',
    [projectId],
  );
  return rows;
}

// ---- projects --------------------------------------------------------------------------------

export async function listCreativeProjects(
  db: Queryable,
  query: { market?: MarketCode | undefined; status?: CreativeProjectStatus | undefined },
  page: PageRequest,
) {
  const filter = new SqlFilter()
    .whereIf(query.market, 'm.code = ?')
    .whereIf(query.status, 'cp.status = ?');
  const tail = keyset(filter, page, PROJECT_KEYSET);
  const { rows } = await db.query<ProjectRow>(
    `${PROJECT_SELECT} ${filter.toSql()} ${tail}`,
    filter.params,
  );
  return toPage(rows, page, (r) => ({
    id: r.id,
    market: r.market,
    title: r.title,
    status: r.status,
    kind: r.kind,
    productId: r.product_id,
    productTitle: r.product_title,
    topic: r.topic,
    campaignId: r.campaign_id,
    updatedAt: isoRequired(r.updated_at),
  }));
}

export async function getCreativeProject(db: Queryable, id: string): Promise<CreativeProject> {
  const row = await projectRow(db, id);
  const product = row.product_id ? await loadProduct(db, row.product_id) : undefined;
  if (row.kind === 'product' && !product) throw notFound('Product');
  const concepts = await latestRevision(db, id, 'concepts');
  const storyboard = await latestRevision(db, id, 'storyboard');
  const prompts: CreativeRevision[] = [];
  for (const target of Object.keys(PROMPT_ADAPTERS) as VideoPromptTarget[]) {
    const r = await latestRevision(db, id, 'prompts', target);
    if (r) prompts.push(toRevision(r));
  }
  return {
    id: row.id,
    market: row.market,
    title: row.title,
    status: row.status,
    campaignId: row.campaign_id,
    contentId: row.content_id,
    selectedConceptId: row.selected_concept_id,
    pendingRunId: row.active_run_id,
    settings: row.settings,
    kind: row.kind,
    product: product ? productEvidence(product, row.settings) : null,
    growth:
      row.kind === 'growth'
        ? {
            topic: row.topic ?? '',
            niche: row.niche_id ? { id: row.niche_id, name: row.niche_name ?? '' } : null,
          }
        : null,
    latest: {
      concepts: concepts ? toRevision(concepts) : null,
      storyboard: storyboard ? toRevision(storyboard) : null,
      prompts,
    },
    assets: (await activeAssets(db, id)).map(toAsset),
    createdBy: row.created_by,
    createdAt: isoRequired(row.created_at),
    updatedAt: isoRequired(row.updated_at),
  };
}

function mergeSettings(
  base: CreativeSettings,
  update: SettingsUpdate | undefined,
  locale: Locale,
): CreativeSettings {
  const given = Object.fromEntries(Object.entries(update ?? {}).filter(([, v]) => v !== undefined));
  const merged = CreativeSettings.parse({ ...base, ...given });
  if (merged.language !== locale && update?.language === undefined) merged.language = locale;
  return merged;
}

/** Settings a growth project starts with: shot on a phone, hands and voice, educational. */
export const GROWTH_DEFAULTS = {
  style: 'educational',
  instructions: 'Filmed on a phone by one person, hands and voice only (no face).',
} as const;

export async function createCreativeProject(
  ctx: DomainContext,
  input: {
    kind?: 'product' | 'growth' | undefined;
    productId?: string | undefined;
    market?: MarketCode | undefined;
    nicheId?: string | undefined;
    topic?: string | undefined;
    campaignId?: string | undefined;
    title?: string | undefined;
    settings?: SettingsUpdate | undefined;
  },
): Promise<CreativeProject> {
  if (input.kind === 'growth') return createGrowthProject(ctx, input);
  if (!input.productId)
    throw invalid('PRODUCT_REQUIRED', 'Choose a product, or make a growth project.');
  const productId = input.productId;
  return withTransaction(ctx.pool, async (tx) => {
    const { rows } = await tx.query<{ market_id: string; locale: Locale; title: string }>(
      `SELECT p.market_id, m.locale, p.title FROM products p JOIN markets m ON m.id = p.market_id WHERE p.id = $1`,
      [productId],
    );
    const product = rows[0];
    if (!product) throw missingReference('Product');
    if (input.campaignId) {
      const { rows: c } = await tx.query(
        'SELECT 1 FROM campaigns WHERE id = $1 AND market_id = $2',
        [input.campaignId, product.market_id],
      );
      if (!c[0]) throw missingReference('Campaign in the product’s market');
    }
    const settings = mergeSettings(defaultSettings(product.locale), input.settings, product.locale);
    const { rows: created } = await tx.query<{ id: string }>(
      `INSERT INTO creative_projects (market_id, product_id, campaign_id, title, settings, created_by)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
      [
        product.market_id,
        productId,
        input.campaignId ?? null,
        (input.title ?? product.title).slice(0, 120),
        settings,
        ctx.actor.name,
      ],
    );
    const id = (created[0] as { id: string }).id;
    await recordAudit(tx, ctx, {
      action: 'creative_project.created',
      resourceType: 'creative_project',
      resourceId: id,
      marketId: product.market_id,
    });
    return getCreativeProject(tx, id);
  });
}

/** A follower-growth project: a niche and topic, no product, never handed off. */
async function createGrowthProject(
  ctx: DomainContext,
  input: {
    market?: MarketCode | undefined;
    nicheId?: string | undefined;
    topic?: string | undefined;
    productId?: string | undefined;
    campaignId?: string | undefined;
    title?: string | undefined;
    settings?: SettingsUpdate | undefined;
  },
): Promise<CreativeProject> {
  if (input.productId || input.campaignId)
    throw invalid('GROWTH_HAS_NO_PRODUCT', 'A growth project has no product or campaign.');
  if (!input.market) throw invalid('MARKET_REQUIRED', 'Choose the market the videos are for.');
  const marketCode = input.market;
  return withTransaction(ctx.pool, async (tx) => {
    const market = await findMarket(tx, marketCode);
    const { rows: loc } = await tx.query<{ locale: Locale }>(
      'SELECT locale FROM markets WHERE id = $1',
      [market.id],
    );
    const locale = loc[0]?.locale ?? 'en-US';
    let nicheName: string | null = null;
    if (input.nicheId) {
      const { rows } = await tx.query<{ name: string }>('SELECT name FROM niches WHERE id = $1', [
        input.nicheId,
      ]);
      if (!rows[0]) throw missingReference('Niche');
      nicheName = rows[0].name;
    }
    const topic = input.topic?.trim() ?? '';
    const settings = mergeSettings(
      { ...defaultSettings(locale), ...GROWTH_DEFAULTS },
      input.settings,
      locale,
    );
    const title = (
      input.title ??
      (topic || (nicheName ? `${nicheName} growth videos` : 'Growth videos'))
    ).slice(0, 120);
    const { rows: created } = await tx.query<{ id: string }>(
      `INSERT INTO creative_projects (market_id, kind, topic, niche_id, title, settings, created_by)
       VALUES ($1, 'growth', $2, $3, $4, $5, $6) RETURNING id`,
      [market.id, topic, input.nicheId ?? null, title, settings, ctx.actor.name],
    );
    const id = (created[0] as { id: string }).id;
    await recordAudit(tx, ctx, {
      action: 'creative_project.created',
      resourceType: 'creative_project',
      resourceId: id,
      marketId: market.id,
      details: { kind: 'growth', nicheId: input.nicheId ?? null },
    });
    return getCreativeProject(tx, id);
  });
}

export async function updateCreativeProject(
  ctx: DomainContext,
  id: string,
  input: {
    title?: string | undefined;
    topic?: string | undefined;
    settings?: SettingsUpdate | undefined;
    archived?: boolean | undefined;
  },
): Promise<CreativeProject> {
  return withTransaction(ctx.pool, async (tx) => {
    const row = await projectRow(tx, id, true);
    if (input.topic !== undefined && row.kind !== 'growth')
      throw invalid('NOT_A_GROWTH_PROJECT', 'Only a growth project has a topic.');
    const settings = input.settings
      ? mergeSettings(row.settings, input.settings, row.locale)
      : row.settings;
    let status = row.status;
    if (input.archived === true) status = 'archived';
    if (input.archived === false && row.status === 'archived')
      status = await statusFromRevisions(tx, row);
    await tx.query(
      `UPDATE creative_projects SET title = $2, settings = $3, status = $4, topic = $5, updated_at = now() WHERE id = $1`,
      [id, input.title ?? row.title, settings, status, input.topic ?? row.topic],
    );
    await recordAudit(tx, ctx, {
      action: 'creative_project.updated',
      resourceType: 'creative_project',
      resourceId: id,
      marketId: row.market_id,
      details: { fields: Object.keys(input) },
    });
    return getCreativeProject(tx, id);
  });
}

async function statusFromRevisions(db: Queryable, row: ProjectRow): Promise<CreativeProjectStatus> {
  if (row.content_id) return 'handed_off';
  const { rows } = await db.query<{ kind: CreativeRevisionKind }>(
    'SELECT DISTINCT kind FROM creative_revisions WHERE project_id = $1',
    [row.id],
  );
  const kinds = new Set(rows.map((r) => r.kind));
  if (kinds.has('prompts')) return 'prompts_ready';
  if (kinds.has('storyboard')) return 'storyboard_ready';
  if (row.selected_concept_id) return 'concept_selected';
  if (kinds.has('concepts')) return 'concepts_ready';
  return 'draft';
}

const ORDER: CreativeProjectStatus[] = [
  'draft',
  'concepts_ready',
  'concept_selected',
  'storyboard_ready',
  'prompts_ready',
  'handed_off',
];

/** Moves forward only: regenerating concepts after prompts exist doesn't hide the prompts. */
async function advance(db: Queryable, id: string, to: CreativeProjectStatus) {
  await db.query(
    `UPDATE creative_projects SET status = CASE
        WHEN status = 'archived' THEN status
        WHEN array_position($3::text[], status) >= array_position($3::text[], $2) THEN status
        ELSE $2 END,
       updated_at = now()
     WHERE id = $1`,
    [id, to, ORDER],
  );
}

function assertEditable(row: ProjectRow) {
  if (row.status === 'archived')
    throw conflict('PROJECT_ARCHIVED', 'This project is archived; restore it to edit.');
}

// ---- revisions -------------------------------------------------------------------------------

export async function listCreativeRevisions(
  db: Queryable,
  projectId: string,
  query: { kind?: CreativeRevisionKind | undefined; target?: VideoPromptTarget | undefined },
) {
  await projectRow(db, projectId);
  const filter = new SqlFilter()
    .where('project_id = ?', projectId)
    .whereIf(query.kind, 'kind = ?')
    .whereIf(query.target, 'target = ?');
  const { rows } = await db.query<RevisionRow>(
    `SELECT * FROM creative_revisions ${filter.toSql()} ORDER BY created_at DESC, revision DESC LIMIT 200`,
    filter.params,
  );
  return { items: rows.map(toRevision), nextCursor: null };
}

export async function getCreativeRevision(db: Queryable, projectId: string, revisionId: string) {
  const { rows } = await db.query<RevisionRow>(
    'SELECT * FROM creative_revisions WHERE project_id = $1 AND id = $2',
    [projectId, revisionId],
  );
  if (!rows[0]) throw notFound('Revision');
  return toRevision(rows[0]);
}

async function insertRevision(
  db: Queryable,
  ctx: DomainContext,
  row: ProjectRow,
  input: {
    kind: CreativeRevisionKind;
    target?: VideoPromptTarget | null;
    source: 'ai' | 'user' | 'system';
    generator?: string | null;
    modelVersion?: string | null;
    runId?: string | null;
    note?: string | null;
    data: object;
  },
): Promise<RevisionRow> {
  const { rows } = await db.query<RevisionRow>(
    `INSERT INTO creative_revisions (project_id, kind, target, revision, source, generator, model_version, agent_run_id, note, data, created_by)
     VALUES ($1, $2::varchar, $3::varchar,
             COALESCE((SELECT max(revision) FROM creative_revisions
                        WHERE project_id = $1 AND kind = $2::varchar AND target IS NOT DISTINCT FROM $3::varchar), 0) + 1,
             $4, $5, $6, $7, $8, $9, $10)
     RETURNING *`,
    [
      row.id,
      input.kind,
      input.target ?? null,
      input.source,
      input.generator ?? null,
      input.modelVersion ?? null,
      input.runId ?? null,
      input.note ?? null,
      input.data,
      ctx.actor.name,
    ],
  );
  const created = rows[0] as RevisionRow;
  await recordAudit(db, ctx, {
    action: 'creative_revision.created',
    resourceType: 'creative_project',
    resourceId: row.id,
    marketId: row.market_id,
    details: {
      kind: input.kind,
      target: input.target ?? null,
      revision: created.revision,
      source: input.source,
    },
  });
  return created;
}

const conceptsOf = (r: RevisionRow | undefined) =>
  r ? CreativeConceptSet.parse(r.data).concepts : [];
const storyboardOf = (r: RevisionRow) => CreativeStoryboard.parse(r.data);

/**
 * An edit by a person: stored as a new revision of the kind. `baseRevision` must be the latest
 * one, so two people editing at once can't silently overwrite each other.
 */
export async function saveCreativeRevision(
  ctx: DomainContext,
  projectId: string,
  input: {
    kind: CreativeRevisionKind;
    target?: VideoPromptTarget | undefined;
    baseRevision: number;
    note?: string | undefined;
    data: Record<string, unknown>;
  },
): Promise<CreativeRevision> {
  return withTransaction(ctx.pool, async (tx) => {
    const row = await projectRow(tx, projectId, true);
    assertEditable(row);
    if ((input.kind === 'prompts') !== (input.target !== undefined))
      throw invalid('TARGET_MISMATCH', 'A target is required for prompts and only for prompts.');
    const latest = await latestRevision(tx, projectId, input.kind, input.target ?? null);
    if (!latest || latest.revision !== input.baseRevision) {
      throw conflict(
        'REVISION_CONFLICT',
        'A newer version exists. Reload the project and apply your edit again.',
        { latestRevision: latest?.revision ?? null },
      );
    }
    let data: object;
    const parsed = (schema: {
      safeParse: (v: unknown) => {
        success: boolean;
        data?: unknown;
        error?: { issues: { path: PropertyKey[]; message: string }[] };
      };
    }) => {
      const result = schema.safeParse(input.data);
      if (!result.success)
        throw invalid('VALIDATION_FAILED', 'The edited content is not valid.', {
          issues: result.error?.issues.map((i) => `${i.path.join('.')}: ${i.message}`),
        });
      return result.data;
    };
    if (input.kind === 'concepts') data = parsed(CreativeConceptSet) as object;
    else if (input.kind === 'storyboard') {
      const sb = parsed(CreativeStoryboard) as CreativeStoryboard;
      data = { ...sb, scenes: retime(sb.scenes) };
    } else {
      const set = parsed(CreativePromptSet) as CreativePromptSet;
      if (set.target !== input.target)
        throw invalid('TARGET_MISMATCH', 'The prompt set is for another tool.');
      data = set;
    }
    const created = await insertRevision(tx, ctx, row, {
      kind: input.kind,
      target: input.target ?? null,
      source: 'user',
      note: input.note ?? null,
      data,
    });
    await tx.query('UPDATE creative_projects SET updated_at = now() WHERE id = $1', [projectId]);
    return toRevision(created);
  });
}

export async function selectCreativeConcept(
  ctx: DomainContext,
  projectId: string,
  conceptId: string,
) {
  return withTransaction(ctx.pool, async (tx) => {
    const row = await projectRow(tx, projectId, true);
    assertEditable(row);
    const concepts = conceptsOf(await latestRevision(tx, projectId, 'concepts'));
    if (!concepts.some((c) => c.id === conceptId))
      throw invalid('UNKNOWN_CONCEPT', 'That concept is not in the latest concept set.');
    await tx.query('UPDATE creative_projects SET selected_concept_id = $2 WHERE id = $1', [
      projectId,
      conceptId,
    ]);
    await advance(tx, projectId, 'concept_selected');
    await recordAudit(tx, ctx, {
      action: 'creative_project.concept_selected',
      resourceType: 'creative_project',
      resourceId: projectId,
      marketId: row.market_id,
      details: { conceptId },
    });
    return getCreativeProject(tx, projectId);
  });
}

// ---- normalization ---------------------------------------------------------------------------

const clip = (value: string, max: number) => value.trim().slice(0, max);
const DURATIONS = [15, 30, 45, 60] as const;
const nearestDuration = (n: number) =>
  DURATIONS.reduce(
    (best, d) => (Math.abs(d - n) < Math.abs(best - n) ? d : best),
    30 as (typeof DURATIONS)[number],
  );

function claim(draft: { claim: string; evidenceRefs: string[] }, refs: Set<string>) {
  const evidenceRefs = [...new Set(draft.evidenceRefs.filter((r) => refs.has(r)))];
  return evidenceRefs.length && draft.claim.trim()
    ? { claim: clip(draft.claim, 500), evidenceRefs }
    : null;
}

export function normalizeConcepts(
  drafts: CreativeConceptDraft[],
  refs: Set<string>,
): CreativeConcept[] {
  return drafts.slice(0, 5).map((d, i) => ({
    id: `c${i + 1}`,
    title: clip(d.title, 120) || `Concept ${i + 1}`,
    description: clip(d.description, 600),
    style: d.style,
    targetAudience: clip(d.targetAudience, 300),
    motivation: clip(d.motivation, 400),
    angle: clip(d.angle, 300),
    hook: clip(d.hook, 300) || clip(d.title, 300),
    coreMessage: clip(d.coreMessage, 400),
    // A USP that cites nothing recorded is dropped to an empty, visibly unsupported claim.
    usp: claim(d.usp, refs) ?? {
      claim: clip(d.usp.claim, 500) || '(no supported claim)',
      evidenceRefs: ['unsupported'],
    },
    structure: d.structure
      .map((s) => clip(s, 200))
      .filter(Boolean)
      .slice(0, 10)
      .concat(d.structure.length ? [] : ['Hook']),
    cta: clip(d.cta, 200),
    durationSeconds: nearestDuration(d.durationSeconds),
    visualStyle: clip(d.visualStyle, 400),
    rationale: clip(d.rationale, 600),
  }));
}

/** Recomputes start and end times from the durations, so the timeline is always consistent. */
export function retime(scenes: CreativeScene[]): CreativeScene[] {
  let t = 0;
  return scenes.map((s, i) => {
    const start = Math.round(t * 10) / 10;
    t += s.durationSeconds;
    return {
      ...s,
      key: s.key || `s${i + 1}`,
      number: i + 1,
      startSeconds: start,
      endSeconds: Math.round(t * 10) / 10,
    };
  });
}

/** Scales scene durations to the target total (to the half second), keeping their proportions. */
export function fitDurations(durations: number[], total: number): number[] {
  const safe = durations.map((d) => (Number.isFinite(d) && d > 0 ? d : 1));
  const sum = safe.reduce((a, b) => a + b, 0);
  const scaled = safe.map((d) => Math.max(1, Math.round(((d * total) / sum) * 2) / 2));
  const drift = total - scaled.reduce((a, b) => a + b, 0);
  const last = scaled.length - 1;
  scaled[last] = Math.max(1, (scaled[last] ?? 1) + drift);
  return scaled.map((d) => Math.min(15, d));
}

function sceneFrom(
  d: CreativeSceneDraft,
  key: string,
  durationSeconds: number,
  assetIds: string[] = [],
): CreativeScene {
  return {
    key,
    number: 1,
    startSeconds: 0,
    endSeconds: durationSeconds,
    durationSeconds,
    purpose: clip(d.purpose, 200),
    visual: clip(d.visual, 1000) || clip(d.action, 1000) || 'Product on screen',
    subject: clip(d.subject, 400),
    action: clip(d.action, 400),
    camera: clip(d.camera, 300),
    environment: clip(d.environment, 400),
    lighting: clip(d.lighting, 200),
    composition: clip(d.composition, 200),
    onScreenText: clip(d.onScreenText, 200),
    voiceover: clip(d.voiceover, 600),
    audio: clip(d.audio, 300),
    transition: clip(d.transition, 200),
    assetsNeeded: clip(d.assetsNeeded, 400),
    assetIds,
  };
}

export function normalizeStoryboard(
  draft: CreativeStoryboardDraft,
  conceptId: string,
  totalSeconds: number,
  refs: Set<string>,
): CreativeStoryboard {
  const drafts = draft.scenes.slice(0, 20);
  if (drafts.length === 0) throw invalid('EMPTY_STORYBOARD', 'The writer returned no scenes.');
  const durations = fitDurations(
    drafts.map((s) => s.durationSeconds),
    totalSeconds,
  );
  const scenes = drafts.map((d, i) => sceneFrom(d, `s${i + 1}`, durations[i] ?? 1));
  return CreativeStoryboard.parse({
    conceptId,
    title: clip(draft.title, 120) || 'Storyboard',
    script:
      clip(draft.script, 4000) ||
      scenes
        .map((s) => s.voiceover)
        .join(' ')
        .trim() ||
      '(no script)',
    caption: clip(draft.caption, 1000),
    hashtags: draft.hashtags
      .map((h) => clip(h, 60))
      .filter(Boolean)
      .slice(0, 10),
    cta: clip(draft.cta, 200),
    continuity: {
      subject: clip(draft.continuity.subject, 400),
      product: clip(draft.continuity.product, 400),
      wardrobe: clip(draft.continuity.wardrobe, 300),
      palette: clip(draft.continuity.palette, 200),
      environment: clip(draft.continuity.environment, 400),
    },
    scenes: retime(scenes),
    claims: draft.claims
      .map((c) => claim(c, refs))
      .filter((c) => c !== null)
      .slice(0, 20),
  });
}

// ---- generation ------------------------------------------------------------------------------

export interface CreativeGenerationRequest {
  step: 'concepts' | 'storyboard' | 'scene';
  sceneKey?: string | undefined;
  note?: string | undefined;
}

/** `POST /creative/projects/{id}/generate`: queues a writer run. One at a time per project. */
export async function requestCreativeGeneration(
  ctx: DomainContext,
  projectId: string,
  input: CreativeGenerationRequest,
) {
  return withTransaction(ctx.pool, async (tx) => {
    const row = await projectRow(tx, projectId, true);
    assertEditable(row);
    if (row.pending_run_id) {
      const { rows } = await tx.query<{ status: string }>(
        'SELECT status FROM agent_runs WHERE id = $1',
        [row.pending_run_id],
      );
      if (rows[0] && ['queued', 'running'].includes(rows[0].status))
        throw conflict('GENERATION_IN_PROGRESS', 'The writer is already working on this project.', {
          runId: row.pending_run_id,
        });
    }
    if (input.step === 'storyboard' && !row.selected_concept_id)
      throw conflict('NO_CONCEPT_SELECTED', 'Select a concept before writing the storyboard.');
    if (input.step === 'scene') {
      const sb = await latestRevision(tx, projectId, 'storyboard');
      if (!sb) throw conflict('NO_STORYBOARD', 'Write the storyboard before rewriting a scene.');
      if (!input.sceneKey || !storyboardOf(sb).scenes.some((s) => s.key === input.sceneKey))
        throw invalid('UNKNOWN_SCENE', 'sceneKey must name a scene of the latest storyboard.');
    }
    const run = await startRun(
      { ...ctx, pool: tx },
      {
        workflow: CREATIVE_WORKFLOW,
        market: row.market,
        input: { projectId, ...input },
      },
    );
    await tx.query(
      'UPDATE creative_projects SET pending_run_id = $2, updated_at = now() WHERE id = $1',
      [projectId, run.id],
    );
    return { jobId: run.jobId ?? run.id, status: 'queued' as const, runId: run.id };
  });
}

/** Metered AI writing spend this calendar month (UTC), in USD. */
export async function aiSpendThisMonth(db: Queryable): Promise<number> {
  const { rows } = await db.query<{ total: string | null }>(
    `SELECT sum(amount) AS total FROM operating_costs
      WHERE category = 'content_generation' AND source = 'metered' AND currency = 'USD'
        AND period_start >= date_trunc('month', now() AT TIME ZONE 'UTC')::date`,
  );
  return Number(rows[0]?.total ?? 0);
}

async function chargeUsage(
  ctx: DomainContext,
  market: MarketCode,
  meta: CreativeWriterMeta,
  reference: string,
) {
  const cost = meta.usage?.costEstimate;
  if (!cost || Number(cost) <= 0) return;
  const today = new Date().toISOString().slice(0, 10);
  await recordCost(ctx, {
    market,
    category: 'content_generation',
    description: `Creative Studio (${meta.provider} ${meta.modelVersion})`,
    amount: cost,
    currency: 'USD',
    periodStart: today,
    periodEnd: today,
    source: 'metered',
    reference,
  });
}

/**
 * Worker side of a generation run: builds the brief, checks the monthly budget, calls the writer,
 * normalizes its answer and stores it as a new revision. Always clears the pending run.
 */
export async function runCreativeGeneration(
  ctx: DomainContext,
  writer: CreativeWriter,
  options: {
    projectId: string;
    runId: string;
    monthlyBudgetUsd: number;
    request: CreativeGenerationRequest;
  },
): Promise<{ revisionId: string; kind: CreativeRevisionKind; revision: number }> {
  const { projectId, runId, request } = options;
  try {
    const row = await projectRow(ctx.pool, projectId);
    const product = row.product_id ? await loadProduct(ctx.pool, row.product_id) : undefined;
    if (row.kind === 'product' && !product) throw notFound('Product');
    const evidence = product
      ? productEvidence(product, row.settings)
      : { facts: [] as ReturnType<typeof productEvidence>['facts'] };
    if (product && !evidence.facts.some((f) => f.source === 'recorded'))
      throw invalid(
        'INSUFFICIENT_EVIDENCE',
        'The product has no recorded facts to build content from.',
      );
    const spent = await aiSpendThisMonth(ctx.pool);
    if (spent >= options.monthlyBudgetUsd)
      throw forbidden(
        'AI_BUDGET_REACHED',
        `This month's AI writing budget of $${options.monthlyBudgetUsd.toFixed(2)} is used up ($${spent.toFixed(2)} spent).`,
      );
    const brief: CreativeBrief = {
      market: row.market,
      product: { title: product?.title ?? '', facts: evidence.facts },
      ...(row.kind === 'growth'
        ? { growth: { topic: row.topic ?? '', niche: row.niche_name } }
        : {}),
      settings: row.settings,
      note: request.note,
    };
    // Growth videos cite general knowledge, which the creator checks before filming.
    const refs = new Set(
      row.kind === 'growth' ? [GENERAL_KNOWLEDGE] : evidence.facts.map((f) => f.evidenceRef),
    );

    let kind: CreativeRevisionKind;
    let data: object;
    let meta: CreativeWriterMeta;
    if (request.step === 'concepts') {
      const out = await writer.writeConcepts({ ...brief, count: CONCEPT_COUNT });
      const concepts = normalizeConcepts(out.concepts, refs);
      if (!concepts.length) throw invalid('EMPTY_CONCEPTS', 'The writer returned no concepts.');
      meta = { provider: out.provider, modelVersion: out.modelVersion, usage: out.usage };
      kind = 'concepts';
      data = CreativeConceptSet.parse({ concepts });
    } else {
      const concepts = conceptsOf(await latestRevision(ctx.pool, projectId, 'concepts'));
      const concept = concepts.find((c) => c.id === row.selected_concept_id);
      if (!concept) throw conflict('NO_CONCEPT_SELECTED', 'Select a concept first.');
      if (request.step === 'storyboard') {
        const out = await writer.writeStoryboard({ ...brief, concept });
        meta = { provider: out.provider, modelVersion: out.modelVersion, usage: out.usage };
        kind = 'storyboard';
        data = normalizeStoryboard(out.storyboard, concept.id, row.settings.durationSeconds, refs);
      } else {
        const latest = await latestRevision(ctx.pool, projectId, 'storyboard');
        if (!latest) throw conflict('NO_STORYBOARD', 'Write the storyboard first.');
        const storyboard = storyboardOf(latest);
        const out = await writer.rewriteScene({
          ...brief,
          concept,
          storyboard,
          sceneKey: request.sceneKey ?? '',
        });
        meta = { provider: out.provider, modelVersion: out.modelVersion, usage: out.usage };
        kind = 'storyboard';
        const scenes = storyboard.scenes.map((s) =>
          s.key === request.sceneKey
            ? { ...sceneFrom(out.scene, s.key, s.durationSeconds, s.assetIds) }
            : s,
        );
        data = CreativeStoryboard.parse({ ...storyboard, scenes: retime(scenes) });
      }
    }

    return await withTransaction(ctx.pool, async (tx) => {
      const locked = await projectRow(tx, projectId, true);
      const created = await insertRevision(tx, ctx, locked, {
        kind,
        source: 'ai',
        generator: meta.provider,
        modelVersion: meta.modelVersion,
        runId,
        note:
          request.step === 'scene'
            ? `Rewrote ${request.sceneKey}${request.note ? `: ${request.note}` : ''}`
            : (request.note ?? null),
        data,
      });
      if (request.step === 'concepts') {
        // A new concept set replaces the selection: the old concept ids may now mean other concepts.
        await tx.query('UPDATE creative_projects SET selected_concept_id = NULL WHERE id = $1', [
          projectId,
        ]);
        await tx.query(
          `UPDATE creative_projects SET status = CASE WHEN status IN ('archived','handed_off') THEN status ELSE 'concepts_ready' END WHERE id = $1`,
          [projectId],
        );
      } else {
        await advance(tx, projectId, 'storyboard_ready');
      }
      await chargeUsage({ ...ctx, pool: tx }, locked.market, meta, created.id);
      return { revisionId: created.id, kind, revision: created.revision };
    });
  } finally {
    await (ctx.pool as Queryable).query(
      'UPDATE creative_projects SET pending_run_id = NULL, updated_at = now() WHERE id = $1 AND pending_run_id = $2',
      [projectId, runId],
    );
  }
}

// ---- prompts ---------------------------------------------------------------------------------

/** Formats the latest storyboard for one external tool and stores it as a prompts revision. */
export async function buildCreativePrompts(
  ctx: DomainContext,
  projectId: string,
  target: VideoPromptTarget,
): Promise<CreativeRevision> {
  return withTransaction(ctx.pool, async (tx) => {
    const row = await projectRow(tx, projectId, true);
    assertEditable(row);
    const latest = await latestRevision(tx, projectId, 'storyboard');
    if (!latest) throw conflict('NO_STORYBOARD', 'Write the storyboard before generating prompts.');
    const storyboard = storyboardOf(latest);
    const concept = conceptsOf(await latestRevision(tx, projectId, 'concepts')).find(
      (c) => c.id === storyboard.conceptId,
    );
    const assets = await activeAssets(tx, projectId);
    const asPrompt = (a: AssetRow): PromptAsset => ({ fileName: a.file_name, kind: a.kind });
    const sceneAssets: Record<string, PromptAsset[]> = {};
    for (const a of assets.filter((x) => x.scene_key))
      (sceneAssets[a.scene_key as string] ??= []).push(asPrompt(a));
    const adapter = PROMPT_ADAPTERS[target];
    const set = CreativePromptSet.parse(
      adapter.format({
        storyboard,
        storyboardRevision: latest.revision,
        style: concept?.style ?? row.settings.style,
        aspectRatio: row.settings.aspectRatio,
        sceneAssets,
        projectAssets: assets
          .filter(
            (a) =>
              !a.scene_key &&
              ['product_image', 'reference_image', 'logo', 'brand_asset'].includes(a.kind),
          )
          .map(asPrompt),
      }),
    );
    const created = await insertRevision(tx, ctx, row, {
      kind: 'prompts',
      target,
      source: 'system',
      generator: `prompt-adapter:${target}`,
      modelVersion: adapter.version,
      note: `From storyboard v${latest.revision}`,
      data: set,
    });
    await advance(tx, projectId, 'prompts_ready');
    return toRevision(created);
  });
}

// ---- assets ----------------------------------------------------------------------------------

/** Accepted upload types, recognised by their first bytes rather than the declared type. */
const SIGNATURES: { mime: string; ext: string; test: (b: Buffer) => boolean }[] = [
  { mime: 'image/jpeg', ext: 'jpg', test: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  {
    mime: 'image/png',
    ext: 'png',
    test: (b) =>
      b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  },
  {
    mime: 'image/webp',
    ext: 'webp',
    test: (b) => b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP',
  },
  {
    mime: 'video/quicktime',
    ext: 'mov',
    test: (b) => b.toString('latin1', 4, 8) === 'ftyp' && b.toString('latin1', 8, 10) === 'qt',
  },
  { mime: 'video/mp4', ext: 'mp4', test: (b) => b.toString('latin1', 4, 8) === 'ftyp' },
  {
    mime: 'video/webm',
    ext: 'webm',
    test: (b) => b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3,
  },
  { mime: 'application/pdf', ext: 'pdf', test: (b) => b.toString('latin1', 0, 5) === '%PDF-' },
];

export const CREATIVE_UPLOAD_LIMIT = 100 * 1024 * 1024;

export function sniffMedia(content: Buffer) {
  return SIGNATURES.find((s) => content.length > 12 && s.test(content)) ?? null;
}

export interface CreativeBlobs {
  readonly kind: string;
  put(
    prefix: string,
    content: Buffer,
    extension?: string,
  ): Promise<{ key: string; sha256: string; sizeBytes: number }>;
  get(key: string): Promise<Buffer>;
}

export async function addCreativeAsset(
  ctx: DomainContext,
  blobs: CreativeBlobs,
  projectId: string,
  input: {
    kind: CreativeAsset['kind'];
    fileName: string;
    sceneKey?: string | undefined;
    notes?: string | undefined;
    content: Buffer;
  },
): Promise<CreativeAsset> {
  const type = sniffMedia(input.content);
  if (!type)
    throw invalid('UNSUPPORTED_FILE', 'Upload a JPEG, PNG, WebP, MP4, MOV, WebM or PDF file.');
  if (input.kind === 'generated_clip' && !type.mime.startsWith('video/'))
    throw invalid('UNSUPPORTED_FILE', 'A generated clip must be a video file.');
  const row = await projectRow(ctx.pool, projectId);
  assertEditable(row);
  const blob = await blobs.put(`creative/${row.market.toLowerCase()}`, input.content, type.ext);
  const fileName =
    input.fileName
      .replace(/[\\/\p{Cc}]/gu, '_')
      .trim()
      .slice(0, 255) || `file.${type.ext}`;
  return withTransaction(ctx.pool, async (tx) => {
    const { rows } = await tx.query<AssetRow>(
      `INSERT INTO creative_assets (project_id, scene_key, kind, file_name, mime_type, size_bytes, sha256, storage_provider, storage_key, notes, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING *`,
      [
        projectId,
        input.sceneKey ?? null,
        input.kind,
        fileName,
        type.mime,
        blob.sizeBytes,
        blob.sha256,
        blobs.kind,
        blob.key,
        input.notes ?? null,
        ctx.actor.name,
      ],
    );
    const asset = rows[0] as AssetRow;
    await recordAudit(tx, ctx, {
      action: 'creative_asset.added',
      resourceType: 'creative_project',
      resourceId: projectId,
      marketId: row.market_id,
      details: { assetId: asset.id, kind: input.kind, sha256: blob.sha256 },
    });
    await tx.query('UPDATE creative_projects SET updated_at = now() WHERE id = $1', [projectId]);
    return toAsset(asset);
  });
}

async function assetRow(db: Queryable, projectId: string, assetId: string): Promise<AssetRow> {
  const { rows } = await db.query<AssetRow>(
    'SELECT * FROM creative_assets WHERE project_id = $1 AND id = $2 AND removed_at IS NULL',
    [projectId, assetId],
  );
  if (!rows[0]) throw notFound('Asset');
  return rows[0];
}

export async function updateCreativeAsset(
  ctx: DomainContext,
  projectId: string,
  assetId: string,
  input: {
    sceneKey?: string | null | undefined;
    kind?: CreativeAsset['kind'] | undefined;
    notes?: string | null | undefined;
  },
): Promise<CreativeAsset> {
  return withTransaction(ctx.pool, async (tx) => {
    const row = await projectRow(tx, projectId, true);
    assertEditable(row);
    const asset = await assetRow(tx, projectId, assetId);
    if (input.kind === 'generated_clip' && !asset.mime_type.startsWith('video/'))
      throw invalid('UNSUPPORTED_FILE', 'Only a video can be a generated clip.');
    const { rows } = await tx.query<AssetRow>(
      `UPDATE creative_assets SET scene_key = $3, kind = $4, notes = $5 WHERE project_id = $1 AND id = $2 RETURNING *`,
      [
        projectId,
        assetId,
        input.sceneKey === undefined ? asset.scene_key : input.sceneKey,
        input.kind ?? asset.kind,
        input.notes === undefined ? asset.notes : input.notes,
      ],
    );
    await recordAudit(tx, ctx, {
      action: 'creative_asset.updated',
      resourceType: 'creative_project',
      resourceId: projectId,
      marketId: row.market_id,
      details: { assetId, fields: Object.keys(input) },
    });
    return toAsset(rows[0] as AssetRow);
  });
}

/** Detaches the file from the project. The blob stays, as evidence of what was used. */
export async function removeCreativeAsset(ctx: DomainContext, projectId: string, assetId: string) {
  return withTransaction(ctx.pool, async (tx) => {
    const row = await projectRow(tx, projectId, true);
    await assetRow(tx, projectId, assetId);
    await tx.query('UPDATE creative_assets SET removed_at = now() WHERE id = $1', [assetId]);
    await recordAudit(tx, ctx, {
      action: 'creative_asset.removed',
      resourceType: 'creative_project',
      resourceId: projectId,
      marketId: row.market_id,
      details: { assetId },
    });
  });
}

export async function getCreativeAssetFile(db: Queryable, blobs: CreativeBlobs, assetId: string) {
  const { rows } = await db.query<AssetRow>(
    'SELECT * FROM creative_assets WHERE id = $1 AND removed_at IS NULL',
    [assetId],
  );
  const asset = rows[0];
  if (!asset) throw notFound('Asset');
  const content = await blobs.get(asset.storage_key);
  if (createHash('sha256').update(content).digest('hex') !== asset.sha256)
    throw conflict('ASSET_CORRUPT', 'The stored file does not match its checksum.');
  return { asset: toAsset(asset), content, storageKey: asset.storage_key };
}

// ---- hand-off --------------------------------------------------------------------------------

const ANGLE: Record<CreativeStyle, ContentAngle> = {
  faceless_showcase: 'review',
  ugc: 'review',
  demonstration: 'review',
  problem_solution: 'problem',
  educational: 'hack',
  storytelling: 'other',
  comparison: 'review',
  unboxing: 'review',
};

const DISCLOSURE: Record<MarketCode, string> = {
  US: 'This post contains affiliate links. #ad',
  ID: 'Konten ini mengandung tautan afiliasi.',
};

/**
 * Creates a content package from the latest storyboard. From there the normal pipeline applies:
 * compliance check, a person's approval, render or clip, and the publishing gate.
 */
export async function handOffCreativeProject(ctx: DomainContext, projectId: string) {
  return withTransaction(ctx.pool, async (tx) => {
    const row = await projectRow(tx, projectId, true);
    assertEditable(row);
    if (row.kind === 'growth' || !row.product_id)
      throw conflict(
        'NOT_A_PRODUCT_PROJECT',
        'A growth video sells nothing, so it has no content package. Film it and post it from TikTok.',
      );
    if (row.content_id)
      throw conflict('ALREADY_HANDED_OFF', 'This project already has a content package.', {
        contentId: row.content_id,
      });
    const latest = await latestRevision(tx, projectId, 'storyboard');
    if (!latest) throw conflict('NO_STORYBOARD', 'Write the storyboard before handing off.');
    const sb = storyboardOf(latest);
    const concept = conceptsOf(await latestRevision(tx, projectId, 'concepts')).find(
      (c) => c.id === sb.conceptId,
    );
    const style = concept?.style ?? row.settings.style ?? 'demonstration';
    const disclosure = DISCLOSURE[row.market];
    const caption =
      row.market === 'US' && !/#ad\b|#sponsored/i.test(sb.caption)
        ? `${sb.caption} #ad`.trim()
        : sb.caption;
    const assets = await activeAssets(tx, projectId);
    const content = await createContent(
      { ...ctx, pool: tx },
      {
        productId: row.product_id,
        ...(row.campaign_id ? { campaignId: row.campaign_id } : {}),
        market: row.market,
        angle: ANGLE[style],
        language: row.settings.language,
        hook: sb.scenes[0]?.voiceover || sb.scenes[0]?.onScreenText || concept?.hook || sb.title,
        openingVisual: sb.scenes[0]?.visual ?? '',
        script: sb.script,
        targetDurationSeconds: Math.round(
          sb.scenes.at(-1)?.endSeconds ?? row.settings.durationSeconds,
        ),
        storyboard: sb.scenes.map((s) => ({
          order: s.number,
          durationSeconds: s.durationSeconds,
          visual: s.visual,
          voiceover: s.voiceover,
          onScreenText: s.onScreenText,
          assetIds: assets.filter((a) => a.scene_key === s.key).map((a) => a.id),
        })),
        voiceoverText: sb.scenes
          .map((s) => s.voiceover)
          .filter(Boolean)
          .join(' '),
        onScreenText: sb.scenes.map((s) => s.onScreenText).filter(Boolean),
        caption,
        hashtags: sb.hashtags,
        cta: sb.cta,
        disclosureText: disclosure,
        claimEvidence: sb.claims,
        aiDisclosure: {
          required: true,
          reason:
            'Scenes are planned for an AI video generator; label the post as AI-generated if generated clips are used.',
          label: row.market === 'ID' ? 'Konten dibuat dengan AI' : 'AI-generated',
        },
      },
      {
        generationProvider: 'creative-studio',
        modelVersion: `storyboard-v${latest.revision}`,
        promptVersion: CREATIVE_PROMPT_VERSION,
      },
    );
    await tx.query(
      `UPDATE creative_projects SET content_id = $2, status = 'handed_off', updated_at = now() WHERE id = $1`,
      [projectId, content.id],
    );
    await recordAudit(tx, ctx, {
      action: 'creative_project.handed_off',
      resourceType: 'creative_project',
      resourceId: projectId,
      marketId: row.market_id,
      details: { contentId: content.id, storyboardRevision: latest.revision },
    });
    return content;
  });
}
