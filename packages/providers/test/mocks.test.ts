import { describe, expect, it } from 'vitest';
import {
  CAPABILITY,
  isProviderError,
  MockAffiliateProvider,
  MockAnalyticsProvider,
  MockContentProvider,
  MockMediaProvider,
  MockPublishingProvider,
  ProviderError,
} from '../src/index.js';
import {
  affiliateProviderContract,
  analyticsProviderContract,
  contentProviderContract,
  mediaProviderContract,
  publishingProviderContract,
} from '../src/testing/index.js';

const now = () => new Date('2026-12-16T00:00:00Z');
const MEDIA = { storageKey: 'v.mp4', sha256: 'a'.repeat(64), sizeBytes: 10, mimeType: 'video/mp4' };

affiliateProviderContract('mock', () =>
  Promise.resolve({ provider: new MockAffiliateProvider({ now }) }),
);
publishingProviderContract(
  'mock',
  () => Promise.resolve({ provider: new MockPublishingProvider({ now }) }),
  {
    accountId: 'acc-1',
    market: 'ID',
  },
);
analyticsProviderContract(
  'mock',
  () => Promise.resolve({ provider: new MockAnalyticsProvider({ now }) }),
  {
    accountId: 'acc-1',
    market: 'US',
    providerPostIds: ['post-1', 'post-2'],
    from: '2026-10-01',
    to: '2026-12-15',
  },
);
mediaProviderContract('mock', () => Promise.resolve({ provider: new MockMediaProvider({ now }) }));
contentProviderContract('mock', () =>
  Promise.resolve({ provider: new MockContentProvider({ now }) }),
);

// The contracts must also hold when a mock is configured to lack a capability.
affiliateProviderContract('mock without search access', () =>
  Promise.resolve({
    provider: new MockAffiliateProvider({
      now,
      capabilityOverrides: {
        [CAPABILITY.productSearch]: 'requires_authorization',
        [CAPABILITY.commissionTerms]: 'not_supported',
        [CAPABILITY.createLink]: 'requires_approval',
        [CAPABILITY.orders]: 'unknown',
      },
    }),
  }),
);

describe('mock determinism', () => {
  it('produces the same catalog for the same seed and a different one for another seed', async () => {
    const a = await new MockAffiliateProvider({ seed: 's1', now }).searchProducts({
      market: 'ID',
      limit: 10,
    });
    const b = await new MockAffiliateProvider({ seed: 's1', now }).searchProducts({
      market: 'ID',
      limit: 10,
    });
    const c = await new MockAffiliateProvider({ seed: 's2', now }).searchProducts({
      market: 'ID',
      limit: 10,
    });
    expect(b).toEqual(a);
    expect(c.items.map((p) => p.title)).not.toEqual(a.items.map((p) => p.title));
  });

  it('uses unresolvable .invalid URLs and labels evidence as mock', async () => {
    const { items } = await new MockAffiliateProvider({ now }).searchProducts({
      market: 'US',
      limit: 40,
    });
    for (const item of items) {
      expect(new URL(item.sourceUrl).hostname).toBe('mock.invalid');
      expect(item.evidenceType).toBe('mock');
    }
    expect(
      items.some((p) => p.commissionRate === undefined),
      'some commission data is unknown',
    ).toBe(true);
  });
});

describe('fault injection', () => {
  it.each([
    'unauthorized',
    'scope_not_approved',
    'not_supported',
    'rate_limited',
    'transient',
    'invalid_request',
  ] as const)('raises %s as a classified ProviderError', async (kind) => {
    const provider = new MockAffiliateProvider({
      now,
      faults: { searchProducts: { kind, retryAfterMs: 50 } },
    });
    const error = await provider
      .searchProducts({ market: 'ID', limit: 1 })
      .catch((e: unknown) => e);
    expect(isProviderError(error)).toBe(true);
    expect((error as ProviderError).kind).toBe(kind);
    expect((error as ProviderError).retryable).toBe(
      kind === 'rate_limited' || kind === 'transient',
    );
  });

  it('recovers after the planned number of failures', async () => {
    const provider = new MockAffiliateProvider({
      now,
      faults: { searchProducts: { kind: 'transient', times: 2 } },
    });
    await expect(provider.searchProducts({ market: 'ID', limit: 1 })).rejects.toThrow(
      ProviderError,
    );
    await expect(provider.searchProducts({ market: 'ID', limit: 1 })).rejects.toThrow(
      ProviderError,
    );
    await expect(provider.searchProducts({ market: 'ID', limit: 1 })).resolves.toMatchObject({
      items: [expect.anything()],
    });
  });

  it('applies an uncertain upload, so reconciliation can find it by idempotency key', async () => {
    const provider = new MockPublishingProvider({
      now,
      faults: { uploadDraft: { kind: 'uncertain', times: 1 } },
    });
    const input = {
      accountId: 'acc',
      market: 'ID' as const,
      idempotencyKey: 'pub-1',
      media: MEDIA,
    };
    const error = await provider.uploadDraft(input).catch((e: unknown) => e);
    expect((error as ProviderError).kind).toBe('uncertain');
    expect((error as ProviderError).retryable).toBe(false);
    const reconciled = await provider.getPublishStatus({
      accountId: 'acc',
      idempotencyKey: 'pub-1',
    });
    expect(reconciled?.publishId).toMatch(/^mock-pub-/);
    // A retry with the same key after reconciling does not create a second upload.
    expect((await provider.uploadDraft(input)).publishId).toBe(reconciled?.publishId);
  });
});

describe('mock publishing defaults', () => {
  it('mirrors an unaudited app: draft available, direct pending, no product association', async () => {
    const caps = await new MockPublishingProvider({ now }).getCapabilities('acc', 'US');
    expect(Object.fromEntries(caps.map((c) => [c.name, c.status]))).toEqual({
      [CAPABILITY.draftUpload]: 'available',
      [CAPABILITY.directPost]: 'requires_approval',
      [CAPABILITY.productAssociation]: 'not_supported',
    });
  });

  it('publishes directly only when enabled, and only with an offered privacy level', async () => {
    const provider = new MockPublishingProvider({
      now,
      capabilityOverrides: { [CAPABILITY.directPost]: 'available' },
    });
    const input = {
      accountId: 'acc',
      market: 'US' as const,
      idempotencyKey: 'd-1',
      media: MEDIA,
      privacyLevel: 'everyone-forever',
      commercialContentDisclosure: true,
    };
    await expect(provider.publishDirect(input)).rejects.toMatchObject({ kind: 'invalid_request' });
    const op = await provider.publishDirect({ ...input, privacyLevel: 'public' });
    expect(op.status).toBe('processing');
    const published = await provider.getPublishStatus({
      accountId: 'acc',
      publishId: op.publishId,
    });
    expect(published?.status).toBe('published');
    expect(published?.providerPostId).toMatch(/^mock-post-/);
  });
});

describe('mock media', () => {
  it('produces a valid WAV whose duration follows the text length', async () => {
    const voice = await new MockMediaProvider({ now }).generateVoice({
      text: 'one two three four five',
      language: 'en-US',
    });
    expect(voice.content.subarray(0, 4).toString()).toBe('RIFF');
    expect(voice.content.subarray(8, 12).toString()).toBe('WAVE');
    expect(voice.durationSeconds).toBe(2);
    expect(voice.content.length).toBe(44 + 2 * 16_000 * 2);
  });
});
