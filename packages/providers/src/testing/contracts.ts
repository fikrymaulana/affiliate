import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { CapabilityStatus, MarketCode, ProductObservationInput } from '@autopilot/contracts';
import { isProviderError, type ProviderErrorKind } from '../errors.js';
import type {
  AffiliateMarketplaceProvider,
  AnalyticsProvider,
  ContentGenerationInput,
  ContentGenerationProvider,
  MediaGenerationProvider,
  ProductCandidate,
  PublishingProvider,
} from '../interfaces.js';
import { CAPABILITY, MARKET_CURRENCY, type Capability } from '../types.js';

// Contract suites every adapter must pass, mock or real. A real TikTok adapter is accepted only
// when it passes the same suite as the mock it replaces.

type Setup<T> = () => Promise<{ provider: T; teardown?: () => Promise<void> }>;

const MARKETS = MarketCode.options;
const UNAVAILABLE: ProviderErrorKind[] = ['unauthorized', 'scope_not_approved', 'not_supported'];

async function expectProviderError(
  promise: Promise<unknown>,
  kinds: ProviderErrorKind[],
): Promise<void> {
  try {
    await promise;
  } catch (error) {
    expect(isProviderError(error), `expected ProviderError, got ${String(error)}`).toBe(true);
    if (isProviderError(error)) expect(kinds).toContain(error.kind);
    return;
  }
  expect.fail('expected the call to reject with a ProviderError');
}

function expectValidCapabilities(capabilities: Capability[], market: MarketCode | null): void {
  expect(capabilities.length).toBeGreaterThan(0);
  const names = capabilities.map((c) => `${c.name}|${c.accountId ?? ''}`);
  expect(new Set(names).size, 'capability names are unique').toBe(names.length);
  for (const c of capabilities) {
    expect(CapabilityStatus.options).toContain(c.status);
    expect(c.market).toBe(market);
    expect(Number.isNaN(Date.parse(c.checkedAt))).toBe(false);
  }
}

const statusOf = (capabilities: Capability[], name: string) =>
  capabilities.find((c) => c.name === name)?.status;

function expectValidCandidate(
  candidate: ProductCandidate,
  providerId: string,
  market: MarketCode,
): void {
  const { observedAt, categoryHint: _hint, ...observation } = candidate;
  const parsed = ProductObservationInput.safeParse({ ...observation, observedAt });
  expect(parsed.success, JSON.stringify(parsed.error?.issues)).toBe(true);
  expect(candidate.market).toBe(market);
  expect(candidate.currency).toBe(MARKET_CURRENCY[market]);
  expect(candidate.provider).toBe(providerId);
  expect(Date.parse(observedAt)).toBeLessThanOrEqual(Date.now() + 60_000);
}

