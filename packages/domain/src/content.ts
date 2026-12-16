import type { z } from 'zod';
import type {
  COMPLIANCE_RELEVANT_FIELDS,
  AffiliateLinkInput,
  Campaign,
  CampaignInput,
  CampaignProductInput,
  CampaignUpdate,
  ContentInput,
  ContentPackage,
  ContentUpdate,
  MarketCode,
  Video,
} from '@autopilot/contracts';
import {
  keyset,
  sortKey,
  SqlFilter,
  toPage,
  withTransaction,
  type KeysetRow,
  type Page,
  type PageRequest,
  type Queryable,
} from '@autopilot/database';
import { recordAudit } from './audit.js';
import { assertVersion } from './markets.js';
import {
  compact,
  conflict,
  findMarket,
  invalid,
  iso,
  isoRequired,
  missingReference,
  nonEmpty,
  notFound,
  num,
  type DomainContext,
} from './shared.js';

// ---- campaigns -----------------------------------------------------------------------------

type CampaignStatus = Campaign['status'];

interface CampaignRow extends KeysetRow {
  market: MarketCode;
  market_id: string;
  name: string;
  objective: string | null;
  start_date: string | null;
  end_date: string | null;
  status: CampaignStatus;
  target_videos_per_day: string;
  scoring_model_version: string | null;
  version: number;
  created_at: Date;
}

const toCampaign = (r: CampaignRow): Campaign => ({
  id: r.id,
  market: r.market,
  name: r.name,
  objective: r.objective,
  startDate: r.start_date,
  endDate: r.end_date,
  status: r.status,
  targetVideosPerDay: Number(r.target_videos_per_day),
  scoringModelVersion: r.scoring_model_version,
  version: r.version,
  createdAt: isoRequired(r.created_at),
});

const CAMPAIGN_KEYSET = { sort: 'c.created_at', sortType: 'timestamptz', id: 'c.id' } as const;
const CAMPAIGN_SELECT = `SELECT c.*, m.code AS market, ${sortKey(CAMPAIGN_KEYSET)}
                           FROM campaigns c JOIN markets m ON m.id = c.market_id`;

/** Allowed campaign status transitions. Completed and cancelled are terminal. */
export const CAMPAIGN_TRANSITIONS: Record<CampaignStatus, readonly CampaignStatus[]> = {
  draft: ['active', 'cancelled'],
  active: ['paused', 'completed', 'cancelled'],
  paused: ['active', 'completed', 'cancelled'],
  completed: [],
  cancelled: [],
};

export async function listCampaigns(
  db: Queryable,
  query: { market?: MarketCode | undefined; status?: CampaignStatus | undefined },
  page: PageRequest,
): Promise<Page<Campaign>> {
  const filter = new SqlFilter()
    .whereIf(query.market, 'm.code = ?')
    .whereIf(query.status, 'c.status = ?');
  const tail = keyset(filter, page, CAMPAIGN_KEYSET);
  const { rows } = await db.query<CampaignRow>(
    `${CAMPAIGN_SELECT} ${filter.toSql()} ${tail}`,
    filter.params,
  );
  return toPage(rows, page, toCampaign);
}

async function getCampaignRow(db: Queryable, id: string, lock = false): Promise<CampaignRow> {
  const { rows } = await db.query<CampaignRow>(
    `${CAMPAIGN_SELECT} WHERE c.id = $1 ${lock ? 'FOR UPDATE OF c' : ''}`,
    [id],
  );
  if (!rows[0]) throw notFound('Campaign');
  return rows[0];
}

export async function getCampaign(db: Queryable, id: string): Promise<Campaign> {
  return toCampaign(await getCampaignRow(db, id));
}

export async function createCampaign(
  ctx: DomainContext,
  input: z.infer<typeof CampaignInput>,
): Promise<Campaign> {
  return withTransaction(ctx.pool, async (tx) => {
    const market = await findMarket(tx, input.market);
    const { rows } = await tx.query<{ id: string }>(
      `INSERT INTO campaigns (market_id, name, objective, start_date, end_date, target_videos_per_day, scoring_model_version)
       VALUES ($1, $2, $3, $4, $5, $6,
               COALESCE($7, (SELECT version FROM scoring_models WHERE is_active)))
       RETURNING id`,
      [
        market.id,
        input.name,
        input.objective ?? null,
        input.startDate ?? null,
        input.endDate ?? null,
        input.targetVideosPerDay,
        input.scoringModelVersion ?? null,
      ],
    );
    const id = (rows[0] as { id: string }).id;
    await recordAudit(tx, ctx, {
      action: 'campaign.created',
      resourceType: 'campaign',
      resourceId: id,
      marketId: market.id,
    });
    return getCampaign(tx, id);
  });
}

