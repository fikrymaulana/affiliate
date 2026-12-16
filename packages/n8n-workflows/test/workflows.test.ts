import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Script } from 'node:vm';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';
import { findRepoRoot } from '@autopilot/config';
import {
  buildWorkflows,
  ERROR_WORKFLOW_ID,
  MARKETS,
  serialize,
  type N8nNode,
} from '../src/index.js';

const root = findRepoRoot();
const dir = join(root, 'n8n', 'workflows');
const workflows = buildWorkflows();
const all = Object.entries(workflows);

const spec = parse(readFileSync(join(root, 'openapi/openapi.yaml'), 'utf8')) as {
  paths: Record<string, Record<string, { 'x-roles'?: string[] }>>;
};
/** `/reports/{reportId}/links` and `/reports/{{ expr }}/links` both normalize to `/reports/{}/links`. */
const normalize = (path: string) =>
  path.split('?')[0]?.replace(/\{\{.*?\}\}|\{[^}]+\}/g, '{}') ?? path;
const automationOps = new Set(
  Object.entries(spec.paths).flatMap(([path, item]) =>
    Object.entries(item)
      .filter(([, op]) => op['x-roles']?.includes('automation'))
      .map(([method]) => `${method.toUpperCase()} ${normalize(path)}`),
  ),
);

const httpNodes = all.flatMap(([file, wf]) =>
  wf.nodes.filter((n) => n.type === 'n8n-nodes-base.httpRequest').map((n) => ({ file, node: n })),
);
const param = (node: N8nNode, key: string) => node.parameters[key] as string;

describe('n8n workflow exports', () => {
  it('are committed exactly as generated (run `pnpm n8n:build`)', () => {
    expect(
      readdirSync(dir)
        .filter((f) => f.endsWith('.json'))
        .sort(),
    ).toEqual(Object.keys(workflows).sort());
    for (const [file, wf] of all)
      expect(readFileSync(join(dir, file), 'utf8'), file).toBe(serialize(wf));
  });

  it('are inactive, route errors to WF-00 and run in the market time zone', () => {
    for (const [file, wf] of all) {
      expect(wf.active, file).toBe(false);
      if (wf.id === ERROR_WORKFLOW_ID) continue;
      expect(wf.settings.errorWorkflow, file).toBe(ERROR_WORKFLOW_ID);
      const market = MARKETS.find((m) => wf.name.endsWith(`(${m.code})`));
      expect(wf.settings.timezone, file).toBe(market?.timezone ?? 'UTC');
    }
    expect(new Set(all.map(([, wf]) => wf.id)).size).toBe(all.length);
  });

  it('call only spec operations open to the automation role, with an idempotency key on every write', () => {
    expect(httpNodes.length).toBeGreaterThan(20);
    for (const { file, node } of httpNodes) {
      const url = param(node, 'url');
      expect(url.startsWith('={{ $env.AUTOPILOT_API_BASE_URL }}/v1/'), `${file} ${node.name}`).toBe(
        true,
      );
      const path = url.replace('={{ $env.AUTOPILOT_API_BASE_URL }}/v1', '');
      const method = param(node, 'method');
      expect(
        automationOps.has(`${method} ${normalize(path)}`),
        `${file} ${node.name}: ${method} ${path}`,
      ).toBe(true);
      expect(node.credentials, node.name).toEqual({
        httpHeaderAuth: { id: 'autopilot-api-key', name: 'Autopilot API (automation key)' },
      });
      if (method !== 'GET') {
        const headers =
          (node.parameters.headerParameters as { parameters: { name: string }[] } | undefined)
            ?.parameters ?? [];
        expect(
          headers.map((h) => h.name),
          `${file} ${node.name}`,
        ).toContain('Idempotency-Key');
      }
    }
  });

  it('never execute publications, call TikTok or contain a secret', () => {
    for (const [file, wf] of all) {
      const text = serialize(wf);
      expect(text, file).not.toMatch(/\/execute|\/reconcile|creator-action/);
      expect(text, file).not.toMatch(/tiktok\.com|tiktokapis|open-api\.tiktok/i);
      expect(text, file).not.toMatch(/aak_[0-9a-f]{12}_|\b\d{6,}:[A-Za-z0-9_-]{30,}\b|Bearer /);
    }
  });

  it('connect only existing nodes, reachable from the trigger', () => {
    for (const [file, wf] of all) {
      const names = new Set(wf.nodes.map((n) => n.name));
      const targets = Object.values(wf.connections).flatMap((c) =>
        c.main.flat().map((t) => t.node),
      );
      for (const name of [...Object.keys(wf.connections), ...targets])
        expect(names.has(name), `${file}: ${name}`).toBe(true);
      const trigger = wf.nodes.find(
        (n) => n.type.endsWith('Trigger') || n.type.endsWith('errorTrigger'),
      );
      const seen = new Set<string>([trigger?.name ?? '']);
      const queue = [trigger?.name ?? ''];
      while (queue.length) {
        for (const t of wf.connections[queue.shift() as string]?.main.flat() ?? []) {
          if (seen.has(t.node)) continue;
          seen.add(t.node);
          queue.push(t.node);
        }
      }
      const unreachable = wf.nodes.filter(
        (n) => n.type !== 'n8n-nodes-base.stickyNote' && !seen.has(n.name),
      );
      expect(
        unreachable.map((n) => n.name),
        file,
      ).toEqual([]);
    }
  });

  it('contain Code nodes that compile', () => {
    // Compiled, never run: n8n wraps Code node source in an async function with these globals.
    const params = ['$input', '$', 'DateTime', '$runIndex', '$workflow', '$getWorkflowStaticData'];
    for (const [file, wf] of all) {
      for (const node of wf.nodes.filter((n) => n.type === 'n8n-nodes-base.code')) {
        const source = `(async function (${params.join(', ')}) {\n${param(node, 'jsCode')}\n})`;
        expect(() => new Script(source), `${file} ${node.name}`).not.toThrow();
      }
    }
  });

  it('poll with bounded retries and loop back to the wait', () => {
    for (const [file, wf] of all) {
      for (const check of wf.nodes.filter(
        (n) => n.name.startsWith('Is ') && n.name.endsWith(' done?'),
      )) {
        expect(param(check, 'jsCode'), `${file} ${check.name}`).toMatch(/\$runIndex >= \d+/);
        const label = check.name.slice(3, -6);
        expect(wf.connections[`${label} done`]?.main[1], file).toEqual([
          { node: `Wait for ${label}`, type: 'main', index: 0 },
        ]);
      }
    }
  });
});
