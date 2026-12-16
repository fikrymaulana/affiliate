import { cpus } from 'node:os';
import { renderVideo } from '@autopilot/media';

// Render worker load test: renders production-shaped videos (5 scenes, 20 s, disclosure badge)
// at increasing concurrency and reports throughput and latency.
//   pnpm --filter @autopilot/worker exec tsx --conditions=autopilot-source test/load/render-load.ts [videos] [maxConcurrency]
const videos = Number(process.argv[2] ?? 6);
const maxConcurrency = Number(process.argv[3] ?? 3);
const tools = {
  ffmpegPath: process.env.FFMPEG_PATH ?? 'ffmpeg',
  ffprobePath: process.env.FFPROBE_PATH ?? 'ffprobe',
};
const scenes = [
  'The desk lamp: the facts',
  'Listed price: $19.99.',
  'Rated 4.6 from 1,240 reviews.',
  'Three brightness levels, USB-C.',
  'Link in the product tab. #ad',
].map((text) => ({ durationSeconds: 4, text }));

const pct = (sorted: number[], p: number) =>
  sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] ?? 0;
console.log(`cpus=${cpus().length} videos=${videos} each=20s 1080x1920@30`);
for (let concurrency = 1; concurrency <= maxConcurrency; concurrency++) {
  const times: number[] = [];
  let peakRss = 0;
  const sampler = setInterval(() => (peakRss = Math.max(peakRss, process.memoryUsage().rss)), 100);
  const start = performance.now();
  let next = 0;
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (next < videos) {
        next += 1;
        const t = performance.now();
        await renderVideo({ scenes, badge: 'Ad' }, tools);
        times.push((performance.now() - t) / 1000);
      }
    }),
  );
  clearInterval(sampler);
  const wall = (performance.now() - start) / 1000;
  const sorted = [...times].sort((a, b) => a - b);
  console.log(
    `concurrency=${concurrency} wall=${wall.toFixed(1)}s throughput=${((videos * 3600) / wall).toFixed(0)} videos/h ` +
      `per-video p50=${pct(sorted, 50).toFixed(1)}s max=${pct(sorted, 100).toFixed(1)}s ` +
      `realtime=${((20 * videos) / wall).toFixed(2)}x node-rss-peak=${(peakRss / 1e6).toFixed(0)}MB`,
  );
}