export async function updateCampaign(
  ctx: DomainContext,
  id: string,
  input: z.infer<typeof CampaignUpdate>,
): Promise<Campaign> {
  return withTransaction(ctx.pool, async (tx) => {
    const current = await getCampaignRow(tx, id, true);
    assertVersion(current.version, input.version, 'Campaign');
    if (CAMPAIGN_TRANSITIONS[current.status].length === 0) {
      throw conflict('CAMPAIGN_CLOSED', `A ${current.status} campaign cannot be changed.`);
    }
    if (input.status && input.status !== current.status) {
      if (!CAMPAIGN_TRANSITIONS[current.status].includes(input.status)) {
        throw conflict(
          'INVALID_TRANSITION',
          `Cannot change a campaign from ${current.status} to ${input.status}.`,
        );
      }
      if (input.status === 'active') {
        const { rows } = await tx.query<{ n: string }>(
          `SELECT count(*) AS n FROM campaign_products cp JOIN products p ON p.id = cp.product_id
            WHERE cp.campaign_id = $1 AND cp.status = 'selected'
              AND p.eligibility_status NOT IN ('ineligible', 'restricted')
              AND p.lifecycle_status NOT IN ('rejected', 'archived')`,
          [id],
        );
        if (Number(rows[0]?.n ?? 0) === 0) {
          throw conflict(
            'NO_ELIGIBLE_PRODUCTS',
            'A campaign needs at least one selected, eligible product to activate.',
          );
        }
      }
    }
    await tx.query(
      `UPDATE campaigns
          SET name = COALESCE($2, name), objective = COALESCE($3, objective),
              start_date = COALESCE($4, start_date), end_date = COALESCE($5, end_date),
              target_videos_per_day = COALESCE($6, target_videos_per_day), status = COALESCE($7, status)
        WHERE id = $1`,
      [
        id,
        input.name ?? null,
        input.objective ?? null,
        input.startDate ?? null,
        input.endDate ?? null,
        input.targetVideosPerDay ?? null,
        input.status ?? null,
      ],
    );
    await recordAudit(tx, ctx, {
      action:
        input.status && input.status !== current.status
          ? `campaign.${input.status}`
          : 'campaign.updated',
      resourceType: 'campaign',
      resourceId: id,
      marketId: current.market_id,
      details: { fromStatus: current.status, changes: { ...input, version: undefined } },
    });
    return getCampaign(tx, id);
  });
}

interface CampaignProductRow extends KeysetRow {
  campaign_id: string;
  product_id: string;
  product_score_id: string | null;
  status: 'proposed' | 'selected' | 'excluded' | 'retired';
  rationale: string;
  selected_by: string | null;
  version: number;
}

const toCampaignProduct = (r: CampaignProductRow) => ({
  id: r.id,
  campaignId: r.campaign_id,
  productId: r.product_id,
  productScoreId: r.product_score_id,
  status: r.status,
  rationale: r.rationale,
  selectedBy: r.selected_by,
  version: r.version,
});

export async function listCampaignProducts(db: Queryable, campaignId: string) {
  await getCampaignRow(db, campaignId);
  const { rows } = await db.query<CampaignProductRow>(
    'SELECT * FROM campaign_products WHERE campaign_id = $1 ORDER BY created_at, id',
    [campaignId],
  );
  return { items: rows.map(toCampaignProduct), nextCursor: null };
}

