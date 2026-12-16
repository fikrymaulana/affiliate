import { describe, expect, it } from 'vitest';
import { renderVideo, RenderError } from '../src/index.js';

// Requires ffmpeg and ffprobe on PATH (podman/compose environments and the worker image have them).
const tools = {
  ffmpegPath: process.env.FFMPEG_PATH ?? 'ffmpeg',
  ffprobePath: process.env.FFPROBE_PATH ?? 'ffprobe',
};

describe('renderVideo (FFmpeg)', () => {
  it('renders a valid vertical H.264/AAC video with a silent track when there is no voice-over', async () => {
    const result = await renderVideo(
      {
        scenes: [
          { durationSeconds: 2, text: 'One' },
          { durationSeconds: 1, text: 'Two' },
        ],
        badge: 'Ad',
      },
      tools,
    );
    expect(result.validation.ok).toBe(true);
    expect(result.probe).toMatchObject({
      width: 1080,
      height: 1920,
      videoCodec: 'h264',
      audioCodec: 'aac',
      frameRate: 30,
    });
    expect(result.durationSeconds).toBeCloseTo(3, 1);
    expect(result.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(result.tools.renderer).toBe('text-cards-v1');
  });

  it('rejects an empty storyboard and non-positive durations', async () => {
    await expect(renderVideo({ scenes: [] }, tools)).rejects.toBeInstanceOf(RenderError);
    await expect(
      renderVideo({ scenes: [{ durationSeconds: 0, text: 'x' }] }, tools),
    ).rejects.toThrow(/positive duration/);
  });

  it('reports a missing FFmpeg binary as a render error with the cause', async () => {
    const error = await renderVideo(
      { scenes: [{ durationSeconds: 1, text: 'x' }] },
      { ...tools, ffmpegPath: '/nonexistent/ffmpeg' },
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RenderError);
    expect((error as RenderError).report.error).toMatch(/ENOENT/);
  });
});
