import {
  activeAiCredential,
  runCreativeGeneration,
  type CreativeGenerationRequest,
  type SecretVault,
} from '@autopilot/domain';
import { createCreativeWriter, ProviderError, type CreativeEffort } from '@autopilot/providers';
import type { WorkflowContext, WorkflowDeps } from './workflows.js';

export interface CreativeDeps extends WorkflowDeps {
  /** Monthly cap on metered AI writing, in USD (AI_MONTHLY_BUDGET_USD). */
  aiMonthlyBudgetUsd: number;
  aiEffort?: CreativeEffort | undefined;
  /** Where AI keys entered in the dashboard are kept; absent without SECRETS_ENCRYPTION_KEY. */
  secrets?: SecretVault | undefined;
}

/**
 * The writer for this run: the AI key entry marked active in the dashboard, read fresh each run so
 * switching takes effect at once; otherwise the configured fallback (ANTHROPIC_API_KEY, or the mock
 * outside production).
 */
async function writerFor(deps: CreativeDeps) {
  const active = deps.secrets ? await activeAiCredential(deps.pool, deps.secrets) : null;
  if (active)
    return createCreativeWriter({
      provider: active.provider,
      apiKey: active.apiKey,
      model: active.model,
      price: active.price,
      baseUrl: active.baseUrl,
      structuredOutput: active.structuredOutput,
      effort: deps.aiEffort,
    });
  const fallback = deps.providers.creative[0];
  if (!fallback)
    throw new ProviderError(
      'creative',
      'not_supported',
      'No AI key is active. Add one on the AI keys page, or set ANTHROPIC_API_KEY for the worker.',
    );
  return fallback;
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
  const writer = await writerFor(deps);
  return runCreativeGeneration(wf.ctx, writer, {
    projectId: input.projectId,
    runId: wf.run.id,
    monthlyBudgetUsd: deps.aiMonthlyBudgetUsd,
    request: { step: input.step, sceneKey: input.sceneKey, note: input.note },
  });
}
