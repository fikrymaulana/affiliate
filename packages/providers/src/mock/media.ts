import type {
  ImageGenerationInput,
  MediaAsset,
  MediaGenerationProvider,
  MediaProvenance,
  VoiceGenerationInput,
} from '../interfaces.js';
import { CAPABILITY, requireCapability, type Capability } from '../types.js';
import { capabilities, Faults, MOCK_ID, sha256, type MockOptions } from './support.js';

const MODEL = 'mock-media-v1';

/**
 * Deterministic placeholder media: SVG test cards for images and silent WAV for voice. Video
 * generation is reported unsupported; videos are rendered by FFmpeg in Phase 5.
 */
export class MockMediaProvider implements MediaGenerationProvider {
  readonly id = MOCK_ID;
  readonly ingestion = 'pull' as const;
  private readonly now: () => Date;
  private readonly faults: Faults;
  private readonly overrides: MockOptions['capabilityOverrides'];

  constructor(options: MockOptions = {}) {
    this.now = options.now ?? (() => new Date());
    this.faults = new Faults(options.faults);
    this.overrides = {
      [CAPABILITY.videoGeneration]: 'not_supported',
      ...options.capabilityOverrides,
    };
  }

  getCapabilities(): Promise<Capability[]> {
    this.faults.before('getCapabilities');
    return Promise.resolve(
      capabilities(
        [CAPABILITY.imageGeneration, CAPABILITY.voiceGeneration, CAPABILITY.videoGeneration],
        null,
        this.now(),
        this.overrides,
      ),
    );
  }

  private provenance(prompt: string): MediaProvenance {
    return {
      provider: this.id,
      model: MODEL,
      promptHash: sha256(prompt),
      generatedAt: this.now().toISOString(),
      rights: 'generated',
      isSynthetic: true,
    };
  }

  async generateImage(input: ImageGenerationInput): Promise<MediaAsset> {
    this.faults.before('generateImage');
    requireCapability(this.id, await this.getCapabilities(), CAPABILITY.imageGeneration);
    const hue = Number.parseInt(sha256(input.prompt).slice(0, 2), 16);
    const svg =
      `<svg xmlns="http://www.w3.org/2000/svg" width="${input.width}" height="${input.height}">` +
      `<rect width="100%" height="100%" fill="hsl(${hue},45%,35%)"/>` +
      `<text x="50%" y="50%" fill="#fff" font-family="sans-serif" font-size="${Math.round(input.width / 12)}" ` +
      `text-anchor="middle">MOCK ${sha256(input.prompt).slice(0, 8)}</text></svg>`;
    const content = Buffer.from(svg, 'utf8');
    return {
      kind: 'image',
      mimeType: 'image/svg+xml',
      content,
      sha256: sha256(content),
      width: input.width,
      height: input.height,
      provenance: this.provenance(input.prompt),
    };
  }

  async generateVoice(input: VoiceGenerationInput): Promise<MediaAsset> {
    this.faults.before('generateVoice');
    requireCapability(this.id, await this.getCapabilities(), CAPABILITY.voiceGeneration);
    const words = input.text.trim().split(/\s+/).filter(Boolean).length;
    const durationSeconds = Math.max(1, Math.round(words / 2.5));
    const content = silentWav(durationSeconds);
    return {
      kind: 'voice',
      mimeType: 'audio/wav',
      content,
      sha256: sha256(content),
      durationSeconds,
      provenance: this.provenance(`${input.language}:${input.voice ?? 'default'}:${input.text}`),
    };
  }
}

/** 16 kHz mono 16-bit PCM silence with a standard RIFF/WAVE header. */
export function silentWav(seconds: number, sampleRate = 16_000): Buffer {
  const dataBytes = seconds * sampleRate * 2;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + dataBytes, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(dataBytes, 40);
  return Buffer.concat([header, Buffer.alloc(dataBytes)]);
}
