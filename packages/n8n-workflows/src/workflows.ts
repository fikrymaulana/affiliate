import {
  api,
  code,
  Flow,
  ifTrue,
  note,
  schedule,
  telegram,
  wait,
  type N8nWorkflow,
} from './nodes.js';

export const MARKETS = [
  { code: 'ID', timezone: 'Asia/Jakarta' },
  { code: 'US', timezone: 'America/New_York' },
] as const;
type Market = (typeof MARKETS)[number];

export const ERROR_WORKFLOW_ID = workflowId('wf00');

/** n8n workflow ids: 16 alphanumeric characters, stable across regenerations. */
function workflowId(key: string): string {
  return `aap${key}`
    .replace(/[^A-Za-z0-9]/g, '')
    .padEnd(16, '0')
    .slice(0, 16);
}

function workflow(
  key: string,
  name: string,
  timezone: string,
  flow: Flow,
  tags: string[],
): N8nWorkflow {
  return {
    id: workflowId(key),
    name,
    active: false,
    nodes: flow.nodes,
    connections: flow.connections,
    settings: {
      executionOrder: 'v1',
      timezone,
      ...(key === 'wf00' ? {} : { errorWorkflow: ERROR_WORKFLOW_ID }),
      saveManualExecutions: true,
    },
    pinData: {},
    meta: { templateCredsSetupCompleted: false },
    tags: [{ name: 'affiliate-autopilot' }, ...tags.map((t) => ({ name: t }))],
  };
}

const SAFETY =
  'Business logic lives in the API and workers. This workflow only triggers runs, reads results and notifies. ' +
  'It never calls TikTok, never executes publications, and every write carries an Idempotency-Key derived from ' +
  'workflow + market + slot, so re-running a slot is a no-op.';

/**
 * The slot node: market, market-local date and the slot id that idempotency keys derive from.
 * `slot` is a Luxon format of the market-local time (n8n Code nodes provide `DateTime`).
 */
function slotNode(market: Market | null, slot: string) {
  return code(
    'Slot',
    `
const market = ${JSON.stringify(market?.code ?? null)};
const now = DateTime.now().setZone(${JSON.stringify(market?.timezone ?? 'UTC')});
const date = now.toISODate();
const slot = ${slot};
return [{ json: { market, date, slot, workflow: $workflow.name } }];
`,
  );
}

const SLOT = "$('Slot').first().json";
const key = (wf: string, ...parts: string[]) =>
  `[${JSON.stringify(wf)}, ${SLOT}.market, ${SLOT}.slot, ${parts.join(', ')}].filter(Boolean).join(':')`;

/**
 * Waits until `getPath` reports a finished resource. `finished` maps the fetched JSON to
 * done/failed; a failure or timeout throws, which hands the execution to the error workflow.
 */
function poll(
  flow: Flow,
  label: string,
  getPath: string,
  kind: 'run' | 'report',
  seconds: number,
  maxChecks: number,
) {
  const waitNode = flow.add(wait(`Wait for ${label}`, seconds));
  const get = flow.add(api(`Get ${label}`, { method: 'GET', path: getPath }));
  const check = flow.add(
    code(
      `Is ${label} done?`,
      kind === 'run'
        ? `
const run = $input.first().json;
if (run.status === 'succeeded') return [{ json: { ...run, done: true } }];
if (['failed', 'dead_lettered', 'cancelled'].includes(run.status)) {
  throw new Error(\`Run \${run.id} (\${run.workflow}) \${run.status}: \${run.error?.message ?? 'no error recorded'} [trace \${run.traceId}]\`);
}
if ($runIndex >= ${maxChecks}) throw new Error(\`Run \${run.id} still \${run.status} after ${maxChecks} checks\`);
return [{ json: { ...run, done: false } }];
`
        : `
const report = $input.first().json;
if (report.status === 'ready') return [{ json: { ...report, done: true } }];
if (report.status === 'failed') throw new Error(\`Report \${report.id} failed: \${report.summary ?? 'no reason recorded'}\`);
if ($runIndex >= ${maxChecks}) throw new Error(\`Report \${report.id} still \${report.status} after ${maxChecks} checks\`);
return [{ json: { ...report, done: false } }];
`,
    ),
  );
  const done = flow.add(ifTrue(`${label} done`, 'done'));
  flow.chain(waitNode, get, check, done);
  flow.link(done, waitNode, 1);
  return { start: waitNode, done };
}

