import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';
import { findRepoRoot } from '@autopilot/config';

const root = findRepoRoot();
const rules = parse(readFileSync(join(root, 'infra/monitoring/alerts.yml'), 'utf8')) as {
  groups: {
    name: string;
    rules: {
      alert: string;
      expr: string;
      labels: { severity: string };
      annotations: { runbook: string };
    }[];
  }[];
};
const exported =
  readFileSync(join(root, 'apps/api/src/metrics.ts'), 'utf8') +
  readFileSync(join(root, 'apps/api/src/routes/operations.ts'), 'utf8');
const runbook = readFileSync(join(root, 'docs/RUNBOOK.md'), 'utf8');
const anchors = new Set(
  [...runbook.matchAll(/^#+ (.+)$/gm)].map((m) =>
    (m[1] ?? '')
      .toLowerCase()
      .replace(/[^a-z0-9 -]/g, '')
      .trim()
      .replace(/ /g, '-'),
  ),
);

describe('alert rules', () => {
  const all = rules.groups.flatMap((g) => g.rules);

  it('reference only metrics the API exports', () => {
    for (const rule of all) {
      for (const [name] of rule.expr.matchAll(/autopilot_[a-z_]+/g)) {
        const base = name.replace(/_(bucket|sum|count)$/, '');
        expect(exported.includes(base), `${rule.alert}: ${name}`).toBe(true);
      }
    }
  });

  it('have a severity and a runbook section that exists', () => {
    expect(all.length).toBeGreaterThan(8);
    for (const rule of all) {
      expect(['warning', 'critical']).toContain(rule.labels.severity);
      const anchor = rule.annotations.runbook.split('#')[1] ?? '';
      expect(anchors.has(anchor), `${rule.alert}: docs/RUNBOOK.md#${anchor}`).toBe(true);
    }
  });
});
