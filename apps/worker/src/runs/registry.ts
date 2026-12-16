import {
  complianceCheck,
  contentGeneration,
  contentProduction,
  contentRender,
  type ContentDeps,
} from './content-workflows.js';
import { WORKFLOWS, type WorkflowContext } from './workflows.js';

/** Everything a run may need: database, providers, blob storage and media tools. */
export type RunDeps = ContentDeps;

type Workflow = (deps: RunDeps, wf: WorkflowContext) => Promise<Record<string, unknown>>;

/** Every workflow the worker executes, by `agent_runs.workflow_name`. */
export const ALL_WORKFLOWS: Record<string, Workflow> = {
  ...WORKFLOWS,
  'content-generation': contentGeneration,
  'content-render': contentRender,
  'compliance-check': complianceCheck,
  'content-production': contentProduction,
};