export async function upsertCampaignProduct(
  ctx: DomainContext,
  campaignId: string,
  input: z.infer<typeof CampaignProductInput>,
) {
  return withTransaction(ctx.pool, async (tx) => {
    const campaign = await getCampaignRow(tx, campaignId, true);
    if (CAMPAIGN_TRANSITIONS[campaign.status].length === 0) {
      throw conflict(
        'CAMPAIGN_CLOSED',
        `Products of a ${campaign.status} campaign cannot be changed.`,
      );
    }
    // The composite FKs reject a product or score from another market.
    const { rows } = await tx.query<CampaignProductRow>(
      `INSERT INTO campaign_products (campaign_id, product_id, market_id, product_score_id, status, rationale, selected_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (campaign_id, product_id) DO UPDATE
          SET status = EXCLUDED.status, rationale = EXCLUDED.rationale,
              product_score_id = COALESCE(EXCLUDED.product_score_id, campaign_products.product_score_id),
              selected_by = COALESCE(EXCLUDED.selected_by, campaign_products.selected_by)
       RETURNING *`,
      [
        campaignId,
        input.productId,
        campaign.market_id,
        input.productScoreId ?? null,
        input.status,
        input.rationale,
        input.status === 'selected' ? ctx.actor.name : null,
      ],
    );
    const row = rows[0] as CampaignProductRow;
    await recordAudit(tx, ctx, {
      action: `campaign.product_${input.status}`,
      resourceType: 'campaign',
      resourceId: campaignId,
      marketId: campaign.market_id,
      details: { productId: input.productId, rationale: input.rationale },
    });
    return toCampaignProduct(row);
  });
}

// ---- content -------------------------------------------------------------------------------

type ContentStatus = ContentPackage['status'];

interface ContentRow extends KeysetRow {
  product_id: string;
  campaign_id: string | null;
  affiliate_link_id: string | null;
  market: MarketCode;
  market_id: string;
  angle: ContentPackage['angle'];
  language: string;
  hook: string;
  opening_visual: string | null;
  script: string;
  target_duration_seconds: number | null;
  storyboard: NonNullable<ContentPackage['storyboard']>;
  voiceover_text: string | null;
  on_screen_text: string[];
  caption: string | null;
  hashtags: string[];
  cta: string | null;
  disclosure_text: string | null;
  claim_evidence: NonNullable<ContentPackage['claimEvidence']>;
  ai_disclosure: NonNullable<ContentPackage['aiDisclosure']> | Record<string, never>;
  status: ContentStatus;
  compliance_status: ContentPackage['complianceStatus'];
  generation_provider: string | null;
  model_version: string | null;
  prompt_version: string | null;
  approved_by: string | null;
  approved_at: Date | null;
  version: number;
  created_at: Date;
}

const toContent = (r: ContentRow): ContentPackage => ({
  id: r.id,
  productId: r.product_id,
  market: r.market,
  angle: r.angle,
  language: r.language,
  hook: r.hook,
  script: r.script,
  storyboard: r.storyboard,
  onScreenText: r.on_screen_text,
  hashtags: r.hashtags,
  claimEvidence: r.claim_evidence,
  ...compact({
    campaignId: r.campaign_id,
    affiliateLinkId: r.affiliate_link_id,
    openingVisual: r.opening_visual,
    targetDurationSeconds: r.target_duration_seconds,
    voiceoverText: r.voiceover_text,
    caption: r.caption,
    cta: r.cta,
    disclosureText: r.disclosure_text,
    aiDisclosure: nonEmpty(r.ai_disclosure) as ContentPackage['aiDisclosure'],
  }),
  status: r.status,
  complianceStatus: r.compliance_status,
  generationProvider: r.generation_provider,
  modelVersion: r.model_version,
  promptVersion: r.prompt_version,
  approvedBy: r.approved_by,
  approvedAt: iso(r.approved_at),
  version: r.version,
  createdAt: isoRequired(r.created_at),
});

const CONTENT_KEYSET = { sort: 'ci.created_at', sortType: 'timestamptz', id: 'ci.id' } as const;
const CONTENT_SELECT = `SELECT ci.*, m.code AS market, ${sortKey(CONTENT_KEYSET)}
                          FROM content_ideas ci JOIN markets m ON m.id = ci.market_id`;

export const CONTENT_TRANSITIONS: Record<ContentStatus, readonly ContentStatus[]> = {
  draft: ['approved', 'rejected', 'archived'],
  approved: ['rejected', 'archived'],
  in_production: ['archived'],
  ready: ['archived'],
  rejected: ['archived'],
  archived: [],
};

export async function listContent(
  db: Queryable,
  query: {
    market?: MarketCode | undefined;
    campaignId?: string | undefined;
    status?: ContentStatus | undefined;
    complianceStatus?: ContentPackage['complianceStatus'] | undefined;
  },
  page: PageRequest,
): Promise<Page<ContentPackage>> {
  const filter = new SqlFilter()
    .whereIf(query.market, 'm.code = ?')
    .whereIf(query.campaignId, 'ci.campaign_id = ?')
    .whereIf(query.status, 'ci.status = ?')
    .whereIf(query.complianceStatus, 'ci.compliance_status = ?');
  const tail = keyset(filter, page, CONTENT_KEYSET);
  const { rows } = await db.query<ContentRow>(
    `${CONTENT_SELECT} ${filter.toSql()} ${tail}`,
    filter.params,
  );
  return toPage(rows, page, toContent);
}

