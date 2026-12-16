import { generateReport, monitorPublications } from '@autopilot/domain';
import { ProviderError } from '@autopilot/providers';
import type { RunDeps } from './registry.js';
import type { WorkflowContext } from './workflows.js';

/** Generates the report named in `input.reportId` (WF-01/02/06 reports and daily operations). */
export async function reportGeneration(
  deps: RunDeps,
  wf: WorkflowContext,
): Promise<Record<string, unknown>> {
  const reportId = (wf.run.input as { reportId?: string }).reportId;
  if (!reportId)
    throw new ProviderError('reports', 'invalid_request', 'The run has no input.reportId.');
  return generateReport(wf.ctx, reportId, { environmentMode: deps.publishing.environmentMode });
}

/** WF-04 backend half: raises exceptions for overdue, stuck or long-waiting publications. */
export function publicationMonitor(
  _deps: RunDeps,
  wf: WorkflowContext,
): Promise<Record<string, unknown>> {
  return monitorPublications(wf.ctx, wf.market);
}
