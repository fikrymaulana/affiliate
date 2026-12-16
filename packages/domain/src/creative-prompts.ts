import type {
  CreativePromptSet,
  CreativeScene,
  CreativeStoryboard,
  CreativeStyle,
  VideoPromptTarget,
} from '@autopilot/contracts';

// Prompt adapters turn one storyboard into prompts for a specific external video tool. They only
// reformat what the storyboard says: no API calls, no new facts. Tool behaviour cited here comes
// from docs/CREATIVE-STUDIO.md (sources checked 2026-12-17); change both together.

export interface PromptAsset {
  fileName: string;
  kind: string;
}

export interface PromptInput {
  storyboard: CreativeStoryboard;
  storyboardRevision: number;
  style: CreativeStyle | null;
  aspectRatio: '9:16';
  /** Files attached to each scene, by scene key. */
  sceneAssets: Record<string, PromptAsset[]>;
  /** Product photos and logos attached to the project rather than one scene. */
  projectAssets: PromptAsset[];
}

export interface PromptAdapter {
  readonly target: VideoPromptTarget;
  readonly label: string;
  readonly version: string;
  format(input: PromptInput): CreativePromptSet;
}

const time = (seconds: number) => {
  const s = Math.round(seconds * 10) / 10;
  const whole = Math.floor(s);
  const tenth = Math.round((s - whole) * 10);
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}${tenth ? `.${tenth}` : ''}`;
};
const secs = (n: number) => `${Math.round(n * 10) / 10} s`;
const line = (label: string, value: string) => (value.trim() ? `${label}: ${value.trim()}` : '');
const lines = (...parts: string[]) => parts.filter(Boolean).join('\n');

const sceneLabel = (scene: CreativeScene) =>
  `Scene ${scene.number} · ${time(scene.startSeconds)}–${time(scene.endSeconds)} · ${scene.purpose || 'Shot'}`;

/** Things no clip should contain, whatever the tool. Phrased inline: none of the tools documents a separate negative-prompt field. */
function avoidList(style: CreativeStyle | null): string[] {
  return [
    'text, captions, subtitles, logos or watermarks inside the footage (they are added in editing)',
    'any change to the product’s shape, colour, labels or size between shots',
    'extra products or brands that are not described',
    ...(style === 'faceless_showcase' ? ['faces: show hands and the product only'] : []),
  ];
}

function references(input: PromptInput, scene: CreativeScene): string[] {
  const attached = (input.sceneAssets[scene.key] ?? []).map(
    (a) => `${a.fileName} (${a.kind.replace('_', ' ')}, attached to this scene)`,
  );
  const shared = input.projectAssets.map((a) => `${a.fileName} (${a.kind.replace('_', ' ')})`);
  const needed = scene.assetsNeeded.trim() ? [`Still needed: ${scene.assetsNeeded.trim()}`] : [];
  return [...attached, ...shared, ...needed].slice(0, 10);
}

function continuityBlock(sb: CreativeStoryboard): string {
  const c = sb.continuity;
  return lines(
    line('Subject', c.subject),
    line('Product', c.product),
    line('Wardrobe', c.wardrobe),
    line('Colour palette', c.palette),
    line('Environment', c.environment),
  );
}

function editingNotes(sb: CreativeStoryboard): string {
  const text = sb.scenes
    .filter((s) => s.onScreenText.trim() || s.voiceover.trim())
    .map((s) =>
      lines(
        `${time(s.startSeconds)}–${time(s.endSeconds)}`,
        line('  On-screen text', s.onScreenText),
        line('  Voice-over', s.voiceover),
      ),
    )
    .join('\n');
  return text ? `\n\nAdd in editing:\n${text}` : '';
}

const MAX_FLOW_CLIP = 8;

export const googleFlowAdapter: PromptAdapter = {
  target: 'google_flow',
  label: 'Google Flow',
  version: 'flow-v1',
  format(input) {
    const sb = input.storyboard;
    const avoid = avoidList(input.style);
    const master = lines(
      `Google Flow project: ${sb.title}`,
      `Format: vertical ${input.aspectRatio}, ${sb.scenes.length} scenes, ${secs(sb.scenes.at(-1)?.endSeconds ?? 0)} in total.`,
      '',
      'Keep these identical in every clip:',
      continuityBlock(sb),
      '',
      'Ingredients: upload the product photos below as Ingredients and reuse the same ones in every clip, so the product looks the same throughout.',
      ...input.projectAssets.map((a) => `- ${a.fileName}`),
      '',
      `Do not show: ${avoid.join('; ')}.`,
    );
    const scenes = sb.scenes.map((scene) => ({
      sceneKey: scene.key,
      label: sceneLabel(scene),
      prompt: lines(
        `Vertical ${input.aspectRatio} clip, about ${secs(scene.durationSeconds)}.`,
        line('Shot', [scene.camera, scene.composition].filter(Boolean).join('. ')),
        line('Subject', scene.subject),
        line('Action', scene.action),
        line('Scene', scene.visual),
        line('Setting', scene.environment),
        line('Lighting', scene.lighting),
        line(
          'Style',
          sb.continuity.palette ? `${sb.continuity.palette}, consistent with the other clips` : '',
        ),
        line('Sound', scene.audio ? `${scene.audio}. No spoken dialogue` : 'No spoken dialogue'),
        line('Continuity', `${sb.continuity.product}; ${sb.continuity.environment}`),
        `Do not show: ${avoid.join('; ')}.`,
        scene.durationSeconds > MAX_FLOW_CLIP
          ? `This scene is longer than one clip: generate the first part, then extend it in Scenebuilder until it reaches ${secs(scene.durationSeconds)}.`
          : '',
      ),
      references: references(input, scene),
    }));
    const assembly = lines(
      'In Scenebuilder, add the clips in scene order, trim each to its length, then export the sequence.',
      'Generate a clip again with the same Ingredients if the product changes appearance.',
      'Voice-over and on-screen text are not generated in the clips: add them in your editor (for example the TikTok editor).',
    );
    return {
      target: 'google_flow',
      basedOnStoryboard: input.storyboardRevision,
      master,
      scenes,
      assembly: assembly + editingNotes(sb),
    };
  },
};

export const geminiVeoAdapter: PromptAdapter = {
  target: 'gemini_veo',
  label: 'Gemini / Veo',
  version: 'gemini-veo-v1',
  format(input) {
    const sb = input.storyboard;
    const avoid = avoidList(input.style);
    const master = lines(
      `Video: ${sb.title}`,
      `Aspect ratio: set ${input.aspectRatio} (portrait) in the tool's settings; the prompt alone does not set it.`,
      `Clip lengths: Veo 3.1 makes 4, 6 or 8 s clips; Gemini Omni Flash makes 3 to 15 s. Generate one clip per scene.`,
      'Reference images: attach the same product photos to every scene (Veo 3.1 accepts up to 3, Gemini Omni Flash up to 6).',
      '',
      'Continuity, repeated in every scene prompt:',
      continuityBlock(sb),
    );
    const scenes = sb.scenes.map((scene) => ({
      sceneKey: scene.key,
      label: sceneLabel(scene),
      prompt: lines(
        `In a single continuous shot, ${scene.visual.replace(/\.$/, '')}.`,
        line('Subject', scene.subject),
        line('Action', scene.action),
        line('Setting', scene.environment),
        line('Camera', scene.camera),
        line('Composition', scene.composition),
        line('Ambiance', [scene.lighting, sb.continuity.palette].filter(Boolean).join(', ')),
        line(
          'Audio',
          scene.audio ? `${scene.audio}. No dialogue and no music` : 'No dialogue and no music',
        ),
        `Duration: ${secs(scene.durationSeconds)}.`,
        line(
          'Keep consistent',
          `${sb.continuity.subject}; ${sb.continuity.product}; ${sb.continuity.wardrobe}`,
        ),
        `Do not include: ${avoid.join('; ')}.`,
      ),
      references: references(input, scene),
    }));
    const assembly = lines(
      'Join the clips in scene order in your editor and trim each to its length.',
      'With Gemini Omni Flash you can instead extend one clip across turns (each extension adds 3 to 10 s, up to 30 s in total); add "Keep everything else the same" to each extension prompt.',
      'Add the voice-over and on-screen text in editing.',
    );
    return {
      target: 'gemini_veo',
      basedOnStoryboard: input.storyboardRevision,
      master,
      scenes,
      assembly: assembly + editingNotes(sb),
    };
  },
};

