import { runCreativeGeneration, type CreativeGenerationRequest } from '@autopilot/domain';
import { ProviderError } from '@autopilot/providers';
import type { WorkflowContext, WorkflowDeps } from './workflows.js';

export interface CreativeDeps extends WorkflowDeps {
  /** Monthly cap on metered AI writing, in USD (AI_MONTHLY_BUDGET_USD). */
  aiMonthlyBudgetUsd: number;
}

/** Writes concepts, a storyboard or one scene for a Creative Studio project. */
export async function creativeGeneration(
  deps: CreativeDeps,
  wf: WorkflowContext,
): Promise<Record<string, unknown>> {
  const input = wf.run.input as Partial<CreativeGenerationRequest> & { projectId?: string };
  if (!input.projectId || !input.step)
    throw new ProviderError(
      'creative',
      'invalid_request',
      'creative-generation requires projectId and step',
    );
  const writer = deps.providers.creative[0];
  if (!writer)
    throw new ProviderError(
      'creative',
      'not_supported',
      'No creative writer is configured. Set ANTHROPIC_API_KEY for the worker.',
    );
  return runCreativeGeneration(wf.ctx, writer, {
    projectId: input.projectId,
    runId: wf.run.id,
    monthlyBudgetUsd: deps.aiMonthlyBudgetUsd,
    request: { step: input.step, sceneKey: input.sceneKey, note: input.note },
  });
}
