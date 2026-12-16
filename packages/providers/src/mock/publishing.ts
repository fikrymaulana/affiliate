import type { CapabilityStatus, MarketCode } from '@autopilot/contracts';
import { ProviderError } from '../errors.js';
import type {
  CreatorInfo,
  DirectPublishInput,
  DraftUploadInput,
  PublishingProvider,
  PublishOperation,
} from '../interfaces.js';
import { CAPABILITY, requireCapability, type Capability, type CapabilityName } from '../types.js';
import { capabilities, Faults, MOCK_ID, sha256, toError, type MockOptions } from './support.js';

interface Operation extends PublishOperation {
  mode: 'draft' | 'direct';
  accountId: string;
  idempotencyKey: string;
  polls: number;
}

/**
 * Simulated publishing. Defaults mirror the documented reality for an unaudited app:
 * draft upload available, direct post pending approval, and product association not supported.
 * Operations are idempotent per account and key, progress over `processingPolls` status checks,
 * and live in memory only.
 */
export class MockPublishingProvider implements PublishingProvider {
  readonly id = MOCK_ID;
  readonly ingestion = 'pull' as const;
  private readonly now: () => Date;
  private readonly faults: Faults;
  private readonly overrides: Partial<Record<CapabilityName, CapabilityStatus>>;
  private readonly processingPolls: number;
  private readonly operations = new Map<string, Operation>();
  private readonly seed: string;

  constructor(options: MockOptions & { processingPolls?: number } = {}) {
    this.seed = options.seed ?? 'mock';
    this.now = options.now ?? (() => new Date());
    this.faults = new Faults(options.faults);
    this.processingPolls = options.processingPolls ?? 1;
    this.overrides = {
      [CAPABILITY.directPost]: 'requires_approval',
      [CAPABILITY.productAssociation]: 'not_supported',
      ...options.capabilityOverrides,
    };
  }

  getCapabilities(accountId: string, market: MarketCode): Promise<Capability[]> {
    this.faults.before('getCapabilities');
    return Promise.resolve(
      capabilities(
        [CAPABILITY.draftUpload, CAPABILITY.directPost, CAPABILITY.productAssociation],
        market,
        this.now(),
        this.overrides,
        accountId,
      ),
    );
  }

  getCreatorInfo(accountId: string): Promise<CreatorInfo> {
    this.faults.before('getCreatorInfo');
    return Promise.resolve({
      accountId,
      displayName: `Mock creator ${accountId.slice(0, 8)}`,
      privacyOptions: ['private', 'followers', 'public'],
      canComment: true,
      maxVideoDurationSeconds: 600,
    });
  }

  private static validateMedia(input: DraftUploadInput): void {
    if (!/^[a-f0-9]{64}$/.test(input.media.sha256) || input.media.sizeBytes <= 0) {
      throw new ProviderError(
        MOCK_ID,
        'invalid_request',
        'media reference must carry a sha256 and a size',
      );
    }
  }

  private submit(
    input: DraftUploadInput,
    mode: 'draft' | 'direct',
    method: string,
  ): PublishOperation {
    const fault = this.faults.before(method);
    const key = `${input.accountId}:${input.idempotencyKey}`;
    let operation = this.operations.get(key);
    if (!operation) {
      operation = {
        publishId: `mock-pub-${sha256(`${this.seed}:${key}`).slice(0, 16)}`,
        status: 'processing',
        mode,
        accountId: input.accountId,
        idempotencyKey: input.idempotencyKey,
        polls: 0,
      };
      this.operations.set(key, operation);
    }
    // The effect has happened; an `uncertain` fault hides the outcome from the caller.
    if (fault) throw toError(method, fault);
    return MockPublishingProvider.view(operation);
  }

  private static view(operation: Operation): PublishOperation {
    return {
      publishId: operation.publishId,
      status: operation.status,
      ...(operation.providerPostId ? { providerPostId: operation.providerPostId } : {}),
      ...(operation.failureReason ? { failureReason: operation.failureReason } : {}),
    };
  }

  async uploadDraft(input: DraftUploadInput): Promise<PublishOperation> {
    requireCapability(
      this.id,
      await this.getCapabilities(input.accountId, input.market),
      CAPABILITY.draftUpload,
    );
    MockPublishingProvider.validateMedia(input);
    return this.submit(input, 'draft', 'uploadDraft');
  }

  async publishDirect(input: DirectPublishInput): Promise<PublishOperation> {
    requireCapability(
      this.id,
      await this.getCapabilities(input.accountId, input.market),
      CAPABILITY.directPost,
    );
    MockPublishingProvider.validateMedia(input);
    const creator = await this.getCreatorInfo(input.accountId);
    if (!creator.privacyOptions.includes(input.privacyLevel)) {
      throw new ProviderError(
        this.id,
        'invalid_request',
        `privacy level ${input.privacyLevel} is not offered to this creator`,
      );
    }
    return this.submit(input, 'direct', 'publishDirect');
  }

  getPublishStatus(input: {
    accountId: string;
    publishId?: string;
    idempotencyKey?: string;
  }): Promise<PublishOperation | null> {
    this.faults.before('getPublishStatus');
    const operation = [...this.operations.values()].find(
      (op) =>
        op.accountId === input.accountId &&
        ((input.publishId && op.publishId === input.publishId) ||
          (input.idempotencyKey && op.idempotencyKey === input.idempotencyKey)),
    );
    if (!operation) return Promise.resolve(null);
    if (operation.status === 'processing' && ++operation.polls >= this.processingPolls) {
      if (operation.mode === 'draft') {
        operation.status = 'awaiting_creator_action';
      } else {
        operation.status = 'published';
        operation.providerPostId = `mock-post-${operation.publishId.slice(-12)}`;
      }
    }
    return Promise.resolve(MockPublishingProvider.view(operation));
  }
}
