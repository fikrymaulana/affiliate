import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { cardSvg, renderCardPng } from './cards.js';

const run = promisify(execFile);

export interface MediaTools {
  ffmpegPath: string;
  ffprobePath: string;
  fontFiles?: string[];
  fontFamily?: string;
}

export interface RenderScene {
  durationSeconds: number;
  text: string;
}

export interface RenderInput {
  scenes: RenderScene[];
  /** Disclosure badge drawn on the first card. */
  badge?: string;
  /** Voice-over (WAV). Absent: a silent track is used. */
  audio?: Buffer;
  width?: number;
  height?: number;
  fps?: number;
}

export interface VideoProbe {
  width: number | null;
  height: number | null;
  videoCodec: string | null;
  pixelFormat: string | null;
  frameRate: number | null;
  audioCodec: string | null;
  durationSeconds: number | null;
  sizeBytes: number;
}

export interface ValidationCheck {
  check: string;
  expected: string;
  actual: string;
  ok: boolean;
}

export interface RenderResult {
  content: Buffer;
  sha256: string;
  durationSeconds: number;
  probe: VideoProbe;
  validation: { ok: boolean; checks: ValidationCheck[] };
  tools: { ffmpeg: string; renderer: string };
}

export const RENDERER_VERSION = 'text-cards-v1';
const DEFAULT_FONT_FAMILY = 'Noto Sans, DejaVu Sans, Arial, Helvetica, sans-serif';

export class RenderError extends Error {
  readonly report: Record<string, unknown>;

  constructor(message: string, report: Record<string, unknown>) {
    super(message);
    this.name = 'RenderError';
    this.report = report;
  }
}

export async function ffmpegVersion(tools: MediaTools): Promise<string> {
  const { stdout } = await run(tools.ffmpegPath, ['-hide_banner', '-version']);
  return stdout.split('\n')[0]?.trim() ?? 'unknown';
}

export async function probeVideo(tools: MediaTools, path: string): Promise<VideoProbe> {
  const { stdout } = await run(tools.ffprobePath, [
    '-v',
    'error',
    '-print_format',
    'json',
    '-show_format',
    '-show_streams',
    path,
  ]);
  const info = JSON.parse(stdout) as {
    streams?: {
      codec_type: string;
      codec_name?: string;
      width?: number;
      height?: number;
      pix_fmt?: string;
      avg_frame_rate?: string;
    }[];
    format?: { duration?: string; size?: string };
  };
  const video = info.streams?.find((s) => s.codec_type === 'video');
  const audio = info.streams?.find((s) => s.codec_type === 'audio');
  const [num, den] = (video?.avg_frame_rate ?? '0/1').split('/').map(Number);
  return {
    width: video?.width ?? null,
    height: video?.height ?? null,
    videoCodec: video?.codec_name ?? null,
    pixelFormat: video?.pix_fmt ?? null,
    frameRate: num && den ? Math.round((num / den) * 100) / 100 : null,
    audioCodec: audio?.codec_name ?? null,
    durationSeconds: info.format?.duration ? Number(info.format.duration) : null,
    sizeBytes: info.format?.size ? Number(info.format.size) : 0,
  };
}

/**
 * Checks a render against the target format (PRD §8: vertical 9:16, 1080×1920, H.264) plus the
 * expected duration. Platform upload limits are checked separately at publish time, against the
 * platform's current specifications.
 */
export function validateVideo(
  probe: VideoProbe,
  expected: { width: number; height: number; fps: number; durationSeconds: number },
): { ok: boolean; checks: ValidationCheck[] } {
  const checks: ValidationCheck[] = [
    {
      check: 'resolution',
      expected: `${expected.width}x${expected.height}`,
      actual: `${probe.width}x${probe.height}`,
    },
    { check: 'videoCodec', expected: 'h264', actual: String(probe.videoCodec) },
    { check: 'pixelFormat', expected: 'yuv420p', actual: String(probe.pixelFormat) },
    { check: 'frameRate', expected: String(expected.fps), actual: String(probe.frameRate) },
    { check: 'audioCodec', expected: 'aac', actual: String(probe.audioCodec) },
    {
      check: 'duration',
      expected: `${expected.durationSeconds}s ±0.25`,
      actual: `${probe.durationSeconds ?? 'unknown'}s`,
    },
  ].map((c) => ({
    ...c,
    ok:
      c.check === 'duration'
        ? probe.durationSeconds !== null &&
          Math.abs(probe.durationSeconds - expected.durationSeconds) <= 0.25
        : c.expected === c.actual,
  }));
  return { ok: checks.every((c) => c.ok), checks };
}

