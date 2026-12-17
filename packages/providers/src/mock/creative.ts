import type {
  CreativeBrief,
  CreativeConcept,
  CreativeConceptDraft,
  CreativeSceneDraft,
  CreativeStoryboard,
  CreativeStoryboardDraft,
  CreativeStyle,
  CreativeWriter,
} from '@autopilot/contracts';
import { ProviderError } from '../errors.js';
import type { ProviderInfo } from '../types.js';
import { CAPABILITY, requireCapability, type Capability } from '../types.js';
import { capabilities, Faults, MOCK_ID, type MockOptions } from './support.js';

const MODEL = 'mock-creative-v1';
const STYLES: CreativeStyle[] = ['demonstration', 'problem_solution', 'faceless_showcase'];

/**
 * Deterministic creative writer for development and tests. It only restates the supplied facts,
 * cites their evidence, and marks its text `[mock]` so it is never mistaken for real copy.
 */
export class MockCreativeWriter implements CreativeWriter, ProviderInfo {
  readonly id = MOCK_ID;
  readonly ingestion = 'pull' as const;
  private readonly now: () => Date;
  private readonly faults: Faults;
  private readonly overrides: MockOptions['capabilityOverrides'];

  constructor(options: MockOptions = {}) {
    this.now = options.now ?? (() => new Date());
    this.faults = new Faults(options.faults);
    this.overrides = options.capabilityOverrides;
  }

  getCapabilities(): Promise<Capability[]> {
    this.faults.before('getCapabilities');
    return Promise.resolve(
      capabilities([CAPABILITY.creativeWriting], null, this.now(), this.overrides),
    );
  }

  private async check(brief: CreativeBrief) {
    requireCapability(this.id, await this.getCapabilities(), CAPABILITY.creativeWriting);
    // Growth videos have no product: the mock states one general fact for the creator to check.
    if (brief.growth)
      return {
        text: `[mock] A general fact about ${brief.growth.topic || brief.growth.niche || 'the niche'}.`,
        evidenceRef: 'general-knowledge',
        source: 'recorded' as const,
      };
    const fact = brief.product.facts.find((f) => f.source === 'recorded');
    if (!fact)
      throw new ProviderError(this.id, 'invalid_request', 'at least one recorded fact is required');
    return fact;
  }

  async writeConcepts(brief: CreativeBrief & { count: number }) {
    this.faults.before('writeConcepts');
    const fact = await this.check(brief);
    const t = brief.growth
      ? brief.growth.topic || brief.growth.niche || 'this topic'
      : brief.product.title;
    const concepts: CreativeConceptDraft[] = Array.from({ length: brief.count }, (_, i) => {
      const style = brief.settings.style ?? STYLES[i % STYLES.length] ?? 'demonstration';
      return {
        title: `[mock] ${style.replace('_', ' ')} for ${t}`,
        description: `A ${brief.settings.durationSeconds}-second ${style} video about ${t}.`,
        style,
        targetAudience: brief.settings.targetAudience || 'Shoppers comparing options',
        motivation: 'Wants a clear look at the product before buying.',
        angle: `Show ${t} plainly and state one recorded fact.`,
        hook: `[mock] ${t}: one fact in ${brief.settings.durationSeconds} seconds`,
        coreMessage: fact.text,
        usp: { claim: fact.text, evidenceRefs: [fact.evidenceRef] },
        structure: ['Hook', 'Product', 'Fact', 'Call to action'],
        cta: brief.settings.ctaPreference || 'Details are in the product link.',
        durationSeconds: brief.settings.durationSeconds,
        visualStyle: 'Clean tabletop, soft daylight, close-ups of the product',
        rationale: `Uses only the recorded fact (${fact.evidenceRef}).`,
      };
    });
    return { provider: this.id, modelVersion: MODEL, concepts };
  }

  private scene(i: number, seconds: number, line: string, t: string): CreativeSceneDraft {
    return {
      durationSeconds: seconds,
      purpose: ['Hook', 'Product introduction', 'Supporting fact', 'Call to action'][i] ?? 'Detail',
      visual: `${t} on a light wooden table, ${i === 0 ? 'slow push-in' : 'static close-up'}`,
      subject: t,
      action: i === 0 ? 'A hand places the product in frame' : 'The product rests in frame',
      camera: i === 0 ? 'Eye level, slow push-in' : 'Top-down, static',
      environment: 'Light wooden tabletop, plain off-white wall',
      lighting: 'Soft window daylight from the left',
      composition: 'Product centred, vertical 9:16 frame',
      onScreenText: line,
      voiceover: line,
      audio: 'Quiet room tone',
      transition: 'Cut',
      assetsNeeded: 'Product photo',
    };
  }

  async writeStoryboard(brief: CreativeBrief & { concept: CreativeConcept }) {
    this.faults.before('writeStoryboard');
    const fact = await this.check(brief);
    const t = brief.growth
      ? brief.growth.topic || brief.growth.niche || 'this topic'
      : brief.product.title;
    const lines = [brief.concept.hook, `[mock] This is ${t}.`, fact.text, brief.concept.cta];
    const seconds = brief.settings.durationSeconds / lines.length;
    const storyboard: CreativeStoryboardDraft = {
      title: brief.concept.title,
      script: lines.join(' '),
      caption: `${t}.`,
      hashtags: ['#productfacts'],
      cta: brief.concept.cta,
      continuity: {
        subject: 'Only hands appear: plain, no rings or watch',
        product: t,
        wardrobe: 'Plain grey sleeve',
        palette: 'Warm neutrals',
        environment: 'Light wooden tabletop, off-white wall',
      },
      scenes: lines.map((line, i) => this.scene(i, seconds, line, t)),
      claims: [{ claim: fact.text, evidenceRefs: [fact.evidenceRef] }],
    };
    return { provider: this.id, modelVersion: MODEL, storyboard };
  }

  async rewriteScene(
    brief: CreativeBrief & {
      concept: CreativeConcept;
      storyboard: CreativeStoryboard;
      sceneKey: string;
    },
  ) {
    this.faults.before('rewriteScene');
    await this.check(brief);
    const index = brief.storyboard.scenes.findIndex((s) => s.key === brief.sceneKey);
    const current = brief.storyboard.scenes[index];
    if (!current) throw new ProviderError(this.id, 'invalid_request', 'unknown scene');
    const scene = this.scene(
      index,
      current.durationSeconds,
      current.onScreenText,
      brief.growth ? brief.growth.topic || 'this topic' : brief.product.title,
    );
    return {
      provider: this.id,
      modelVersion: MODEL,
      scene: { ...scene, visual: `[mock rewrite] ${scene.visual}` },
    };
  }
}
