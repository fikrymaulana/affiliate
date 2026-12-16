# Load tests

The API and the render worker are measured separately. Re-run both after changes to queries, rendering or infrastructure, and record the results here.

## API

`apps/api/test/load/api-load.ts`: a read-heavy mix with a write path, at rising concurrency. Each step runs for 15 s.
- 70% `GET /products`
- 10% `GET /products/{id}`
- 10% `GET /reports`
- 5% `GET /analytics/summary`
- 5% `POST /reports/{id}/links` (idempotency record and audit entry)

```sh
BASE=http://127.0.0.1:3000 KEY=<owner key> pnpm --filter @autopilot/api exec tsx --conditions=autopilot-source test/load/api-load.ts 15 10,50,100
```
Raise `RATE_LIMIT_*` on the target first. At the defaults, the limiter answers 429 after 600 reads per minute from one client, as it should.

**2026-12-16:** one production-build API process (`NODE_ENV=production`), Postgres 16 and Redis 7 in the Podman VM, Apple silicon with 8 cores, 80 products seeded.

| Concurrency | Requests/s | p50 | p95 | p99 | Errors |
|---|---|---|---|---|---|
| 10 | 995 | 9 ms | 19 ms | 30 ms | 0 |
| 50 | 1,171 | 35 ms | 79 ms | 133 ms | 0 |
| 100 | 1,265 | 68 ms | 156 ms | 197 ms | 0 |

Throughput levels off at about 1,200 requests/s, the ceiling of one Node process. Latency then grows with the queue. Writes and the analytics summary are the slowest: p95 213 ms at 100 concurrent clients.

The expected load is one owner, n8n and an occasional operator agent: a few requests per minute. A single instance has over two orders of magnitude of headroom.

Rate limiting was checked too. After the run, the same client was refused immediately at the default limits. The window lives in Redis, so the budget survives an API restart and is shared by every instance (`apps/api/test/rate-limit.int.test.ts`).

## Render worker

`apps/worker/test/load/render-load.ts`: production-shaped videos (5 scenes, 20 s, 1080×1920 at 30 fps, with the disclosure badge) at concurrency 1 to 3.

```sh
pnpm --filter @autopilot/worker exec tsx --conditions=autopilot-source test/load/render-load.ts 6 3
```

**2026-12-16:** Homebrew FFmpeg, same machine, 6 videos per step.

| Concurrent renders | Wall time | Throughput | Per video (p50 / max) | Real-time factor |
|---|---|---|---|---|
| 1 | 45.9 s | 471 videos/h | 7.5 s / 9.3 s | 2.6× |
| 2 | 36.8 s | 587 videos/h | 12.9 s / 16.5 s | 3.3× |
| 3 | 39.3 s | 550 videos/h | 21.6 s / 24.3 s | 3.1× |

The largest single process peaked at 701 MB resident (`time -l`, which reports the largest process, not the sum); Node's own peak was 344 MB. Plan on about 1 GB of memory per concurrent render.

FFmpeg already uses several cores, so a third parallel render is slower than two. **Recommendation:** `WORKER_CONCURRENCY=1` (the default) or `2` on a host that renders. Add worker hosts rather than raising concurrency. At the planned volume of 3 posts per account per day, one worker renders a day's videos in under a minute.
