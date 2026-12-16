import { describe, expect, it } from 'vitest';
import { jobScope } from '../src/guarded-worker.js';

describe('jobScope', () => {
  it('extracts market and account IDs', () => {
    expect(jobScope({ marketId: 'm', accountId: 'a', other: 1 })).toEqual({
      marketId: 'm',
      accountId: 'a',
    });
  });

  it.each([null, undefined, 'x', 1, { marketId: 5 }])(
    'falls back to global scope for %j',
    (data) => {
      expect(jobScope(data)).toEqual({});
    },
  );
});