/** Requests a report, waits for it, mints a signed link. Returns the first and last node. */
function reportWithLink(
  flow: Flow,
  wf: string,
  label: string,
  type: string,
  market: Market | null,
) {
  const request = flow.add(
    api(`Request ${label} report`, {
      method: 'POST',
      path: '/reports',
      body: `{ type: ${JSON.stringify(type)}${market ? `, market: ${SLOT}.market` : ''} }`,
      idempotencyKey: key(wf, JSON.stringify(`report-${type}`)),
    }),
  );
  const { start, done } = poll(
    flow,
    `${label} report`,
    `/reports/{{ $('Request ${label} report').first().json.reportId }}`,
    'report',
    15,
    40,
  );
  const link = flow.add(
    api(`Link ${label} report`, {
      method: 'POST',
      path: `/reports/{{ $('Request ${label} report').first().json.reportId }}/links`,
      body: '{ expiresInHours: 168 }',
      idempotencyKey: key(wf, JSON.stringify(`link-${type}`)),
    }),
  );
  flow.link(request, start);
  flow.link(done, link, 0);
  return { first: request, last: link };
}

/** Composes one Telegram message from report nodes' summaries and links. */
function composeReports(title: string, reports: { label: string }[]) {
  return code(
    'Compose message',
    `
const slot = ${SLOT};
const parts = ${JSON.stringify(reports.map((r) => r.label))}.map((label) => {
  const report = $(\`Get \${label} report\`).last().json;
  const link = $(\`Link \${label} report\`).first().json;
  return \`\${report.summary ?? ''}\\n\${link.url}\`;
});
const text = [\`[\${slot.market ?? 'ALL'}] ${title} · \${slot.date}\`, ...parts, 'Links expire in 7 days.'].join('\\n\\n');
return [{ json: { text: text.slice(0, 4000) } }];
`,
  );
}

// ---- WF-00 error handler ---------------------------------------------------------------------

function wf00(): N8nWorkflow {
  const flow = new Flow('wf00');
  flow.add(
    note(
      'About',
      "Error workflow for every Affiliate Autopilot workflow (set in each workflow's settings). Records the failure in the API as an automation_failure exception, then alerts the owner on Telegram. If the API is unreachable the alert is still sent.",
    ),
    1,
  );
  const trigger = flow.add({
    name: 'On workflow error',
    type: 'n8n-nodes-base.errorTrigger',
    typeVersion: 1,
    parameters: {},
  });
  const describe = flow.add(
    code(
      'Describe failure',
      `
const { execution = {}, workflow = {} } = $input.first().json;
const market = (workflow.name ?? '').match(/\\((ID|US)\\)\\s*$/)?.[1];
const message = execution.error?.message ?? 'unknown error';
const runId = message.match(/Run ([0-9a-f-]{36})/)?.[1];
return [{ json: {
  workflow: workflow.name ?? 'unknown workflow',
  title: \`\${workflow.name ?? 'Workflow'} failed at "\${execution.lastNodeExecuted ?? '?'}": \${message}\`.slice(0, 300),
  severity: 'critical',
  ...(market ? { market } : {}),
  ...(execution.id ? { executionId: String(execution.id) } : {}),
  ...(execution.url ? { executionUrl: execution.url } : {}),
  ...(runId ? { runId } : {}),
  details: { lastNode: execution.lastNodeExecuted ?? null, mode: execution.mode ?? null },
} }];
`,
    ),
  );
  const record = flow.add(
    api('Record exception', {
      method: 'POST',
      path: '/exceptions',
      body: '$json',
      idempotencyKey: "'wf00:' + ($json.executionId ?? $execution.id)",
      continueOnFail: true,
    }),
  );
  const compose = flow.add(
    code(
      'Compose alert',
      `
const failure = $('Describe failure').first().json;
const recorded = $input.first().json;
const lines = [
  \`⚠️ \${failure.title}\`,
  failure.executionUrl ? \`Execution: \${failure.executionUrl}\` : null,
  failure.runId ? \`Agent run: \${failure.runId}\` : null,
  recorded.id ? \`Exception: \${recorded.id}\` : 'The API could not record this failure; check that it is reachable.',
].filter(Boolean);
return [{ json: { text: lines.join('\\n').slice(0, 4000) } }];
`,
    ),
  );
  const send = flow.add(telegram('Alert owner'));
  flow.chain(trigger, describe, record, compose, send);
  return workflow('wf00', 'WF-00 Error handler', 'UTC', flow, ['error-handler']);
}

