import type { z } from 'zod';
import type {
  Account,
  AccountInput,
  AccountUpdate,
  Capability,
  ControlSwitch,
  ControlSwitchInput,
  Market,
  MarketCode,
  MarketUpdate,
  Niche,
  NicheInput,
  NicheUpdate,
  PublishingModeChange,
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
import {
  conflict,
  findMarket,
  invalid,
  iso,
  isoRequired,
  missingReference,
  notFound,
  type DomainContext,
} from './shared.js';

// ---- markets -------------------------------------------------------------------------------

interface MarketRow {
  id: string;
  code: MarketCode;
  name: string;
  currency: string;
  locale: string;
  timezone: string;
  is_active: boolean;
  freshness_hours: number;
}

const toMarket = (r: MarketRow): Market => ({
  id: r.id,
  code: r.code,
  name: r.name,
  currency: r.currency,
  locale: r.locale,
  timezone: r.timezone,
  isActive: r.is_active,
  freshnessHours: r.freshness_hours,
});

export async function listMarkets(db: Queryable): Promise<Page<Market>> {
  const { rows } = await db.query<MarketRow>('SELECT * FROM markets ORDER BY code');
  return { items: rows.map(toMarket), nextCursor: null };
}

export async function updateMarket(
  ctx: DomainContext,
  code: MarketCode,
  input: z.infer<typeof MarketUpdate>,
): Promise<Market> {
  return withTransaction(ctx.pool, async (tx) => {
    const { rows } = await tx.query<MarketRow>(
      `UPDATE markets
          SET is_active = COALESCE($2, is_active), timezone = COALESCE($3, timezone),
              freshness_hours = COALESCE($4, freshness_hours)
        WHERE code = $1 RETURNING *`,
      [code, input.isActive ?? null, input.timezone ?? null, input.freshnessHours ?? null],
    );
    const row = rows[0];
    if (!row) throw notFound(`Market ${code}`);
    await recordAudit(tx, ctx, {
      action: 'market.updated',
      resourceType: 'market',
      resourceId: row.id,
      marketId: row.id,
      details: { changes: input },
    });
    return toMarket(row);
  });
}

// ---- accounts ------------------------------------------------------------------------------

interface AccountRow extends KeysetRow {
  market: MarketCode;
  market_id: string;
  platform: string;
  external_account_id: string | null;
  display_name: string | null;
  account_type: string | null;
  timezone: string;
  authorization_status: Account['authorizationStatus'];
  publishing_mode: Account['publishingMode'];
  last_verified_at: Date | null;
  version: number;
}

const ACCOUNT_KEYSET = { sort: 'a.created_at', sortType: 'timestamptz', id: 'a.id' } as const;
const ACCOUNT_SELECT = `SELECT a.*, m.code AS market, ${sortKey(ACCOUNT_KEYSET)}
                          FROM accounts a JOIN markets m ON m.id = a.market_id`;

const toAccount = (r: AccountRow): Account => ({
  id: r.id,
  market: r.market,
  platform: r.platform,
  externalAccountId: r.external_account_id,
  displayName: r.display_name,
  accountType: r.account_type,
  timezone: r.timezone,
  authorizationStatus: r.authorization_status,
  publishingMode: r.publishing_mode,
  lastVerifiedAt: iso(r.last_verified_at),
  version: r.version,
});

export async function listAccounts(
  db: Queryable,
  query: { market?: MarketCode | undefined },
  page: PageRequest,
): Promise<Page<Account>> {
  const filter = new SqlFilter().whereIf(query.market, 'm.code = ?');
  const tail = keyset(filter, page, ACCOUNT_KEYSET);
  const { rows } = await db.query<AccountRow>(
    `${ACCOUNT_SELECT} ${filter.toSql()} ${tail}`,
    filter.params,
  );
  return toPage(rows, page, toAccount);
}

async function getAccountRow(db: Queryable, id: string, lock = false): Promise<AccountRow> {
  const { rows } = await db.query<AccountRow>(
    `${ACCOUNT_SELECT} WHERE a.id = $1 ${lock ? 'FOR UPDATE OF a' : ''}`,
    [id],
  );
  if (!rows[0]) throw notFound('Account');
  return rows[0];
}

export async function getAccount(db: Queryable, id: string): Promise<Account> {
  return toAccount(await getAccountRow(db, id));
}

export async function createAccount(
  ctx: DomainContext,
  input: z.infer<typeof AccountInput>,
): Promise<Account> {
  return withTransaction(ctx.pool, async (tx) => {
    const market = await findMarket(tx, input.market);
    const { rows } = await tx.query<{ id: string }>(
      `INSERT INTO accounts (market_id, platform, display_name, account_type, timezone)
       VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [
        market.id,
        input.platform,
        input.displayName ?? null,
        input.accountType ?? null,
        input.timezone,
      ],
    );
    const id = (rows[0] as { id: string }).id;
    await recordAudit(tx, ctx, {
      action: 'account.created',
      resourceType: 'account',
      resourceId: id,
      marketId: market.id,
      details: { platform: input.platform, timezone: input.timezone },
    });
    return getAccount(tx, id);
  });
}

function assertVersion(current: number, expected: number, resource: string): void {
  if (current !== expected) {
    throw conflict(
      'VERSION_CONFLICT',
      `${resource} was modified by someone else; reload and retry.`,
      {
        currentVersion: current,
      },
    );
  }
}

export async function updateAccount(
  ctx: DomainContext,
  id: string,
  input: z.infer<typeof AccountUpdate>,
): Promise<Account> {
  return withTransaction(ctx.pool, async (tx) => {
    const current = await getAccountRow(tx, id, true);
    assertVersion(current.version, input.version, 'Account');
    await tx.query(
      `UPDATE accounts SET display_name = COALESCE($2, display_name), timezone = COALESCE($3, timezone)
        WHERE id = $1`,
      [id, input.displayName ?? null, input.timezone ?? null],
    );
    await recordAudit(tx, ctx, {
      action: 'account.updated',
      resourceType: 'account',
      resourceId: id,
      marketId: current.market_id,
      details: { changes: { displayName: input.displayName, timezone: input.timezone } },
    });
    return getAccount(tx, id);
  });
}

/**
 * Records the owner's intended publishing mode. It does not enable publishing by itself: the
 * effective mode is still limited by PUBLISH_MODE, control switches and verified capabilities.
 */
export async function setPublishingMode(
  ctx: DomainContext,
  id: string,
  input: z.infer<typeof PublishingModeChange>,
): Promise<Account> {
  if (input.mode === 'direct' && !input.confirmDirect) {
    throw invalid('DIRECT_MODE_NOT_CONFIRMED', 'Setting direct mode requires confirmDirect: true.');
  }
  return withTransaction(ctx.pool, async (tx) => {
    const current = await getAccountRow(tx, id, true);
    assertVersion(current.version, input.version, 'Account');
    await tx.query('UPDATE accounts SET publishing_mode = $2 WHERE id = $1', [id, input.mode]);
    await recordAudit(tx, ctx, {
      action: 'account.publishing_mode_changed',
      resourceType: 'account',
      resourceId: id,
      marketId: current.market_id,
      details: { from: current.publishing_mode, to: input.mode, reason: input.reason },
    });
    return getAccount(tx, id);
  });
}

// ---- niches --------------------------------------------------------------------------------

interface NicheRow {
  id: string;
  name: string;
  description: string | null;
  rationale: string | null;
  policy_risk: Niche['policyRisk'];
  policy_notes: string | null;
  status: Niche['status'];
  proposed_by: string;
}

const toNiche = (r: NicheRow): Niche => ({
  id: r.id,
  name: r.name,
  description: r.description,
  rationale: r.rationale,
  policyRisk: r.policy_risk,
  policyNotes: r.policy_notes,
  status: r.status,
  proposedBy: r.proposed_by,
});

/** Niches are a small taxonomy; returned in one page ordered by name. */
export async function listNiches(
  db: Queryable,
  query: { status?: Niche['status'] | undefined },
): Promise<Page<Niche>> {
  const filter = new SqlFilter().whereIf(query.status, 'status = ?');
  const { rows } = await db.query<NicheRow>(
    `SELECT * FROM niches ${filter.toSql()} ORDER BY name`,
    filter.params,
  );
  return { items: rows.map(toNiche), nextCursor: null };
}

export async function createNiche(
  ctx: DomainContext,
  input: z.infer<typeof NicheInput>,
): Promise<Niche> {
  return withTransaction(ctx.pool, async (tx) => {
    const { rows } = await tx.query<NicheRow>(
      `INSERT INTO niches (name, description, rationale, policy_risk, policy_notes, proposed_by)
       VALUES ($1, $2, $3, COALESCE($4, 'normal'), $5, $6) RETURNING *`,
      [
        input.name,
        input.description ?? null,
        input.rationale,
        input.policyRisk ?? null,
        input.policyNotes ?? null,
        ctx.actor.name,
      ],
    );
    const row = rows[0] as NicheRow;
    await recordAudit(tx, ctx, {
      action: 'niche.created',
      resourceType: 'niche',
      resourceId: row.id,
    });
    return toNiche(row);
  });
}

export async function updateNiche(
  ctx: DomainContext,
  id: string,
  input: z.infer<typeof NicheUpdate>,
): Promise<Niche> {
  return withTransaction(ctx.pool, async (tx) => {
    const { rows } = await tx.query<NicheRow>(
      `UPDATE niches
          SET status = COALESCE($2, status), policy_risk = COALESCE($3, policy_risk),
              policy_notes = COALESCE($4, policy_notes), description = COALESCE($5, description)
        WHERE id = $1 RETURNING *`,
      [
        id,
        input.status ?? null,
        input.policyRisk ?? null,
        input.policyNotes ?? null,
        input.description ?? null,
      ],
    );
    const row = rows[0];
    if (!row) throw notFound('Niche');
    await recordAudit(tx, ctx, {
      action: 'niche.updated',
      resourceType: 'niche',
      resourceId: id,
      details: { changes: input },
    });
    return toNiche(row);
  });
}

// ---- capabilities --------------------------------------------------------------------------

interface CapabilityRow {
  provider: string;
  capability: string;
  status: Capability['status'];
  market: MarketCode | null;
  account_id: string | null;
  evidence_url: string | null;
  notes: string | null;
  checked_at: Date;
}

export async function listCapabilities(
  db: Queryable,
  query: {
    market?: MarketCode | undefined;
    accountId?: string | undefined;
    provider?: string | undefined;
  },
): Promise<Page<Capability>> {
  const filter = new SqlFilter()
    .whereIf(query.market, 'm.code = ?')
    .whereIf(query.accountId, 'c.account_id = ?')
    .whereIf(query.provider, 'c.provider = ?');
  const { rows } = await db.query<CapabilityRow>(
    `SELECT c.*, m.code AS market FROM provider_capabilities c LEFT JOIN markets m ON m.id = c.market_id
      ${filter.toSql()} ORDER BY c.provider, c.capability, m.code NULLS FIRST`,
    filter.params,
  );
  return {
    items: rows.map((r) => ({
      provider: r.provider,
      capability: r.capability,
      status: r.status,
      market: r.market,
      accountId: r.account_id,
      evidenceUrl: r.evidence_url,
      notes: r.notes,
      checkedAt: isoRequired(r.checked_at),
      isMock: r.provider === 'mock',
    })),
    nextCursor: null,
  };
}

// ---- control switches ----------------------------------------------------------------------

interface SwitchRow {
  id: string;
  scope: ControlSwitch['scope'];
  market: MarketCode | null;
  account_id: string | null;
  jobs_enabled: boolean;
  publishing_enabled: boolean;
  reason: string | null;
  updated_by: string | null;
  version: number;
  updated_at: Date;
}

const toSwitch = (r: SwitchRow): ControlSwitch => ({
  id: r.id,
  scope: r.scope,
  market: r.market,
  accountId: r.account_id,
  jobsEnabled: r.jobs_enabled,
  publishingEnabled: r.publishing_enabled,
  reason: r.reason,
  updatedBy: r.updated_by,
  version: r.version,
  updatedAt: isoRequired(r.updated_at),
});

const SWITCH_SELECT = `SELECT s.*, m.code AS market FROM control_switches s LEFT JOIN markets m ON m.id = s.market_id`;

export async function listControls(db: Queryable): Promise<Page<ControlSwitch>> {
  const { rows } = await db.query<SwitchRow>(
    `${SWITCH_SELECT} ORDER BY array_position(ARRAY['global','market','account'], s.scope::text), m.code, s.account_id`,
  );
  return { items: rows.map(toSwitch), nextCursor: null };
}

/** Creates or updates the switch for one scope. Existing switches require the current version. */
export async function setControl(
  ctx: DomainContext,
  input: z.infer<typeof ControlSwitchInput>,
): Promise<ControlSwitch> {
  return withTransaction(ctx.pool, async (tx) => {
    let marketId: string | null = null;
    let accountId: string | null = null;
    if (input.scope === 'market' && input.market)
      marketId = (await findMarket(tx, input.market)).id;
    if (input.scope === 'account' && input.accountId) {
      const { rows: found } = await tx.query<AccountRow>(`${ACCOUNT_SELECT} WHERE a.id = $1`, [
        input.accountId,
      ]);
      const account = found[0];
      if (!account) throw missingReference('Account');
      if (input.market && input.market !== account.market) {
        throw invalid('MARKET_MISMATCH', 'The account does not belong to the given market.');
      }
      marketId = account.market_id;
      accountId = account.id;
    }

    const { rows: existing } = await tx.query<SwitchRow>(
      `${SWITCH_SELECT} WHERE s.scope = $1 AND s.market_id IS NOT DISTINCT FROM $2
                          AND s.account_id IS NOT DISTINCT FROM $3 FOR UPDATE OF s`,
      [input.scope, marketId, accountId],
    );
    const before = existing[0];
    if (before) {
      if (input.version === undefined) {
        throw invalid(
          'VERSION_REQUIRED',
          'Updating an existing switch requires its current version.',
        );
      }
      assertVersion(before.version, input.version, 'Control switch');
    }

    const { rows } = await tx.query<{ id: string }>(
      before
        ? `UPDATE control_switches
              SET jobs_enabled = COALESCE($2, jobs_enabled),
                  publishing_enabled = COALESCE($3, publishing_enabled),
                  reason = $4, updated_by = $5
            WHERE id = $1 RETURNING id`
        : `INSERT INTO control_switches (scope, market_id, account_id, jobs_enabled, publishing_enabled, reason, updated_by)
           VALUES ($1, $6, $7, COALESCE($2, TRUE), COALESCE($3, FALSE), $4, $5) RETURNING id`,
      before
        ? [
            before.id,
            input.jobsEnabled ?? null,
            input.publishingEnabled ?? null,
            input.reason,
            ctx.actor.name,
          ]
        : [
            input.scope,
            input.jobsEnabled ?? null,
            input.publishingEnabled ?? null,
            input.reason,
            ctx.actor.name,
            marketId,
            accountId,
          ],
    );
    const id = (rows[0] as { id: string }).id;
    const { rows: after } = await tx.query<SwitchRow>(`${SWITCH_SELECT} WHERE s.id = $1`, [id]);
    const result = after[0] as SwitchRow;
    await recordAudit(tx, ctx, {
      action: 'control_switch.changed',
      resourceType: 'control_switch',
      resourceId: id,
      marketId,
      details: {
        scope: input.scope,
        accountId,
        reason: input.reason,
        before: before
          ? { jobsEnabled: before.jobs_enabled, publishingEnabled: before.publishing_enabled }
          : null,
        after: { jobsEnabled: result.jobs_enabled, publishingEnabled: result.publishing_enabled },
      },
    });
    return toSwitch(result);
  });
}

export { assertVersion };