export function affiliateProviderContract(
  name: string,
  setup: Setup<AffiliateMarketplaceProvider>,
): void {
  describe(`AffiliateMarketplaceProvider contract: ${name}`, () => {
    for (const market of MARKETS) {
      describe(`market ${market}`, () => {
        it('reports valid capabilities for the market', async () => {
          const { provider, teardown } = await setup();
          try {
            expectValidCapabilities(await provider.getCapabilities(market), market);
          } finally {
            await teardown?.();
          }
        });

        it('returns valid, market-scoped candidates or fails explicitly', async () => {
          const { provider, teardown } = await setup();
          try {
            const caps = await provider.getCapabilities(market);
            if (statusOf(caps, CAPABILITY.productSearch) !== 'available') {
              await expectProviderError(provider.searchProducts({ market, limit: 5 }), UNAVAILABLE);
              return;
            }
            const page = await provider.searchProducts({ market, limit: 5 });
            expect(page.items.length).toBeGreaterThan(0);
            expect(page.items.length).toBeLessThanOrEqual(5);
            for (const item of page.items) expectValidCandidate(item, provider.id, market);
          } finally {
            await teardown?.();
          }
        });

        it('paginates without repeating products', async () => {
          const { provider, teardown } = await setup();
          try {
            if (
              statusOf(await provider.getCapabilities(market), CAPABILITY.productSearch) !==
              'available'
            )
              return;
            const seen: string[] = [];
            let cursor: string | undefined;
            for (let i = 0; i < 20; i += 1) {
              const page = await provider.searchProducts({
                market,
                limit: 3,
                ...(cursor ? { cursor } : {}),
              });
              seen.push(...page.items.map((p) => p.externalProductId));
              if (!page.nextCursor) break;
              cursor = page.nextCursor;
            }
            expect(seen.length).toBeGreaterThan(3);
            expect(new Set(seen).size).toBe(seen.length);
          } finally {
            await teardown?.();
          }
        });

        it('looks up a known product and returns null for an unknown one', async () => {
          const { provider, teardown } = await setup();
          try {
            if (
              statusOf(await provider.getCapabilities(market), CAPABILITY.productSearch) !==
              'available'
            )
              return;
            const [first] = (await provider.searchProducts({ market, limit: 1 })).items;
            if (!first) throw new Error('fixture must contain products');
            const found = await provider.getProduct({
              market,
              externalProductId: first.externalProductId,
            });
            expect(found?.externalProductId).toBe(first.externalProductId);
            expect(found?.title).toBe(first.title);
            expect(found?.price).toBe(first.price);
            expect(
              await provider.getProduct({ market, externalProductId: 'does-not-exist' }),
            ).toBeNull();
          } finally {
            await teardown?.();
          }
        });

        it('rejects a malformed cursor as an invalid request', async () => {
          const { provider, teardown } = await setup();
          try {
            if (
              statusOf(await provider.getCapabilities(market), CAPABILITY.productSearch) !==
              'available'
            )
              return;
            await expectProviderError(
              provider.searchProducts({ market, limit: 3, cursor: '%%%not-a-cursor' }),
              ['invalid_request'],
            );
          } finally {
            await teardown?.();
          }
        });

        it('never answers an optional operation it is not authorized for', async () => {
          const { provider, teardown } = await setup();
          try {
            const caps = await provider.getCapabilities(market);
            const lookup = { market, externalProductId: 'any' };
            if (
              provider.getCommissionTerms &&
              statusOf(caps, CAPABILITY.commissionTerms) !== 'available'
            ) {
              await expectProviderError(provider.getCommissionTerms(lookup), UNAVAILABLE);
            }
            if (
              provider.createAffiliateLink &&
              statusOf(caps, CAPABILITY.createLink) !== 'available'
            ) {
              await expectProviderError(
                provider.createAffiliateLink({
                  ...lookup,
                  accountId: 'acc',
                  idempotencyKey: 'contract-key',
                }),
                UNAVAILABLE,
              );
            }
            if (provider.getOrders && statusOf(caps, CAPABILITY.orders) !== 'available') {
              await expectProviderError(
                provider.getOrders({
                  market,
                  accountId: 'acc',
                  from: '2026-12-01',
                  to: '2026-12-02',
                }),
                UNAVAILABLE,
              );
            }
          } finally {
            await teardown?.();
          }
        });

        it('keeps commission terms and orders in the market currency', async () => {
          const { provider, teardown } = await setup();
          try {
            const caps = await provider.getCapabilities(market);
            if (
              provider.getCommissionTerms &&
              statusOf(caps, CAPABILITY.commissionTerms) === 'available'
            ) {
              const { items } = await provider.searchProducts({ market, limit: 10 });
              for (const item of items) {
                const terms = await provider.getCommissionTerms({
                  market,
                  externalProductId: item.externalProductId,
                });
                if (!terms) continue;
                expect(terms.currency).toBe(MARKET_CURRENCY[market]);
                if (terms.commissionRate !== undefined)
                  expect(terms.commissionRate).toBeLessThanOrEqual(1);
              }
            }
            if (provider.getOrders && statusOf(caps, CAPABILITY.orders) === 'available') {
              const { items } = await provider.getOrders({
                market,
                accountId: 'contract-account',
                from: '2026-11-01',
                to: '2026-11-30',
              });
              for (const order of items) expect(order.currency).toBe(MARKET_CURRENCY[market]);
            }
          } finally {
            await teardown?.();
          }
        });
      });
    }
  });
}

const MEDIA = {
  storageKey: 'videos/contract.mp4',
  sha256: createHash('sha256').update('contract').digest('hex'),
  sizeBytes: 1024,
  mimeType: 'video/mp4',
};