async function getContentRow(db: Queryable, id: string, lock = false): Promise<ContentRow> {
  const { rows } = await db.query<ContentRow>(
    `${CONTENT_SELECT} WHERE ci.id = $1 ${lock ? 'FOR UPDATE OF ci' : ''}`,
    [id],
  );
  if (!rows[0]) throw notFound('Content');
  return rows[0];
}

export async function getContent(db: Queryable, id: string): Promise<ContentPackage> {
  return toContent(await getContentRow(db, id));
}

export interface GenerationMeta {
  generationProvider: string;
  modelVersion: string;
  promptVersion: string;
}

export async function createContent(
  ctx: DomainContext,
  input: ContentInput,
  meta?: GenerationMeta,
): Promise<ContentPackage> {
  return withTransaction(ctx.pool, async (tx) => {
    const market = await findMarket(tx, input.market);
    const { rows: locale } = await tx.query<{ locale: string }>(
      'SELECT locale FROM markets WHERE id = $1',
      [market.id],
    );
    if (input.language !== locale[0]?.locale) {
      throw invalid(
        'LANGUAGE_MISMATCH',
        `Content for ${market.code} must be in ${locale[0]?.locale}.`,
      );
    }
    // Composite FKs reject a product, campaign or affiliate link from another market.
    const { rows } = await tx.query<{ id: string }>(
      `INSERT INTO content_ideas
         (product_id, campaign_id, affiliate_link_id, market_id, angle, language, hook, opening_visual, script,
          target_duration_seconds, storyboard, voiceover_text, on_screen_text, caption, hashtags, cta,
          disclosure_text, claim_evidence, ai_disclosure, generation_provider, model_version, prompt_version)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22)
       RETURNING id`,
      [
        input.productId,
        input.campaignId ?? null,
        input.affiliateLinkId ?? null,
        market.id,
        input.angle,
        input.language,
        input.hook,
        input.openingVisual ?? null,
        input.script,
        input.targetDurationSeconds ?? null,
        JSON.stringify(input.storyboard ?? []),
        input.voiceoverText ?? null,
        JSON.stringify(input.onScreenText ?? []),
        input.caption ?? null,
        input.hashtags ?? [],
        input.cta ?? null,
        input.disclosureText ?? null,
        JSON.stringify(input.claimEvidence ?? []),
        input.aiDisclosure ?? {},
        meta?.generationProvider ?? null,
        meta?.modelVersion ?? null,
        meta?.promptVersion ?? null,
      ],
    );
    const id = (rows[0] as { id: string }).id;
    await recordAudit(tx, ctx, {
      action: 'content.created',
      resourceType: 'content',
      resourceId: id,
      marketId: market.id,
    });
    return getContent(tx, id);
  });
}

const CONTENT_COLUMNS: Record<
  (typeof COMPLIANCE_RELEVANT_FIELDS)[number] | 'targetDurationSeconds',
  string
> = {
  hook: 'hook',
  openingVisual: 'opening_visual',
  script: 'script',
  targetDurationSeconds: 'target_duration_seconds',
  storyboard: 'storyboard',
  voiceoverText: 'voiceover_text',
  onScreenText: 'on_screen_text',
  caption: 'caption',
  hashtags: 'hashtags',
  cta: 'cta',
  disclosureText: 'disclosure_text',
  claimEvidence: 'claim_evidence',
  aiDisclosure: 'ai_disclosure',
  affiliateLinkId: 'affiliate_link_id',
};
const JSON_COLUMNS = new Set(['storyboard', 'on_screen_text', 'claim_evidence']);

/**
 * Edits and/or changes status. Any edit to compliance-relevant fields resets compliance to
 * `pending` and returns approved or in-production content to `draft`, so it must be re-approved.
 */