// ---- WF-01 daily discovery -------------------------------------------------------------------

function wf01(market: Market): N8nWorkflow {
  const wf = 'wf01';
  const flow = new Flow(`${wf}-${market.code}`);
  flow.add(
    note(
      'About',
      `Daily 06:00 ${market.timezone}. Runs product discovery for ${market.code}, waits for it, then sends the discovery and operations reports. ${SAFETY}`,
    ),
    1,
  );
  const trigger = flow.add(schedule('Daily 06:00', '0 6 * * *'));
  const slot = flow.add(slotNode(market, 'date'));
  const start = flow.add(
    api('Start discovery', {
      method: 'POST',
      path: '/agent/runs',
      body: `{ workflow: 'product-discovery', market: ${SLOT}.market }`,
      idempotencyKey: key(wf, "'discovery'"),
    }),
  );
  const discovery = poll(
    flow,
    'discovery',
    `/agent/runs/{{ $('Start discovery').first().json.id }}`,
    'run',
    30,
    60,
  );
  const shortlist = reportWithLink(flow, wf, 'discovery', 'daily_discovery', market);
  const operations = reportWithLink(flow, wf, 'operations', 'daily_operations', market);
  const compose = flow.add(
    composeReports('Daily discovery and operations', [
      { label: 'discovery' },
      { label: 'operations' },
    ]),
  );
  const send = flow.add(telegram('Notify owner'));
  flow.chain(trigger, slot, start);
  flow.link(start, discovery.start);
  flow.link(discovery.done, shortlist.first, 0);
  flow.link(shortlist.last, operations.first);
  flow.chain(operations.last, compose, send);
  return workflow(
    `${wf}${market.code}`,
    `WF-01 Daily discovery (${market.code})`,
    market.timezone,
    flow,
    ['daily', market.code],
  );
}

// ---- WF-02 weekly campaign planning ------------------------------------------------------------

function wf02(market: Market): N8nWorkflow {
  const wf = 'wf02';
  const flow = new Flow(`${wf}-${market.code}`);
  flow.add(
    note(
      'About',
      `Mondays 07:00 ${market.timezone}. Asks the planner to propose products for each draft or active ${market.code} campaign (it never selects or activates), then sends the campaign report. ${SAFETY}`,
    ),
    1,
  );
  const trigger = flow.add(schedule('Mondays 07:00', '0 7 * * 1'));
  const slot = flow.add(slotNode(market, 'now.toFormat("kkkk-\'W\'WW")'));
  const list = flow.add(
    api('List campaigns', {
      method: 'GET',
      path: `/campaigns?market={{ ${SLOT}.market }}&limit=100`,
    }),
  );
  const pick = flow.add(
    code(
      'Plannable campaigns',
      `
const campaigns = $input.first().json.items.filter((c) => c.status === 'draft' || c.status === 'active');
return campaigns.length ? campaigns.map((c) => ({ json: { campaignId: c.id, plan: true } })) : [{ json: { plan: false } }];
`,
    ),
  );
  const any = flow.add(ifTrue('Any to plan', 'plan'));
  const plan = flow.add(
    api('Propose products', {
      method: 'POST',
      path: '/campaigns/{{ $json.campaignId }}/plan',
      body: '{}',
      idempotencyKey: key(wf, "'plan'", '$json.campaignId'),
    }),
  );
  const once = flow.add(code('Continue once', 'return [{ json: {} }];'));
  const report = reportWithLink(flow, wf, 'campaign', 'weekly_campaign', market);
  const compose = flow.add(composeReports('Weekly campaigns', [{ label: 'campaign' }]));
  const send = flow.add(telegram('Notify owner'));
  flow.chain(trigger, slot, list, pick, any);
  flow.link(any, plan, 0);
  flow.link(any, once, 1);
  flow.link(plan, once);
  flow.link(once, report.first);
  flow.chain(report.last, compose, send);
  return workflow(
    `${wf}${market.code}`,
    `WF-02 Weekly campaign planning (${market.code})`,
    market.timezone,
    flow,
    ['weekly', market.code],
  );
}