export const genericAdapter: PromptAdapter = {
  target: 'generic',
  label: 'Any video tool',
  version: 'generic-v1',
  format(input) {
    const sb = input.storyboard;
    const avoid = avoidList(input.style);
    const master = lines(
      `${sb.title}: vertical ${input.aspectRatio} video, ${secs(sb.scenes.at(-1)?.endSeconds ?? 0)}, ${sb.scenes.length} shots.`,
      '',
      'Continuity for every shot:',
      continuityBlock(sb),
      '',
      `Avoid in every shot: ${avoid.join('; ')}.`,
    );
    const scenes = sb.scenes.map((scene) => ({
      sceneKey: scene.key,
      label: sceneLabel(scene),
      prompt: lines(
        `Shot ${scene.number} of ${sb.scenes.length}, ${secs(scene.durationSeconds)}, vertical ${input.aspectRatio}.`,
        line('What we see', scene.visual),
        line('Subject', scene.subject),
        line('Action', scene.action),
        line('Setting', scene.environment),
        line('Lighting', scene.lighting),
        line('Camera', scene.camera),
        line('Composition', scene.composition),
        line('Sound', scene.audio),
        line('Transition out', scene.transition),
        `Avoid: ${avoid.join('; ')}.`,
      ),
      references: references(input, scene),
    }));
    return {
      target: 'generic',
      basedOnStoryboard: input.storyboardRevision,
      master,
      scenes,
      assembly:
        'Join the shots in order, trim each to its length, then add the voice-over and on-screen text.' +
        editingNotes(sb),
    };
  },
};

export const PROMPT_ADAPTERS: Record<VideoPromptTarget, PromptAdapter> = {
  google_flow: googleFlowAdapter,
  gemini_veo: geminiVeoAdapter,
  generic: genericAdapter,
};

/** Copy-ready text of a whole prompt set: master, then each scene, then assembly. */
export function promptSetText(set: CreativePromptSet): string {
  return [
    set.master,
    ...set.scenes.map(
      (s) =>
        `--- ${s.label} ---\n${s.prompt}${s.references.length ? `\nReferences:\n${s.references.map((r) => `- ${r}`).join('\n')}` : ''}`,
    ),
    `--- Assembly ---\n${set.assembly}`,
  ].join('\n\n');
}