export async function updateContent(
  ctx: DomainContext,
  id: string,
  input: ContentUpdate,
): Promise<ContentPackage> {
  return withTransaction(ctx.pool, async (tx) => {
    const current = await getContentRow(tx, id, true);
    assertVersion(current.version, input.version, 'Content');
    if (current.status === 'archived')
      throw conflict('CONTENT_ARCHIVED', 'Archived content cannot be changed.');

    const sets: string[] = [];
    const params: unknown[] = [id];
    const edited: string[] = [];
    for (const [field, column] of Object.entries(CONTENT_COLUMNS)) {
      const value = input[field as keyof typeof CONTENT_COLUMNS];
      if (value === undefined) continue;
      params.push(JSON_COLUMNS.has(column) ? JSON.stringify(value) : value);
      sets.push(`${column} = $${params.length}`);
      edited.push(field);
    }

    let status: ContentStatus = current.status;
    if (edited.length > 0) {
      sets.push(`compliance_status = 'pending'`);
      if (status !== 'draft' && status !== 'rejected') status = 'draft';
    }
    if (input.status && input.status !== status) {
      if (!CONTENT_TRANSITIONS[status].includes(input.status)) {
        throw conflict(
          'INVALID_TRANSITION',
          `Cannot change content from ${status} to ${input.status}.`,
        );
      }
      status = input.status;
    }
    if (status !== current.status) {
      params.push(status);
      sets.push(`status = $${params.length}`);
      if (status === 'approved') {
        params.push(ctx.actor.name);
        sets.push(`approved_by = $${params.length}`, 'approved_at = now()');
      } else {
        sets.push('approved_by = NULL', 'approved_at = NULL');
      }
    }
    if (sets.length > 0)
      await tx.query(`UPDATE content_ideas SET ${sets.join(', ')} WHERE id = $1`, params);

    await recordAudit(tx, ctx, {
      action: status !== current.status ? `content.${status}` : 'content.edited',
      resourceType: 'content',
      resourceId: id,
      marketId: current.market_id,
      details: { fromStatus: current.status, toStatus: status, editedFields: edited },
    });
    return getContent(tx, id);
  });
}

// ---- compliance checks (read) ----------------------------------------------------------------

interface ComplianceCheckRow {
  id: string;
  content_idea_id: string;
  video_id: string | null;
  video_sha256: string | null;
  result: 'pass' | 'fail' | 'review';
  findings: {
    rule: string;
    result: 'pass' | 'fail' | 'review';
    message: string;
    policyVersion?: string;
  }[];
  policy_version: string;
  checked_at: Date;
}

export async function listComplianceChecks(db: Queryable, contentId: string) {
  await getContentRow(db, contentId);
  const { rows } = await db.query<ComplianceCheckRow>(
    'SELECT * FROM compliance_checks WHERE content_idea_id = $1 ORDER BY checked_at DESC, id DESC LIMIT 100',
    [contentId],
  );
  return {
    items: rows.map((r) => ({
      id: r.id,
      contentId: r.content_idea_id,
      videoId: r.video_id,
      videoSha256: r.video_sha256,
      result: r.result,
      findings: r.findings,
      policyVersion: r.policy_version,
      checkedAt: isoRequired(r.checked_at),
    })),
    nextCursor: null,
  };
}

// ---- videos (read) ---------------------------------------------------------------------------

interface VideoRow extends KeysetRow {
  content_idea_id: string;
  market: MarketCode;
  render_status: Video['renderStatus'];
  storage_key: string | null;
  mime_type: string | null;
  duration_seconds: number | null;
  width: number | null;
  height: number | null;
  size_bytes: string | null;
  sha256: string | null;
  validation_report: Record<string, unknown>;
  provenance: Record<string, unknown>;
  created_at: Date;
}

const toVideo = (r: VideoRow): Video => ({
  id: r.id,
  contentId: r.content_idea_id,
  market: r.market,
  renderStatus: r.render_status,
  storageKey: r.storage_key,
  mimeType: r.mime_type,
  durationSeconds: r.duration_seconds,
  width: r.width,
  height: r.height,
  sizeBytes: num(r.size_bytes),
  sha256: r.sha256,
  validationReport: r.validation_report,
  provenance: r.provenance,
  createdAt: isoRequired(r.created_at),
});

const VIDEO_KEYSET = { sort: 'v.created_at', sortType: 'timestamptz', id: 'v.id' } as const;
const VIDEO_SELECT = `SELECT v.*, m.code AS market, ${sortKey(VIDEO_KEYSET)} FROM videos v JOIN markets m ON m.id = v.market_id`;

