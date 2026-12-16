import {
  complianceCheck,
  contentGeneration,
  contentProduction,
  contentRender,
  type ContentDeps,
} from './content-workflows.js';
import {
  analyticsIngestion,
  publicationExecute,
  publicationReconcile,
  type PublishingDeps,
} from './publishing-workflows.js';
import { publicationMonitor, reportGeneration } from './operator-workflows.js';
import { creativeGeneration, type CreativeDeps } from './creative-workflows.js';
import { WORKFLOWS, type WorkflowContext } from './workflows.js';

/** Everything a run may need: database, providers, storage, media tools and publishing settings. */
export type RunDeps = ContentDeps & PublishingDeps & CreativeDeps;

type Workflow = (deps: RunDeps, wf: WorkflowContext) => Promise<Record<string, unknown>>;

/** Every workflow the worker executes, by `agent_runs.workflow_name`. */
export const ALL_WORKFLOWS: Record<string, Workflow> = {
  ...WORKFLOWS,
  'content-generation': contentGeneration,
  'content-render': contentRender,
  'compliance-check': complianceCheck,
  'content-production': contentProduction,
  'publication-execute': publicationExecute,
  'publication-reconcile': publicationReconcile,
  'analytics-ingestion': analyticsIngestion,
  'publication-monitor': publicationMonitor,
  'report-generation': reportGeneration,
  'optimization-report': reportGeneration,
  'creative-generation': creativeGeneration,
};
