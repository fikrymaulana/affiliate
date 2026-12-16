import { mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { findRepoRoot } from '@autopilot/config';
import { buildWorkflows, serialize } from './index.js';

// Regenerates n8n/workflows from src/workflows.ts. Exports not generated any more are removed.
const dir = join(findRepoRoot(), 'n8n', 'workflows');
mkdirSync(dir, { recursive: true });
const workflows = buildWorkflows();
for (const file of readdirSync(dir)) {
  if (file.endsWith('.json') && !(file in workflows)) rmSync(join(dir, file));
}
for (const [file, workflow] of Object.entries(workflows))
  writeFileSync(join(dir, file), serialize(workflow));
process.stdout.write(`wrote ${Object.keys(workflows).length} workflow exports to ${dir}\n`);
