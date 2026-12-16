import type { FastifyInstance } from 'fastify';
import fp from 'fastify-plugin';
import type { Queryable } from '@autopilot/database';

const BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];

type Labels = Record<string, string>;
const key = (labels: Labels) =>
  Object.entries(labels)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(
      ([k, v]) => `${k}="${v.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n')}"`,
    )
    .join(',');

/** In-process HTTP metrics for this API instance, in Prometheus text format. */
export class HttpMetrics {
  private readonly requests = new Map<string, number>();
  private readonly durations = new Map<string, { buckets: number[]; sum: number; count: number }>();

  observe(labels: { method: string; route: string; status: string }, seconds: number): void {
    const k = key(labels);
    this.requests.set(k, (this.requests.get(k) ?? 0) + 1);
    const timing = key({ method: labels.method, route: labels.route });
    const d = this.durations.get(timing) ?? { buckets: BUCKETS.map(() => 0), sum: 0, count: 0 };
    BUCKETS.forEach((le, i) => {
      if (seconds <= le) d.buckets[i] = (d.buckets[i] ?? 0) + 1;
    });
    d.sum += seconds;
    d.count += 1;
    this.durations.set(timing, d);
  }

  render(): string[] {
    const lines = [
      '# HELP autopilot_http_requests_total HTTP requests handled by this instance.',
      '# TYPE autopilot_http_requests_total counter',
    ];
    for (const [k, v] of this.requests) lines.push(`autopilot_http_requests_total{${k}} ${v}`);
    lines.push(
      '# HELP autopilot_http_request_duration_seconds Request latency.',
      '# TYPE autopilot_http_request_duration_seconds histogram',
    );
    for (const [k, d] of this.durations) {
      BUCKETS.forEach((le, i) =>
        lines.push(
          `autopilot_http_request_duration_seconds_bucket{${k},le="${le}"} ${d.buckets[i] ?? 0}`,
        ),
      );
      lines.push(`autopilot_http_request_duration_seconds_bucket{${k},le="+Inf"} ${d.count}`);
      lines.push(`autopilot_http_request_duration_seconds_sum{${k}} ${d.sum}`);
      lines.push(`autopilot_http_request_duration_seconds_count{${k}} ${d.count}`);
    }
    return lines;
  }
}

/** Records every response. The route pattern (not the URL) is the label, so ids never explode cardinality. */
export const httpMetrics = fp(
  (app: FastifyInstance, options: { metrics: HttpMetrics }) => {
    app.addHook('onResponse', async (request, reply) => {
      options.metrics.observe(
        {
          method: request.method,
          route: request.routeOptions.url ?? 'unmatched',
          status: `${Math.floor(reply.statusCode / 100)}xx`,
        },
        reply.elapsedTime / 1000,
      );
    });
  },
  { name: 'http-metrics' },
);

function gauge(
  lines: string[],
  name: string,
  help: string,
  rows: { labels?: Labels; value: number | null }[],
) {
  lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} gauge`);
  for (const row of rows) {
    if (row.value === null) continue;
    lines.push(`${name}${row.labels ? `{${key(row.labels)}}` : ''} ${row.value}`);
  }
}

/** Business and queue state, read at scrape time. Shared across instances, so scrape one. */
export async function stateMetrics(
  db: Queryable,
  queueCounts?: () => Promise<Record<string, number>>,
): Promise<string[]> {
  const lines: string[] = [];
  const [runs, outbox, exceptions, publications, lastSuccess] = await Promise.all([
    db.query<{ workflow_name: string; status: string; n: number }>(
      `SELECT workflow_name, status, count(*)::int AS n FROM agent_runs
        WHERE status IN ('queued', 'running') OR created_at > now() - interval '24 hours'
        GROUP BY 1, 2`,
    ),
    db.query<{ pending: number; oldest: number | null }>(
      `SELECT count(*)::int AS pending, EXTRACT(EPOCH FROM now() - min(created_at))::float8 AS oldest
         FROM outbox_events WHERE published_at IS NULL`,
    ),
    db.query<{ severity: string; n: number }>(
      `SELECT severity, count(*)::int AS n FROM exceptions WHERE status = 'open' GROUP BY 1`,
    ),
    db.query<{ status: string; n: number }>(
      `SELECT status, count(*)::int AS n FROM publications
        WHERE status IN ('queued', 'ready', 'submitting', 'processing', 'reconciling', 'awaiting_creator_action', 'blocked')
        GROUP BY 1`,
    ),
    db.query<{ workflow_name: string; age: number }>(
      `SELECT workflow_name, EXTRACT(EPOCH FROM now() - max(completed_at))::float8 AS age
         FROM agent_runs WHERE status = 'succeeded' GROUP BY 1`,
    ),
  ]);
  gauge(
    lines,
    'autopilot_agent_runs',
    'Runs queued or running now, and runs by status created in the last 24 h.',
    runs.rows.map((r) => ({ labels: { workflow: r.workflow_name, status: r.status }, value: r.n })),
  );
  gauge(lines, 'autopilot_outbox_pending', 'Outbox events not yet relayed to the queue.', [
    { value: outbox.rows[0]?.pending ?? 0 },
  ]);
  gauge(
    lines,
    'autopilot_outbox_oldest_pending_seconds',
    'Age of the oldest unrelayed outbox event (0 when none).',
    [{ value: outbox.rows[0]?.oldest ?? 0 }],
  );
  gauge(
    lines,
    'autopilot_exceptions_open',
    'Open exceptions by severity.',
    ['info', 'warning', 'critical'].map((s) => ({
      labels: { severity: s },
      value: exceptions.rows.find((r) => r.severity === s)?.n ?? 0,
    })),
  );
  gauge(
    lines,
    'autopilot_publications',
    'Publications in non-final states.',
    publications.rows.map((r) => ({ labels: { status: r.status }, value: r.n })),
  );
  gauge(
    lines,
    'autopilot_workflow_last_success_seconds',
    'Seconds since each workflow last succeeded.',
    lastSuccess.rows.map((r) => ({
      labels: { workflow: r.workflow_name },
      value: Math.round(r.age),
    })),
  );
  if (queueCounts) {
    const counts = await queueCounts();
    gauge(
      lines,
      'autopilot_queue_jobs',
      'BullMQ agent-runs jobs by state.',
      Object.entries(counts).map(([state, n]) => ({
        labels: { queue: 'agent-runs', state },
        value: n,
      })),
    );
  }
  return lines;
}
