import { parseArgs } from 'node:util';

// Staging smoke test against a running deployment (API, worker, Postgres, Redis). Uses an owner
// key from SMOKE_API_KEY. Creates only clearly labelled smoke data, idempotently per day.
//   node apps/api/dist/cli/smoke.js --base https://staging.example.com
// Exit code 0 means every check passed.

const { values } = parseArgs({ options: { base: { type: 'string' }, market: { type: 'string' } } });
const base = (values.base ?? 'http://127.0.0.1:3000').replace(/\/+$/, '');
const market = values.market ?? 'ID';
const key = process.env.SMOKE_API_KEY;
if (!key) {
  console.error('Set SMOKE_API_KEY to an owner API key.');
  process.exit(2);
}
const day = new Date().toISOString().slice(0, 10);
const results: { check: string; ok: boolean; detail: string }[] = [];

type Json = Record<string, unknown>;
async function call(
  method: string,
  path: string,
  body?: unknown,
  idempotencyKey?: string,
  contentType = 'application/json',
) {
  const res = await fetch(`${base}/v1${path}`, {
    method,
    headers: {
      authorization: `Bearer ${key}`,
      ...(body !== undefined ? { 'content-type': contentType } : {}),
      ...(idempotencyKey ? { 'idempotency-key': idempotencyKey } : {}),
    },
    ...(body !== undefined ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json: Json = {};
  try {
    json = JSON.parse(text) as Json;
  } catch {
    // text responses (metrics) are returned as-is
  }
  return { status: res.status, json, text };
}

async function check(name: string, fn: () => Promise<string>) {
  try {
    results.push({ check: name, ok: true, detail: await fn() });
  } catch (error) {
    results.push({
      check: name,
      ok: false,
      detail: error instanceof Error ? error.message : String(error),
    });
  }
}

function expectStatus(res: { status: number; text: string }, ...ok: number[]) {
  if (!ok.includes(res.status)) throw new Error(`HTTP ${res.status}: ${res.text.slice(0, 200)}`);
}

async function until<T>(what: string, fn: () => Promise<T | null>, seconds = 120): Promise<T> {
  for (let waited = 0; waited < seconds; waited += 2) {
    const value = await fn();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error(`timed out waiting for ${what}`);
}

await check('health', async () => {
  const res = await fetch(`${base}/v1/health`);
  const json = (await res.json()) as Json;
  if (res.status !== 200) throw new Error(`HTTP ${res.status} ${JSON.stringify(json)}`);
  return JSON.stringify(json.checks);
});

await check('authentication is enforced', async () => {
  const res = await fetch(`${base}/v1/products?market=${market}`);
  if (res.status !== 401) throw new Error(`expected 401 without a key, got ${res.status}`);
  return '401 without a key';
});

await check('publishing is off', async () => {
  const res = await call('GET', '/controls');
  expectStatus(res, 200);
  const on = (res.json.items as { scope: string; publishingEnabled: boolean }[]).filter(
    (s) => s.publishingEnabled,
  );
  if (on.length) throw new Error(`publishing switched on at: ${on.map((s) => s.scope).join(', ')}`);
  return 'every publishing switch is off';
});

await check('capabilities', async () => {
  const res = await call('GET', '/capabilities?limit=100');
  expectStatus(res, 200);
  const items = res.json.items as { provider: string; capability: string; status: string }[];
  const available = items
    .filter((c) => c.status === 'available')
    .map((c) => `${c.provider}:${c.capability}`);
  const mocks = items.filter((c) => c.provider === 'mock');
  return `${items.length} rows; available: ${available.join(', ') || 'none'}${mocks.length ? ` (${mocks.length} mock rows: not production)` : ''}`;
});

await check('owner import', async () => {
  const csv = `external_product_id,title,price,source_url,observed_at\nsmoke-${day},Smoke test product,10000,https://example.invalid/smoke,${day}T00:00:00Z\n`;
  const res = await call(
    'POST',
    `/imports?market=${market}&kind=products&sourceName=smoke.csv`,
    csv,
    `smoke:import:${market}:${day}`,
    'text/csv',
  );
  expectStatus(res, 200, 201);
  return `${res.status} ${JSON.stringify({ accepted: res.json.acceptedCount, rejected: res.json.rejectedCount })}`;
});

await check('worker executes a run (outbox → queue → worker)', async () => {
  const res = await call(
    'POST',
    '/agent/runs',
    { workflow: 'publication-monitor', market },
    `smoke:monitor:${market}:${Date.now()}`,
  );
  expectStatus(res, 202);
  const run = await until('the monitor run', async () => {
    const r = await call('GET', `/agent/runs/${res.json.id as string}`);
    if (['failed', 'dead_lettered'].includes(r.json.status as string))
      throw new Error(`run ${r.json.status as string}`);
    return r.json.status === 'succeeded' ? r.json : null;
  });
  return `succeeded (${run.id as string})`;
});

await check('report and signed link', async () => {
  const req = await call(
    'POST',
    '/reports',
    { type: 'daily_operations', market },
    `smoke:report:${market}:${Date.now()}`,
  );
  expectStatus(req, 202);
  const report = await until('the report', async () => {
    const r = await call('GET', `/reports/${req.json.reportId as string}`);
    if (r.json.status === 'failed') throw new Error(`report failed: ${r.json.summary as string}`);
    return r.json.status === 'ready' ? r.json : null;
  });
  const link = await call(
    'POST',
    `/reports/${report.id as string}/links`,
    { expiresInHours: 1 },
    `smoke:link:${report.id as string}`,
  );
  expectStatus(link, 201);
  const url = link.json.url as string;
  const page = await fetch(url);
  if (page.status !== 200)
    throw new Error(`link opened with HTTP ${page.status} (is PUBLIC_BASE_URL right?)`);
  const tampered = await fetch(
    url.replace(/sig=(.)/, (_m, c: string) => `sig=${c === 'A' ? 'B' : 'A'}`),
  );
  if (tampered.status !== 404) throw new Error(`tampered link returned ${tampered.status}`);
  return `ready; page 200, tampered 404`;
});

await check('metrics', async () => {
  const res = await call('GET', '/metrics');
  expectStatus(res, 200);
  const backlog = /^autopilot_outbox_oldest_pending_seconds (\S+)$/m.exec(res.text)?.[1];
  if (backlog === undefined) throw new Error('outbox metric missing');
  return `outbox oldest pending ${backlog}s`;
});

for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.check}: ${r.detail}`);
const failed = results.filter((r) => !r.ok).length;
console.log(failed ? `${failed} check(s) failed` : 'all checks passed');
process.exitCode = failed ? 1 : 0;