export function publishingProviderContract(
  name: string,
  setup: Setup<PublishingProvider>,
  fixture: { accountId: string; market: MarketCode },
): void {
  describe(`PublishingProvider contract: ${name}`, () => {
    it('states draft, direct and product-association capabilities explicitly', async () => {
      const { provider, teardown } = await setup();
      try {
        const caps = await provider.getCapabilities(fixture.accountId, fixture.market);
        expectValidCapabilities(caps, fixture.market);
        for (const capability of [
          CAPABILITY.draftUpload,
          CAPABILITY.directPost,
          CAPABILITY.productAssociation,
        ]) {
          expect(statusOf(caps, capability), capability).toBeDefined();
        }
      } finally {
        await teardown?.();
      }
    });

    it('uploads drafts idempotently and never reports a draft as published', async () => {
      const { provider, teardown } = await setup();
      try {
        const caps = await provider.getCapabilities(fixture.accountId, fixture.market);
        const input = {
          accountId: fixture.accountId,
          market: fixture.market,
          idempotencyKey: 'contract-draft-1',
          media: MEDIA,
        };
        if (!provider.uploadDraft) return;
        if (statusOf(caps, CAPABILITY.draftUpload) !== 'available') {
          await expectProviderError(provider.uploadDraft(input), UNAVAILABLE);
          return;
        }
        const first = await provider.uploadDraft(input);
        const second = await provider.uploadDraft(input);
        expect(second.publishId).toBe(first.publishId);
        if (!provider.getPublishStatus) return;
        for (let i = 0; i < 5; i += 1) {
          const status = await provider.getPublishStatus({
            accountId: fixture.accountId,
            publishId: first.publishId,
          });
          expect(status?.publishId).toBe(first.publishId);
          expect(['processing', 'awaiting_creator_action', 'failed']).toContain(status?.status);
        }
        const byKey = await provider.getPublishStatus({
          accountId: fixture.accountId,
          idempotencyKey: input.idempotencyKey,
        });
        expect(byKey?.publishId).toBe(first.publishId);
      } finally {
        await teardown?.();
      }
    });

    it('rejects direct posting unless it is available, and unknown operations are null', async () => {
      const { provider, teardown } = await setup();
      try {
        const caps = await provider.getCapabilities(fixture.accountId, fixture.market);
        if (provider.publishDirect && statusOf(caps, CAPABILITY.directPost) !== 'available') {
          await expectProviderError(
            provider.publishDirect({
              accountId: fixture.accountId,
              market: fixture.market,
              idempotencyKey: 'contract-direct-1',
              media: MEDIA,
              privacyLevel: 'private',
              commercialContentDisclosure: true,
            }),
            UNAVAILABLE,
          );
        }
        if (provider.getPublishStatus) {
          expect(
            await provider.getPublishStatus({
              accountId: fixture.accountId,
              publishId: 'unknown-publish-id',
            }),
          ).toBeNull();
        }
      } finally {
        await teardown?.();
      }
    });

    it('rejects a media reference without a content hash', async () => {
      const { provider, teardown } = await setup();
      try {
        const caps = await provider.getCapabilities(fixture.accountId, fixture.market);
        if (!provider.uploadDraft || statusOf(caps, CAPABILITY.draftUpload) !== 'available') return;
        await expectProviderError(
          provider.uploadDraft({
            accountId: fixture.accountId,
            market: fixture.market,
            idempotencyKey: 'contract-bad-media',
            media: { ...MEDIA, sha256: 'not-a-hash' },
          }),
          ['invalid_request'],
        );
      } finally {
        await teardown?.();
      }
    });
  });
}

export function analyticsProviderContract(
  name: string,
  setup: Setup<AnalyticsProvider>,
  fixture: {
    accountId: string;
    market: MarketCode;
    providerPostIds: string[];
    from: string;
    to: string;
  },
): void {
  describe(`AnalyticsProvider contract: ${name}`, () => {
    it('reports only consistent, market-currency metrics', async () => {
      const { provider, teardown } = await setup();
      try {
        const caps = await provider.getCapabilities(fixture.accountId, fixture.market);
        expectValidCapabilities(caps, fixture.market);
        if (
          provider.getPublicationMetrics &&
          statusOf(caps, CAPABILITY.videoMetrics) === 'available'
        ) {
          const { items } = await provider.getPublicationMetrics({
            market: fixture.market,
            accountId: fixture.accountId,
            providerPostIds: fixture.providerPostIds,
          });
          expect(items.length).toBeGreaterThan(0);
          for (const snapshot of items) {
            expect(fixture.providerPostIds).toContain(snapshot.providerPostId);
            expect(snapshot.metricWindow.length).toBeGreaterThan(0);
            for (const value of Object.values(snapshot.metrics)) {
              expect(Number.isFinite(value) && value >= 0).toBe(true);
            }
            const { views, productClicks, attributedOrders } = snapshot.metrics;
            if (views !== undefined && productClicks !== undefined)
              expect(productClicks).toBeLessThanOrEqual(views);
            if (productClicks !== undefined && attributedOrders !== undefined) {
              expect(attributedOrders).toBeLessThanOrEqual(productClicks);
            }
            if (snapshot.money)
              expect(snapshot.money.currency).toBe(MARKET_CURRENCY[fixture.market]);
          }
        }
        const range = {
          market: fixture.market,
          accountId: fixture.accountId,
          from: fixture.from,
          to: fixture.to,
        };
        if (provider.getAffiliateOrders && statusOf(caps, CAPABILITY.orders) === 'available') {
          for (const order of (await provider.getAffiliateOrders(range)).items) {
            expect(order.currency).toBe(MARKET_CURRENCY[fixture.market]);
            if (order.settledCommission !== undefined)
              expect(['completed', 'refunded', 'cancelled']).toContain(order.orderStatus);
          }
        }
        if (
          provider.getCommissionStatements &&
          statusOf(caps, CAPABILITY.commissionStatements) === 'available'
        ) {
          for (const statement of (await provider.getCommissionStatements(range)).items) {
            expect(statement.currency).toBe(MARKET_CURRENCY[fixture.market]);
            expect(statement.periodEnd >= statement.periodStart).toBe(true);
          }
        }
      } finally {
        await teardown?.();
      }
    });
  });
}

