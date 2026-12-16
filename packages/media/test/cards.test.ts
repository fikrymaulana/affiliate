import { describe, expect, it } from 'vitest';
import { cardSvg, layout, validateVideo, wrapText } from '../src/index.js';

describe('wrapText', () => {
  it('wraps on word boundaries without losing words', () => {
    const lines = wrapText('Rated 4.7/5 from 1,200 reviews on the listing.', 20);
    expect(lines.every((l) => l.length <= 20)).toBe(true);
    expect(lines.join(' ')).toBe('Rated 4.7/5 from 1,200 reviews on the listing.');
  });

  it('keeps a word longer than a line whole', () => {
    expect(wrapText('supercalifragilistic word', 5)).toEqual(['supercalifragilistic', 'word']);
  });
});

describe('layout', () => {
  it('shrinks the font for long text instead of truncating', () => {
    const short = layout('Short line', 1080);
    const long = layout('word '.repeat(80), 1080);
    expect(long.fontSize).toBeLessThan(short.fontSize);
    expect(long.lines.join(' ').split(' ').filter(Boolean)).toHaveLength(80);
  });
});

describe('cardSvg', () => {
  const options = { width: 1080, height: 1920, fontFamily: 'Noto Sans' };

  it('escapes markup in scene text', () => {
    const svg = cardSvg('<script>alert("x")</script> & more', 1, options);
    expect(svg).not.toContain('<script>');
    expect(svg).toContain('&lt;script&gt;');
    expect(svg).toContain('&amp; more');
  });

  it('draws the disclosure badge on the first card only', () => {
    expect(cardSvg('a', 0, { ...options, badge: 'Iklan' })).toContain('>Iklan</text>');
    expect(cardSvg('a', 1, { ...options, badge: 'Iklan' })).not.toContain('Iklan');
  });
});

describe('validateVideo', () => {
  const good = {
    width: 1080,
    height: 1920,
    videoCodec: 'h264',
    pixelFormat: 'yuv420p',
    frameRate: 30,
    audioCodec: 'aac',
    durationSeconds: 20.02,
    sizeBytes: 1000,
  };
  const expected = { width: 1080, height: 1920, fps: 30, durationSeconds: 20 };

  it('accepts a conforming render', () => {
    expect(validateVideo(good, expected).ok).toBe(true);
  });

  it.each([
    ['resolution', { width: 1920, height: 1080 }],
    ['videoCodec', { videoCodec: 'hevc' }],
    ['pixelFormat', { pixelFormat: 'yuv444p' }],
    ['audioCodec', { audioCodec: null }],
    ['duration', { durationSeconds: 19.5 }],
  ])('rejects a wrong %s', (check, override) => {
    const result = validateVideo({ ...good, ...override }, expected);
    expect(result.ok).toBe(false);
    expect(result.checks.find((c) => !c.ok)?.check).toBe(check);
  });
});
