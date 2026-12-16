import { randomUUID } from 'node:crypto';

// API load test: a read-heavy mix with a write path, at rising concurrency.
//   BASE=http://127.0.0.1:3000 KEY=<owner key> tsx test/load/api-load.ts [secondsPerStep] [concurrency,...]
// Raise RATE_LIMIT_* on the target first, or the limiter (correctly) answers 429.
const base = process.env.BASE ?? 'http://127.0.0.1:3000';
const key = process.env.KEY ?? '';
const seconds = Number(process.argv[2] ?? 15);
const steps = (process.argv[3] ?? '10,50,100').split(',').map(Number);
const headers = { authorization: `Bearer ${key}` };

async function json<T>(path: string): Promise<T> {
  const res = await fetch(`${base}${path}`, { headers });
  if (!res.ok) throw new Error(`${path} → ${res.status}`);
  return (await res.json()) as T;
}
const products = (
  await json<{ items: { id: string }[] }>('/v1/products?market=ID&limit=50')
).items.map((p) => p.id);
const reports = (await json<{ items: { id: string }[] }>('/v1/reports?limit=10')).items.map(
  (r) => r.id,
);
if (!products.length || !reports.length)
  throw new Error('seed products and at least one report first');
const today = new Date().toISOString().slice(0, 10);
const pick = <T>(xs: T[]) => xs[Math.floor(Math.random() * xs.length)] as T;

/** One request from the mix; returns [name, status, seconds]. */
async function request(): Promise<[string, number, number]> {
  const r = Math.random();
  const t = performance.now();
  let name: string;
  let res: Response;
  if (r < 0.7) {
    name = 'GET /products';
    res = await fetch(`${base}/v1/products?market=ID&limit=25`, { headers });
  } else if (r < 0.8) {
    name = 'GET /products/{id}';
    res = await fetch(`${base}/v1/products/${pick(products)}`, { headers });
  } else if (r < 0.9) {
    name = 'GET /reports';
    res = await fetch(`${base}/v1/reports?limit=10`, { headers });
  } else if (r < 0.95) {
    name = 'GET /analytics/summary';
    res = await fetch(
      `${base}/v1/analytics/summary?market=ID&from=${today}&to=${today}&groupBy=niche`,
      { headers },
    );
  } else {
    name = 'POST /reports/{id}/links';
    res = await fetch(`${base}/v1/reports/${pick(reports)}/links`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json', 'idempotency-key': randomUUID() },
      body: '{"expiresInHours":1}',
    });
  }
  await res.arrayBuffer();
  return [name, res.status, (performance.now() - t) / 1000];
}

const pct = (sorted: number[], p: number) =>
  sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] ?? 0;
const ms = (s: number) => `${(s * 1000).toFixed(0)}ms`;
for (const concurrency of steps) {
  const samples: [string, number, number][] = [];
  const end = performance.now() + seconds * 1000;
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (performance.now() < end)
        samples.push(await request().catch((): [string, number, number] => ['error', 0, 0]));
    }),
  );
  const times = samples.map((s) => s[2]).sort((a, b) => a - b);
  const failures = samples.filter(([, status]) => status < 200 || status >= 300);
  console.log(
    `c=${concurrency} requests=${samples.length} rps=${(samples.length / seconds).toFixed(0)} ` +
      `p50=${ms(pct(times, 50))} p95=${ms(pct(times, 95))} p99=${ms(pct(times, 99))} non-2xx=${failures.length}` +
      (failures.length
        ? ` (${[...new Set(failures.map(([n, s]) => `${n}:${s}`))].slice(0, 3).join(', ')})`
        : ''),
  );
  const byRoute = new Map<string, number[]>();
  for (const [name, , t] of samples) byRoute.set(name, [...(byRoute.get(name) ?? []), t]);
  for (const [name, ts] of byRoute) {
    ts.sort((a, b) => a - b);
    console.log(
      `    ${name.padEnd(26)} n=${String(ts.length).padStart(6)} p50=${ms(pct(ts, 50))} p95=${ms(pct(ts, 95))}`,
    );
  }
}