// ---- WF-03 content production ------------------------------------------------------------------

function wf03(market: Market): N8nWorkflow {
  const wf = 'wf03';
  const flow = new Flow(`${wf}-${market.code}`);
  flow.add(
    note(
      'About',
      `Every 4 hours. Starts content production for each active ${market.code} campaign. The worker drafts packages for human approval and renders only approved ones; failures become exceptions that WF-04 relays. ${SAFETY}`,
    ),
    1,
  );
  const trigger = flow.add(schedule('Every 4 hours', '0 */4 * * *'));
  const slot = flow.add(
    slotNode(
      market,
      "now.startOf('hour').set({ hour: Math.floor(now.hour / 4) * 4 }).toFormat(\"yyyy-LL-dd'T'HH\")",
    ),
  );
  const list = flow.add(
    api('List active campaigns', {
      method: 'GET',
      path: `/campaigns?market={{ ${SLOT}.market }}&status=active&limit=100`,
    }),
  );
  const split = flow.add(
    code(
      'One item per campaign',
      'return $input.first().json.items.map((c) => ({ json: { campaignId: c.id } }));',
    ),
  );
  const start = flow.add(
    api('Start production', {
      method: 'POST',
      path: '/agent/runs',
      body: `{ workflow: 'content-production', market: ${SLOT}.market, input: { campaignId: $json.campaignId } }`,
      idempotencyKey: key(wf, "'production'", '$json.campaignId'),
    }),
  );
  flow.chain(trigger, slot, list, split, start);
  return workflow(
    `${wf}${market.code}`,
    `WF-03 Content production (${market.code})`,
    market.timezone,
    flow,
    ['content', market.code],
  );
}

// ---- WF-04 publication monitor -------------------------------------------------------------------

function wf04(): N8nWorkflow {
  const wf = 'wf04';
  const flow = new Flow(wf);
  flow.add(
    note(
      'About',
      `Every 15 minutes. Asks the backend to check for overdue, stuck or long-waiting publications in each market, then relays every new open exception (including failed runs and blocked publications) to Telegram. Publication timing and execution belong to the backend scheduler: this workflow never executes or retries a publication. ${SAFETY}`,
    ),
    1,
  );
  const trigger = flow.add(schedule('Every 15 minutes', '*/15 * * * *'));
  const slot = flow.add(
    slotNode(
      null,
      "now.startOf('minute').set({ minute: Math.floor(now.minute / 15) * 15 }).toFormat(\"yyyy-LL-dd'T'HH:mm\")",
    ),
  );
  const starts = MARKETS.map((m) =>
    flow.add(
      api(`Check ${m.code} publications`, {
        method: 'POST',
        path: '/agent/runs',
        body: `{ workflow: 'publication-monitor', market: '${m.code}' }`,
        idempotencyKey: key(wf, `'monitor-${m.code}'`),
      }),
    ),
  );
  const pause = flow.add(wait('Let the checks run', 30));
  const since = flow.add(
    code(
      'Since',
      `
// The watermark is the newest createdAt seen (the database's clock, never n8n's). Each window
// overlaps the last by 5 minutes; ids already sent are skipped. Static data persists only for
// active (scheduled) executions, so a manual run looks back 15 minutes.
const data = $getWorkflowStaticData('global');
const base = data.watermark ? DateTime.fromISO(data.watermark) : DateTime.utc().minus({ minutes: 15 });
return [{ json: { since: base.minus({ minutes: 5 }).toUTC().toISO() } }];
`,
    ),
  );
  const list = flow.add(
    api('List new exceptions', {
      method: 'GET',
      path: '/exceptions?status=open&limit=100&createdAfter={{ encodeURIComponent($json.since) }}',
    }),
  );
  const alerts = flow.add(
    code(
      'New alerts',
      `
const data = $getWorkflowStaticData('global');
const sent = new Set(data.sent ?? []);
const page = $input.first().json;
const fresh = page.items.filter((e) => !sent.has(e.id));
for (const e of page.items) {
  sent.add(e.id);
  if (!data.watermark || e.createdAt > data.watermark) data.watermark = e.createdAt;
}
data.sent = [...sent].slice(-500);
if (!fresh.length) return [];
const icon = { critical: '🛑', warning: '⚠️', info: 'ℹ️' };
const lines = fresh
  .sort((a, b) => (a.severity === b.severity ? 0 : a.severity === 'critical' ? -1 : 1))
  .slice(0, 15)
  .map((e) => \`\${icon[e.severity] ?? '•'} [\${e.market ?? 'ALL'}] \${e.title}\`);
if (fresh.length > 15) lines.push(\`…and \${fresh.length - 15} more.\`);
if (page.nextCursor) lines.push('More than 100 new exceptions: open the daily operations report.');
return [{ json: { text: [\`\${fresh.length} new exception(s)\`, ...lines].join('\\n').slice(0, 4000) } }];
`,
    ),
  );
  const send = flow.add(telegram('Notify owner'));
  flow.chain(trigger, slot);
  flow.link(slot, starts[0] as string);
  flow.chain(...starts, pause, since, list, alerts, send);
  return workflow(wf, 'WF-04 Publication and exception monitor', 'UTC', flow, ['monitor']);
}

