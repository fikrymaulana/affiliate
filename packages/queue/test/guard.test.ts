import { DelayedError, type Job } from 'bullmq';
import { describe, expect, it, vi } from 'vitest';
import { guardProcessor } from '../src/index.js';

function fakeJob() {
  const moveToDelayed = vi.fn((_timestamp: number, _token?: string) => Promise.resolve());
  const job = { id: '1', queueName: 'q', moveToDelayed } as unknown as Job<unknown, string>;
  return { job, moveToDelayed };
}

describe('guardProcessor', () => {
  it('runs the processor when jobs are enabled', async () => {
    const processor = vi.fn(() => Promise.resolve('done'));
    const guarded = guardProcessor({ isPaused: () => Promise.resolve(false) }, processor);
    const { job, moveToDelayed } = fakeJob();
    await expect(guarded(job, 'token')).resolves.toBe('done');
    expect(moveToDelayed).not.toHaveBeenCalled();
  });

  it('defers the job without running it when paused', async () => {
    const processor = vi.fn(() => Promise.resolve('done'));
    const guarded = guardProcessor(
      { isPaused: () => Promise.resolve(true), pauseDelayMs: 5_000 },
      processor,
    );
    const { job, moveToDelayed } = fakeJob();
    const before = Date.now();
    await expect(guarded(job, 'token')).rejects.toBeInstanceOf(DelayedError);
    expect(processor).not.toHaveBeenCalled();
    const [timestamp, token] = moveToDelayed.mock.calls[0] ?? [];
    expect(token).toBe('token');
    expect(timestamp).toBeGreaterThanOrEqual(before + 5_000);
  });
});
