import { ProviderError } from '../errors.js';
import type {
  Angle,
  ContentGenerationInput,
  ContentGenerationProvider,
  GeneratedContent,
  GeneratedScene,
} from '../interfaces.js';
import { CAPABILITY, requireCapability, type Capability } from '../types.js';
import { capabilities, Faults, MOCK_ID, sha256, type MockOptions } from './support.js';

const MODEL = 'mock-template-v1';

interface Copy {
  hooks: Record<Angle, (title: string) => string>;
  factLead: string;
  cta: string;
  disclosure: string;
  hashtags: string[];
}

// Template copy states only supplied facts, in the third person, and never claims personal use.
const COPY: Record<'id-ID' | 'en-US', Copy> = {
  'en-US': {
    hooks: {
      problem: (t) => `A quick look at the ${t}`,
      before_after: (t) => `What the ${t} is designed to change`,
      gift: (t) => `A gift idea: the ${t}`,
      hack: (t) => `One way to use the ${t}`,
      review: (t) => `The ${t}: the facts`,
      other: (t) => `Meet the ${t}`,
    },
    factLead: 'According to the listing:',
    cta: 'Details are in the product link.',
    disclosure: 'This post contains affiliate links.',
    hashtags: ['#affiliate', '#productfacts'],
  },
  'id-ID': {
    hooks: {
      problem: (t) => `Kenalan sebentar dengan ${t}`,
      before_after: (t) => `Yang ingin diubah oleh ${t}`,
      gift: (t) => `Ide kado: ${t}`,
      hack: (t) => `Satu cara memakai ${t}`,
      review: (t) => `${t}: faktanya`,
      other: (t) => `Ini dia ${t}`,
    },
    factLead: 'Menurut deskripsi produk:',
    cta: 'Detailnya ada di tautan produk.',
    disclosure: 'Konten ini mengandung tautan afiliasi.',
    hashtags: ['#afiliasi', '#infoproduk'],
  },
};

/**
 * Deterministic template generator. Every factual sentence is one of the input facts, linked to
 * its evidence; no other claims are produced. Output is marked `[mock]` so it is never mistaken
 * for real copy.
 */
export class MockContentProvider implements ContentGenerationProvider {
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
      capabilities([CAPABILITY.contentGeneration], null, this.now(), this.overrides),
    );
  }

  async generatePackage(input: ContentGenerationInput): Promise<GeneratedContent> {
    this.faults.before('generatePackage');
    requireCapability(this.id, await this.getCapabilities(), CAPABILITY.contentGeneration);
    if (input.product.facts.length === 0) {
      throw new ProviderError(
        this.id,
        'invalid_request',
        'at least one evidenced fact is required',
      );
    }
    const copy = COPY[input.language];
    const facts = input.product.facts.slice(0, 3);
    const hook = `[mock] ${copy.hooks[input.angle](input.product.title)}`;
    const factLines = facts.map((fact) => fact.text);
    const script = [hook, copy.factLead, ...factLines, copy.cta].join(' ');

    const sceneCount = facts.length + 2;
    const sceneSeconds = Math.max(1, Math.floor(input.targetDurationSeconds / sceneCount));
    const lines = [hook, ...factLines, copy.cta];
    const storyboard: GeneratedScene[] = lines.map((line, i) => ({
      order: i + 1,
      durationSeconds:
        i === lines.length - 1
          ? input.targetDurationSeconds - sceneSeconds * (lines.length - 1)
          : sceneSeconds,
      visual: i === 0 ? 'Product shot on a plain background' : 'Product detail with on-screen text',
      voiceover: line,
      onScreenText: line,
    }));

    return {
      hook,
      openingVisual: 'Product shot on a plain background',
      script,
      storyboard,
      voiceoverText: lines.join(' '),
      onScreenText: lines,
      caption: `${input.product.title}. ${copy.disclosure}`,
      hashtags: copy.hashtags,
      cta: copy.cta,
      disclosureText: copy.disclosure,
      claimEvidence: facts.map((fact) => ({ claim: fact.text, evidenceRefs: [fact.evidenceRef] })),
      provider: this.id,
      modelVersion: MODEL,
      promptHash: sha256(JSON.stringify(input)),
      usage: { inputTokens: 0, outputTokens: 0, costEstimate: '0.00', currency: 'USD' },
    };
  }
}
