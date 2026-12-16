import { createHash } from 'node:crypto';
import type { CapabilityStatus, MarketCode } from '@autopilot/contracts';
import { ProviderError, type ProviderErrorKind } from '../errors.js';
import type { Capability, CapabilityName } from '../types.js';

export const MOCK_ID = 'mock';
/** `.invalid` is reserved (RFC 2606): mock URLs can never resolve to a real site. */
export const MOCK_ORIGIN = 'https://mock.invalid';

export function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

/** Deterministic 32-bit integer from any string key. */
export function hashInt(key: string): number {
  return createHash('sha256').update(key).digest().readUInt32BE(0);
}

/** Deterministic PRNG (mulberry32) seeded from a string. */
export function seededRandom(seed: string): () => number {
  let state = hashInt(seed);
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface FaultSpec {
  kind: ProviderErrorKind;
  /** How many calls fail before the method recovers. Default: every call. */
  times?: number;
  retryAfterMs?: number;
}

/** method name → fault, e.g. `{ searchProducts: { kind: 'rate_limited', times: 1 } }`. */
export type FaultPlan = Record<string, FaultSpec>;

/**
 * Fault injection for mocks. `take` consumes one failure for the method, if any is planned.
 * Callers throw it before doing the work, except `uncertain`, which mocks raise after the
 * effect has happened, as a real timeout would.
 */
export class Faults {
  private readonly remaining = new Map<string, number>();
  private readonly plan: FaultPlan;

  constructor(plan: FaultPlan = {}) {
    this.plan = plan;
    for (const [method, spec] of Object.entries(plan))
      this.remaining.set(method, spec.times ?? Infinity);
  }

  take(method: string): FaultSpec | undefined {
    const spec = this.plan[method];
    const left = this.remaining.get(method) ?? 0;
    if (!spec || left <= 0) return undefined;
    this.remaining.set(method, left - 1);
    return spec;
  }

  /** Throws the planned fault for `method` unless it is `uncertain` (which is returned). */
  before(method: string): FaultSpec | undefined {
    const fault = this.take(method);
    if (fault && fault.kind !== 'uncertain') throw toError(method, fault);
    return fault;
  }
}

export function toError(method: string, fault: FaultSpec): ProviderError {
  return new ProviderError(MOCK_ID, fault.kind, `mock fault injected in ${method}: ${fault.kind}`, {
    ...(fault.retryAfterMs !== undefined ? { retryAfterMs: fault.retryAfterMs } : {}),
  });
}

export function capabilities(
  names: CapabilityName[],
  market: MarketCode | null,
  now: Date,
  overrides: Partial<Record<CapabilityName, CapabilityStatus>> = {},
  accountId?: string,
): Capability[] {
  return names.map((name) => ({
    name,
    status: overrides[name] ?? 'available',
    market,
    ...(accountId ? { accountId } : {}),
    checkedAt: now.toISOString(),
    notes: 'Mock provider: deterministic test data, never real platform access.',
  }));
}

export function money(value: number, market: MarketCode): string {
  return (market === 'ID' ? Math.round(value / 100) * 100 : value).toFixed(2);
}

export interface MockOptions {
  seed?: string;
  now?: () => Date;
  faults?: FaultPlan;
  capabilityOverrides?: Partial<Record<CapabilityName, CapabilityStatus>>;
}
