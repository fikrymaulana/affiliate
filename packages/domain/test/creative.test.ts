import { describe, expect, it } from 'vitest';
import { CreativePromptSet, type CreativeStoryboard } from '@autopilot/contracts';
import {
  fitDurations,
  normalizeConcepts,
  normalizeStoryboard,
  PROMPT_ADAPTERS,
  promptSetText,
  retime,
  sniffMedia,
} from '../src/index.js';

const sceneDraft = (seconds: number, visual = 'A hand places the power bank on a desk') => ({
  durationSeconds: seconds,
  purpose: 'Hook',
  visual,
  subject: 'Black power bank',
  action: 'Placed on the desk',
  camera: 'Top-down, static',
  environment: 'Oak desk',
  lighting: 'Window daylight',
  composition: 'Centred',
  onScreenText: 'Rp249.000',
  voiceover: 'Power bank ini harganya Rp249.000.',
  audio: 'Soft desk tap',
  transition: 'Cut',
  assetsNeeded: 'Front photo',
});

const draft = {
  title: 'Power bank in 15 s',
  script: 'Power bank ini harganya Rp249.000.',
  caption: 'Power bank',
  hashtags: ['#powerbank'],
  cta: 'Cek tautan produk.',
  continuity: {
    subject: 'Hands only',
    product: 'Black power bank',
    wardrobe: 'Grey sleeve',
    palette: 'Warm neutrals',
    environment: 'Oak desk',
  },
  scenes: [sceneDraft(3), sceneDraft(5), sceneDraft(4), sceneDraft(12)],
  claims: [
    { claim: 'Listed at Rp249.000', evidenceRefs: ['obs-1', 'invented'] },
    { claim: 'Charges a laptop', evidenceRefs: ['invented'] },
  ],
};

describe('storyboard normalization', () => {
  it('fits scene lengths to the target total in half seconds', () => {
    const d = fitDurations([3, 5, 4, 12], 30);
    expect(d.reduce((a, b) => a + b, 0)).toBe(30);
    expect(d.every((x) => x * 2 === Math.round(x * 2) && x >= 1)).toBe(true);
    expect(fitDurations([0, Number.NaN], 15).reduce((a, b) => a + b, 0)).toBe(15);
  });

  it('assigns keys and a consistent timeline, and keeps only claims backed by known evidence', () => {
    const sb = normalizeStoryboard(draft, 'c1', 30, new Set(['obs-1']));
    expect(sb.scenes.map((s) => s.key)).toEqual(['s1', 's2', 's3', 's4']);
    expect(sb.scenes[0]?.startSeconds).toBe(0);
    for (let i = 1; i < sb.scenes.length; i++)
      expect(sb.scenes[i]?.startSeconds).toBe(sb.scenes[i - 1]?.endSeconds);
    expect(sb.scenes.at(-1)?.endSeconds).toBe(30);
    expect(sb.claims).toEqual([{ claim: 'Listed at Rp249.000', evidenceRefs: ['obs-1'] }]);
  });

  it('recomputes the timeline after an edit', () => {
    const sb = normalizeStoryboard(draft, 'c1', 30, new Set(['obs-1']));
    const edited = retime(sb.scenes.map((s, i) => (i === 0 ? { ...s, durationSeconds: 10 } : s)));
    expect(edited[1]?.startSeconds).toBe(10);
  });

  it('marks a concept whose selling point cites nothing recorded', () => {
    const [c] = normalizeConcepts(
      [
        {
          title: 'x'.repeat(500),
          description: '',
          style: 'demonstration',
          targetAudience: '',
          motivation: '',
          angle: '',
          hook: 'Hook',
          coreMessage: '',
          usp: { claim: 'Best in Indonesia', evidenceRefs: ['made-up'] },
          structure: [],
          cta: '',
          durationSeconds: 37,
          visualStyle: '',
          rationale: '',
        },
      ],
      new Set(['obs-1']),
    );
    expect(c?.id).toBe('c1');
    expect(c?.title).toHaveLength(120);
    expect(c?.durationSeconds).toBe(30);
    expect(c?.usp.evidenceRefs).toEqual(['unsupported']);
  });
});

describe('prompt adapters', () => {
  const storyboard: CreativeStoryboard = normalizeStoryboard(draft, 'c1', 30, new Set(['obs-1']));
  const input = {
    storyboard,
    storyboardRevision: 3,
    style: 'faceless_showcase' as const,
    aspectRatio: '9:16' as const,
    sceneAssets: { s2: [{ fileName: 'side.jpg', kind: 'product_image' }] },
    projectAssets: [{ fileName: 'front.png', kind: 'product_image' }],
  };

  it.each(Object.values(PROMPT_ADAPTERS))(
    '$label: one valid prompt per scene, with continuity',
    (adapter) => {
      const set = CreativePromptSet.parse(adapter.format(input));
      expect(set.target).toBe(adapter.target);
      expect(set.basedOnStoryboard).toBe(3);
      expect(set.scenes.map((s) => s.sceneKey)).toEqual(['s1', 's2', 's3', 's4']);
      for (const s of set.scenes) {
        expect(s.prompt).toContain('Black power bank');
        // Text is added in editing, never generated into the footage; faceless means no faces.
        expect(s.prompt).toMatch(/text, captions/);
        expect(s.prompt).toMatch(/faces/);
        // The voice-over is not spoken in the generated clips.
        expect(s.prompt).not.toContain('Power bank ini harganya');
      }
      expect(set.scenes[1]?.references).toContain(
        'side.jpg (product image, attached to this scene)',
      );
      expect(set.master).toContain('9:16');
      expect(set.assembly).toContain('Power bank ini harganya Rp249.000.');
      expect(promptSetText(set)).toContain(`--- ${set.scenes[0]?.label} ---`);
    },
  );

  it('Google Flow: tells you to extend a scene longer than one clip in Scenebuilder', () => {
    const set = PROMPT_ADAPTERS.google_flow.format(input);
    const long = storyboard.scenes.findIndex((s) => s.durationSeconds > 8);
    expect(long).toBeGreaterThanOrEqual(0);
    expect(set.scenes[long]?.prompt).toContain('Scenebuilder');
    expect(set.master).toContain('Ingredients');
  });

  it('Gemini / Veo: states clip lengths per model and that the aspect ratio is a setting', () => {
    const set = PROMPT_ADAPTERS.gemini_veo.format(input);
    expect(set.master).toMatch(
      /Veo 3\.1 makes 4, 6 or 8 s clips; Gemini Omni Flash makes 3 to 15 s/,
    );
    expect(set.master).toMatch(/settings/);
    expect(set.scenes[0]?.prompt).toMatch(/^In a single continuous shot/);
  });
});

describe('upload type detection', () => {
  it('trusts the bytes, not the name', () => {
    expect(sniffMedia(Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'))?.mime).toBe(
      'image/png',
    );
    expect(sniffMedia(Buffer.from('000000186674797069736f6d00000200', 'hex'))?.mime).toBe(
      'video/mp4',
    );
    expect(sniffMedia(Buffer.from('00000014667479707174202000000000', 'hex'))?.mime).toBe(
      'video/quicktime',
    );
    expect(sniffMedia(Buffer.from('<svg onload=alert(1)></svg>'))).toBeNull();
  });
});