// ---- WF-05 analytics ingestion -----------------------------------------------------------------

function wf05(market: Market): N8nWorkflow {
  const wf = 'wf05';
  const flow = new Flow(`${wf}-${market.code}`);
  flow.add(
    note(
      'About',
      `Every 6 hours. Starts analytics ingestion for ${market.code}; the worker pulls only capabilities that are available and records orders and statements only when they changed. ${SAFETY}`,
    ),
    1,
  );
  const trigger = flow.add(schedule('Every 6 hours', '30 */6 * * *'));
  const slot = flow.add(
    slotNode(
      market,
      "now.startOf('hour').set({ hour: Math.floor(now.hour / 6) * 6 }).toFormat(\"yyyy-LL-dd'T'HH\")",
    ),
  );
  const start = flow.add(
    api('Start ingestion', {
      method: 'POST',
      path: '/agent/runs',
      body: `{ workflow: 'analytics-ingestion', market: ${SLOT}.market }`,
      idempotencyKey: key(wf, "'ingestion'"),
    }),
  );
  flow.chain(trigger, slot, start);
  return workflow(
    `${wf}${market.code}`,
    `WF-05 Analytics ingestion (${market.code})`,
    market.timezone,
    flow,
    ['analytics', market.code],
  );
}

// ---- WF-06 weekly optimization report ------------------------------------------------------------

function wf06(market: Market): N8nWorkflow {
  const wf = 'wf06';
  const flow = new Flow(`${wf}-${market.code}`);
  flow.add(
    note(
      'About',
      `Sundays 18:00 ${market.timezone}. Generates the weekly optimization report for ${market.code} (only matching attribution windows, winners only with enough posts and clicks) and sends its link. ${SAFETY}`,
    ),
    1,
  );
  const trigger = flow.add(schedule('Sundays 18:00', '0 18 * * 0'));
  const slot = flow.add(slotNode(market, 'now.toFormat("kkkk-\'W\'WW")'));
  const report = reportWithLink(flow, wf, 'optimization', 'weekly_optimization', market);
  const compose = flow.add(composeReports('Weekly optimization', [{ label: 'optimization' }]));
  const send = flow.add(telegram('Notify owner'));
  flow.chain(trigger, slot, report.first);
  flow.chain(report.last, compose, send);
  return workflow(
    `${wf}${market.code}`,
    `WF-06 Weekly optimization report (${market.code})`,
    market.timezone,
    flow,
    ['weekly', market.code],
  );
}

/** Every export, keyed by file name. */
export function buildWorkflows(): Record<string, N8nWorkflow> {
  const out: Record<string, N8nWorkflow> = {
    'WF-00-error-handler.json': wf00(),
    'WF-04-monitor.json': wf04(),
  };
  for (const m of MARKETS) {
    out[`WF-01-daily-discovery-${m.code}.json`] = wf01(m);
    out[`WF-02-weekly-campaign-planning-${m.code}.json`] = wf02(m);
    out[`WF-03-content-production-${m.code}.json`] = wf03(m);
    out[`WF-05-analytics-ingestion-${m.code}.json`] = wf05(m);
    out[`WF-06-weekly-optimization-${m.code}.json`] = wf06(m);
  }
  return out;
}
