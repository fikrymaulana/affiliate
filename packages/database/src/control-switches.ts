import type { Queryable } from './sql.js';

export interface SwitchRow {
  scope: 'global' | 'market' | 'account';
  jobs_enabled: boolean;
  publishing_enabled: boolean;
}

export interface EffectiveSwitches {
  jobsEnabled: boolean;
  publishingEnabled: boolean;
}

/**
 * Combines the switches that apply to a scope. Any `false` wins. Jobs default to enabled where
 * no row exists below global; publishing requires an explicit global row and defaults to off.
 */
export function combineSwitches(rows: SwitchRow[]): EffectiveSwitches {
  const hasGlobal = rows.some((row) => row.scope === 'global');
  return {
    jobsEnabled: rows.every((row) => row.jobs_enabled),
    publishingEnabled: hasGlobal && rows.every((row) => row.publishing_enabled),
  };
}

export interface SwitchScope {
  marketId?: string;
  accountId?: string;
}

export async function getEffectiveSwitches(
  db: Queryable,
  scope: SwitchScope = {},
): Promise<EffectiveSwitches> {
  const { rows } = await db.query<SwitchRow>(
    `SELECT scope, jobs_enabled, publishing_enabled
       FROM control_switches
      WHERE scope = 'global'
         OR (scope = 'market' AND market_id = $1)
         OR (scope = 'account' AND account_id = $2)`,
    [scope.marketId ?? null, scope.accountId ?? null],
  );
  return combineSwitches(rows);
}
