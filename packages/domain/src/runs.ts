import type { ErrorBody } from '@autopilot/contracts';
import type { Queryable } from '@autopilot/database';
import { notFound } from './shared.js';

/** Queue that executes agent runs (the outbox relay routes `agent_run.requested` here). */
export const AGENT_RUNS_QUEUE = 'agent-runs';
/** Attempts per run job before it is dead-lettered (set on the queue job by the relay). */
export const RUN_JOB_ATTEMPTS = 5;

export interface ClaimedRun {
  id: string;
  workflow: string;
  marketId: string | null;
  input: Record<string, unknown>;
  traceId: string;
  attempts: number;
}

/**
 * Marks a run as running and counts the attempt. Returns null when the run already finished, so a
 * redelivered job never executes a completed run twice.
 */
export async function claimRun(db: Queryable, runId: string): Promise<ClaimedRun | null> {
  const { rows } = await db.query<{
    id: string;
    workflow_name: string;
    market_id: string | null;
    input: Record<string, unknown>;
    trace_id: string;
    attempts: number;
  }>(
    `UPDATE agent_runs
        SET status = 'running', started_at = COALESCE(started_at, now()), attempts = attempts + 1, error = NULL
      WHERE id = $1 AND status IN ('queued', 'running')
      RETURNING id, workflow_name, market_id, input, trace_id, attempts`,
    [runId],
  );
  const row = rows[0];
  return row
    ? {
        id: row.id,
        workflow: row.workflow_name,
        marketId: row.market_id,
        input: row.input,
        traceId: row.trace_id,
        attempts: row.attempts,
      }
    : null;
}

export async function completeRun(
  db: Queryable,
  runId: string,
  output: Record<string, unknown>,
): Promise<void> {
  await db.query(
    `UPDATE agent_runs SET status = 'succeeded', output = $2, error = NULL, completed_at = now() WHERE id = $1`,
    [runId, output],
  );
}

/** Records a failure. A retryable one returns the run to `queued` for the next attempt. */
export async function failRun(
  db: Queryable,
  runId: string,
  error: ErrorBody,
  final: boolean,
): Promise<void> {
  await db.query(
    final
      ? `UPDATE agent_runs SET status = 'failed', error = $2, completed_at = now() WHERE id = $1`
      : `UPDATE agent_runs SET status = 'queued', error = $2 WHERE id = $1`,
    [runId, error],
  );
}

/** Runs one step of a run and records it in agent_actions with its outcome. */
export async function recordAction<T>(
  db: Queryable,
  runId: string,
  action: {
    name: string;
    resourceType?: string;
    resourceId?: string;
    input?: Record<string, unknown>;
  },
  step: () => Promise<T>,
  summarize: (result: T) => Record<string, unknown> = () => ({}),
): Promise<T> {
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO agent_actions (agent_run_id, action_name, resource_type, resource_id, input)
     VALUES ($1, $2, $3, $4, $5) RETURNING id`,
    [
      runId,
      action.name,
      action.resourceType ?? null,
      action.resourceId ?? null,
      action.input ?? {},
    ],
  );
  const id = (rows[0] as { id: string }).id;
  try {
    const result = await step();
    await db.query(
      `UPDATE agent_actions SET status = 'succeeded', output = $2, completed_at = now() WHERE id = $1`,
      [id, summarize(result)],
    );
    return result;
  } catch (error) {
    await db.query(
      `UPDATE agent_actions SET status = 'failed', error = $2, completed_at = now() WHERE id = $1`,
      [id, { message: error instanceof Error ? error.message : String(error) }],
    );
    throw error;
  }
}

/** Status of the job behind a 202 response, derived from its agent run. */
export async function getJob(db: Queryable, jobId: string) {
  const { rows } = await db.query<{
    id: string;
    status: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';
    attempts: number;
    output: Record<string, unknown>;
    error: ErrorBody | null;
    created_at: Date;
    completed_at: Date | null;
  }>(
    'SELECT id, status, attempts, output, error, created_at, completed_at FROM agent_runs WHERE job_id = $1',
    [jobId],
  );
  const run = rows[0];
  if (!run) throw notFound('Job');
  const status =
    run.status === 'queued'
      ? 'queued'
      : run.status === 'running'
        ? 'active'
        : run.status === 'succeeded'
          ? 'completed'
          : run.attempts >= RUN_JOB_ATTEMPTS
            ? 'dead_lettered'
            : 'failed';
  return {
    jobId,
    queue: AGENT_RUNS_QUEUE,
    status,
    attempts: run.attempts,
    runId: run.id,
    result: run.status === 'succeeded' ? run.output : null,
    error: run.error,
    createdAt: run.created_at.toISOString(),
    finishedAt: run.completed_at ? run.completed_at.toISOString() : null,
  } as const;
}
