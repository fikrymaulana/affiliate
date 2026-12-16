import { describe, expect, it } from 'vitest';
import { combineSwitches, type SwitchRow } from '../src/index.js';

const row = (scope: SwitchRow['scope'], jobs: boolean, publishing: boolean): SwitchRow => ({
  scope,
  jobs_enabled: jobs,
  publishing_enabled: publishing,
});

describe('combineSwitches', () => {
  it('publishing is off without a global row', () => {
    expect(combineSwitches([])).toEqual({ jobsEnabled: true, publishingEnabled: false });
  });

  it('any disabled scope disables jobs', () => {
    expect(combineSwitches([row('global', true, true), row('market', false, true)]).jobsEnabled).toBe(
      false,
    );
  });

  it('publishing requires every applicable scope to allow it', () => {
    expect(
      combineSwitches([row('global', true, true), row('market', true, true), row('account', true, false)])
        .publishingEnabled,
    ).toBe(false);
    expect(combineSwitches([row('global', true, true), row('market', true, true)]).publishingEnabled).toBe(
      true,
    );
  });
});
