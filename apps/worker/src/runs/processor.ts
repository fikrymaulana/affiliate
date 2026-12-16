import { UnrecoverableError, type Job } from 'bullmq';
import type { ErrorBody, MarketCode } from '@autopilot/contracts';
import { claimRun, completeRun, failRun, raiseException } from '@autopilot/domain';
import { isAppError } from '@autopilot/observability';
import { isProviderError } from '@autopilot/providers';
import { WORKFLOWS, type WorkflowDeps } from './workflows.js';

export interface RunJobData {
  runId: string;
  workflow: string;
  marketId?: string;
  traceId?: string;
}

// Infrastructure failures worth retrying: lost connections and server shutdowns.
const TRANSIENT_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  '57P01',
  '57P03',
  '08000',
  '08003',
  '08006',
]);

function isRetryable(error: unknown): boolean {
  if (isProviderError(error)) return error.retryable;
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && TRANSIENT_CODES.has(code);
}

/** The error recorded on the run (visible through the API): no internals for unexpected errors. */
export function toErrorBody(error: unknown, correlationId: string): ErrorBody {
  if (isProviderError(error)) {
    return {
      code: error.kind.toUpperCase(),
      message: error.message,
      correlationId,
      retryable: error.retryable,
      provider: error.provider,
      ...(error.actionRequired ? { actionRequired: error.actionRequired } : {}),
    };
  }
  if (isAppError(error)) {
    return { code: error.code, message: error.message, correlationId, retryable: error.retryable };
  }
  return {
    code: 'INTERNAL_ERROR',
    message: 'The workflow failed unexpectedly; see the worker log for this correlation ID.',
    correlationId,
    retryable: isRetryable(error),
  };
}

/**
 * Executes an agent run. A redelivered job for a finished run does nothing. A retryable failure
 * returns the run to `queued` while BullMQ attempts remain; anything else (or the last attempt)
 * fails the run and raises an exception for the owner.
 */
export function createRunProcessor(deps: WorkflowDeps) {
  return async (job: Job<RunJobData>): Promise<Record<string, unknown> | null> => {
    const run = await claimRun(deps.pool, job.data.runId);
    if (!run) {
      deps.logger.info({ runId: job.data.runId }, 'run already finished; skipping redelivered job');
      return null;
    }
    const log = deps.logger.child({
      runId: run.id,
      workflow: run.workflow,
      traceId: run.traceId,
      attempt: run.attempts,
    });
    try {
      const workflow = WORKFLOWS[run.workflow];
      if (!workflow) throw new UnrecoverableError(`workflow ${run.workflow} is not implemented`);
      const { rows } = await deps.pool.query<{ code: MarketCode }>(
        'SELECT code FROM markets WHERE id = $1',
        [run.marketId],
      );
      const market = rows[0]?.code;
      if (!market) throw new UnrecoverableError(`run ${run.id} has no valid market`);
      log.info('run started');
      const output = await workflow(deps, {
        run,
        market,
        ctx: {
          pool: deps.pool,
          actor: { type: 'system', id: 'worker', name: `worker:${run.workflow}` },
          traceId: run.traceId,
        },
      });
      await completeRun(deps.pool, run.id, output);
      log.info({ output }, 'run succeeded');
      return output;
    } catch (error) {
      const body = toErrorBody(error, run.traceId);
      const attemptsLeft = job.attemptsMade + 1 < (job.opts.attempts ?? 1);
      if (isRetryable(error) && attemptsLeft && !(error instanceof UnrecoverableError)) {
        await failRun(deps.pool, run.id, body, false);
        log.warn({ err: error }, 'run failed; will retry');
        throw error;
      }
      await failRun(deps.pool, run.id, body, true);
      await raiseException(deps.pool, {
        marketId: run.marketId,
        severity: isProviderError(error) && !error.retryable ? 'critical' : 'warning',
        category: 'workflow_failed',
        title: `${run.workflow} failed: ${body.message}`,
        details: { runId: run.id, workflow: run.workflow, error: body, attempts: run.attempts },
        resourceType: 'agent_run',
        resourceId: run.id,
        traceId: run.traceId,
      });
      log.error({ err: error }, 'run failed');
      throw error instanceof UnrecoverableError ? error : new UnrecoverableError(body.message);
    }
  };
}