/**
 * Renders the storyboard as a vertical MP4: one text card per scene (rasterized with resvg, so
 * no FFmpeg text support is needed), concatenated with FFmpeg, with the voice-over or silence.
 * Bit-exact flags make identical inputs produce identical files.
 */
export async function renderVideo(input: RenderInput, tools: MediaTools): Promise<RenderResult> {
  const width = input.width ?? 1080;
  const height = input.height ?? 1920;
  const fps = input.fps ?? 30;
  if (input.scenes.length === 0) throw new RenderError('No scenes to render.', {});
  if (input.scenes.some((s) => !(s.durationSeconds > 0)))
    throw new RenderError('Every scene needs a positive duration.', {});
  const total = input.scenes.reduce((sum, s) => sum + s.durationSeconds, 0);
  const card = {
    width,
    height,
    fontFamily: tools.fontFamily ?? DEFAULT_FONT_FAMILY,
    ...(tools.fontFiles ? { fontFiles: tools.fontFiles } : {}),
  };

  const dir = await mkdtemp(join(tmpdir(), 'aa-render-'));
  try {
    const args = ['-y', '-hide_banner', '-loglevel', 'error'];
    for (const [i, scene] of input.scenes.entries()) {
      const png = join(dir, `card-${i}.png`);
      await writeFile(
        png,
        renderCardPng(
          cardSvg(scene.text, i, { ...card, ...(input.badge ? { badge: input.badge } : {}) }),
          card,
        ),
      );
      args.push(
        '-loop',
        '1',
        '-framerate',
        String(fps),
        '-t',
        String(scene.durationSeconds),
        '-i',
        png,
      );
    }
    if (input.audio) {
      const wav = join(dir, 'voice.wav');
      await writeFile(wav, input.audio);
      args.push('-i', wav);
    } else {
      args.push('-f', 'lavfi', '-t', String(total), '-i', 'anullsrc=r=44100:cl=stereo');
    }
    const n = input.scenes.length;
    const scale = input.scenes
      .map((_, i) => `[${i}:v]scale=${width}:${height},setsar=1,format=yuv420p[v${i}]`)
      .join(';');
    const concat = `${input.scenes.map((_, i) => `[v${i}]`).join('')}concat=n=${n}:v=1:a=0[v]`;
    const audio = `[${n}:a]aresample=44100,apad,atrim=0:${total}[a]`;
    const out = join(dir, 'out.mp4');
    args.push(
      '-filter_complex',
      `${scale};${concat};${audio}`,
      '-map',
      '[v]',
      '-map',
      '[a]',
      '-r',
      String(fps),
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-crf',
      '23',
      '-profile:v',
      'high',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-b:a',
      '128k',
      '-ac',
      '2',
      '-movflags',
      '+faststart',
      '-map_metadata',
      '-1',
      '-fflags',
      '+bitexact',
      '-flags:v',
      '+bitexact',
      '-flags:a',
      '+bitexact',
      '-t',
      String(total),
      out,
    );
    try {
      await run(tools.ffmpegPath, args, { maxBuffer: 10 * 1024 * 1024 });
    } catch (error) {
      const stderr = (error as { stderr?: string }).stderr?.slice(-2000);
      throw new RenderError('FFmpeg failed to render the video.', {
        error: error instanceof Error ? error.message : String(error),
        ...(stderr ? { stderr } : {}),
      });
    }
    const probe = await probeVideo(tools, out);
    const validation = validateVideo(probe, { width, height, fps, durationSeconds: total });
    if (!validation.ok)
      throw new RenderError('The rendered video failed validation.', { probe, validation });
    const content = await readFile(out);
    return {
      content,
      sha256: createHash('sha256').update(content).digest('hex'),
      durationSeconds: probe.durationSeconds ?? total,
      probe,
      validation,
      tools: { ffmpeg: await ffmpegVersion(tools), renderer: RENDERER_VERSION },
    };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