export function mediaProviderContract(name: string, setup: Setup<MediaGenerationProvider>): void {
  describe(`MediaGenerationProvider contract: ${name}`, () => {
    it('returns hashed assets with synthetic provenance, or fails explicitly', async () => {
      const { provider, teardown } = await setup();
      try {
        const caps = await provider.getCapabilities();
        expectValidCapabilities(caps, null);
        const assets = [];
        if (provider.generateImage) {
          const call = provider.generateImage({
            prompt: 'contract image',
            width: 1080,
            height: 1920,
          });
          if (statusOf(caps, CAPABILITY.imageGeneration) === 'available') assets.push(await call);
          else await expectProviderError(call, UNAVAILABLE);
        }
        if (provider.generateVoice) {
          const call = provider.generateVoice({ text: 'contract voice line', language: 'en-US' });
          if (statusOf(caps, CAPABILITY.voiceGeneration) === 'available') assets.push(await call);
          else await expectProviderError(call, UNAVAILABLE);
        }
        if (provider.generateVideo) {
          const call = provider.generateVideo({
            prompt: 'contract video',
            durationSeconds: 5,
            width: 1080,
            height: 1920,
          });
          if (statusOf(caps, CAPABILITY.videoGeneration) === 'available') assets.push(await call);
          else await expectProviderError(call, UNAVAILABLE);
        }
        for (const asset of assets) {
          expect(asset.sha256).toBe(createHash('sha256').update(asset.content).digest('hex'));
          expect(asset.content.length).toBeGreaterThan(0);
          expect(asset.provenance).toMatchObject({ provider: provider.id, isSynthetic: true });
          expect(asset.provenance.promptHash).toMatch(/^[a-f0-9]{64}$/);
          expect(['generated', 'licensed', 'owned']).toContain(asset.provenance.rights);
        }
      } finally {
        await teardown?.();
      }
    });
  });
}

const FIRST_PERSON = [
  /\bI\s+(tried|tested|use|used|bought|love)\b/i,
  /\bmy\s+(favorite|experience)\b/i,
  /\b(saya|aku)\s+(coba|pakai|beli|suka)\b/i,
];

export function contentProviderContract(
  name: string,
  setup: Setup<ContentGenerationProvider>,
): void {
  describe(`ContentGenerationProvider contract: ${name}`, () => {
    const facts = [
      { text: 'Capacity 350 ml.', evidenceRef: 'obs-1' },
      { text: 'USB-C charging.', evidenceRef: 'obs-2' },
    ];

    for (const language of ['id-ID', 'en-US'] as const) {
      it(`claims only evidenced facts, never in the first person (${language})`, async () => {
        const { provider, teardown } = await setup();
        try {
          const input: ContentGenerationInput = {
            market: language === 'id-ID' ? 'ID' : 'US',
            language,
            angle: 'review',
            promptVersion: 'contract-v1',
            product: { title: 'Portable Blender', facts },
            targetDurationSeconds: 20,
          };
          const out = await provider.generatePackage(input);
          expect(out.provider).toBe(provider.id);
          expect(out.disclosureText.length).toBeGreaterThan(0);
          expect(out.promptHash).toMatch(/^[a-f0-9]{64}$/);
          for (const claim of out.claimEvidence) {
            expect(claim.evidenceRefs.length).toBeGreaterThan(0);
            for (const ref of claim.evidenceRefs)
              expect(facts.map((f) => f.evidenceRef)).toContain(ref);
          }
          expect(out.storyboard.reduce((sum, s) => sum + s.durationSeconds, 0)).toBe(
            input.targetDurationSeconds,
          );
          const text = [
            out.hook,
            out.script,
            out.voiceoverText,
            out.caption,
            ...out.onScreenText,
          ].join(' ');
          for (const pattern of FIRST_PERSON) expect(text).not.toMatch(pattern);
        } finally {
          await teardown?.();
        }
      });
    }

    it('refuses to generate without evidenced facts', async () => {
      const { provider, teardown } = await setup();
      try {
        await expectProviderError(
          provider.generatePackage({
            market: 'US',
            language: 'en-US',
            angle: 'problem',
            promptVersion: 'contract-v1',
            product: { title: 'Anything', facts: [] },
            targetDurationSeconds: 15,
          }),
          ['invalid_request'],
        );
      } finally {
        await teardown?.();
      }
    });
  });
}