export async function listVideos(
  db: Queryable,
  query: {
    market?: MarketCode | undefined;
    contentId?: string | undefined;
    renderStatus?: Video['renderStatus'] | undefined;
  },
  page: PageRequest,
): Promise<Page<Video>> {
  const filter = new SqlFilter()
    .whereIf(query.market, 'm.code = ?')
    .whereIf(query.contentId, 'v.content_idea_id = ?')
    .whereIf(query.renderStatus, 'v.render_status = ?');
  const tail = keyset(filter, page, VIDEO_KEYSET);
  const { rows } = await db.query<VideoRow>(
    `${VIDEO_SELECT} ${filter.toSql()} ${tail}`,
    filter.params,
  );
  return toPage(rows, page, toVideo);
}

export async function getVideo(db: Queryable, id: string): Promise<Video> {
  const { rows } = await db.query<VideoRow>(`${VIDEO_SELECT} WHERE v.id = $1`, [id]);
  if (!rows[0]) throw notFound('Video');
  return toVideo(rows[0]);
}

// ---- affiliate links -------------------------------------------------------------------------

interface LinkRow extends KeysetRow {
  product_id: string;
  account_id: string;
  market: MarketCode;
  provider: string;
  url: string;
  external_link_id: string | null;
  tracking_code: string | null;
  status: 'active' | 'expired' | 'revoked';
  expires_at: Date | null;
  created_at: Date;
}

const toLink = (r: LinkRow) => ({
  id: r.id,
  productId: r.product_id,
  accountId: r.account_id,
  market: r.market,
  provider: r.provider,
  url: r.url,
  externalLinkId: r.external_link_id,
  trackingCode: r.tracking_code,
  status: r.status,
  expiresAt: iso(r.expires_at),
  createdAt: isoRequired(r.created_at),
});

const LINK_KEYSET = { sort: 'l.created_at', sortType: 'timestamptz', id: 'l.id' } as const;
const LINK_SELECT = `SELECT l.*, m.code AS market, ${sortKey(LINK_KEYSET)} FROM affiliate_links l JOIN markets m ON m.id = l.market_id`;

export async function listAffiliateLinks(
  db: Queryable,
  query: {
    market?: MarketCode | undefined;
    accountId?: string | undefined;
    productId?: string | undefined;
  },
  page: PageRequest,
) {
  const filter = new SqlFilter()
    .whereIf(query.market, 'm.code = ?')
    .whereIf(query.accountId, 'l.account_id = ?')
    .whereIf(query.productId, 'l.product_id = ?');
  const tail = keyset(filter, page, LINK_KEYSET);
  const { rows } = await db.query<LinkRow>(
    `${LINK_SELECT} ${filter.toSql()} ${tail}`,
    filter.params,
  );
  return toPage(rows, page, toLink);
}

/** Registers a link the owner obtained officially. Product and account must share a market. */
export async function registerAffiliateLink(
  ctx: DomainContext,
  input: z.infer<typeof AffiliateLinkInput>,
) {
  return withTransaction(ctx.pool, async (tx) => {
    const { rows: product } = await tx.query<{ market_id: string }>(
      'SELECT market_id FROM products WHERE id = $1',
      [input.productId],
    );
    if (!product[0]) throw missingReference('Product');
    const { rows: account } = await tx.query<{ market_id: string }>(
      'SELECT market_id FROM accounts WHERE id = $1',
      [input.accountId],
    );
    if (!account[0]) throw missingReference('Account');
    if (account[0].market_id !== product[0].market_id) {
      throw invalid('MARKET_MISMATCH', 'The product and the account belong to different markets.');
    }
    const { rows } = await tx.query<{ id: string }>(
      `INSERT INTO affiliate_links (product_id, account_id, market_id, provider, external_link_id, url, tracking_code, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
      [
        input.productId,
        input.accountId,
        product[0].market_id,
        input.provider,
        input.externalLinkId ?? null,
        input.url,
        input.trackingCode ?? null,
        input.expiresAt ?? null,
      ],
    );
    const id = (rows[0] as { id: string }).id;
    await recordAudit(tx, ctx, {
      action: 'affiliate_link.registered',
      resourceType: 'affiliate_link',
      resourceId: id,
      marketId: product[0].market_id,
      details: { productId: input.productId, accountId: input.accountId, provider: input.provider },
    });
    const { rows: created } = await tx.query<LinkRow>(`${LINK_SELECT} WHERE l.id = $1`, [id]);
    return toLink(created[0] as LinkRow);
  });
}
