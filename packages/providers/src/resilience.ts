import { isProviderError, ProviderError } from './errors.js';

export interface RetryPolicy {
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
}

export const DEFAULT_RETRY: RetryPolicy = { maxAttempts: 4, baseDelayMs: 500, maxDelayMs: 30_000 };

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Runs `fn`, retrying only ProviderErrors the provider marked retryable (transient, rate-limited).
 * Unauthorized, not-supported, invalid and uncertain outcomes are rethrown at once: an uncertain
 * write must be reconciled, never repeated. A rate limit asking for a longer wait than
 * `maxDelayMs` is rethrown so the job can be rescheduled instead of blocking a worker.
 */
export async function callWithRetry<T>(
  fn: () => Promise<T>,
  options: {
    policy?: RetryPolicy;
    sleep?: (ms: number) => Promise<void>;
    onRetry?: (error: ProviderError, attempt: number, delayMs: number) => void;
  } = {},
): Promise<T> {
  const policy = options.policy ?? DEFAULT_RETRY;
  const wait = options.sleep ?? sleep;
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await fn();
    } catch (error) {
      if (!isProviderError(error) || !error.retryable || attempt >= policy.maxAttempts) throw error;
      const backoff = Math.min(policy.baseDelayMs * 2 ** (attempt - 1), policy.maxDelayMs);
      const delay = error.retryAfterMs ?? backoff;
      if (delay > policy.maxDelayMs) throw error;
      options.onRetry?.(error, attempt, delay);
      await wait(delay);
    }
  }
}

type BreakerState = 'closed' | 'open' | 'half_open';

/**
 * Per-provider circuit breaker. Consecutive retryable failures open it; while open, calls fail
 * fast with a transient error. After `resetAfterMs` one trial call is let through. Errors that
 * say nothing about provider health (unauthorized, invalid input, …) do not count.
 */
export class CircuitBreaker {
  private state: BreakerState = 'closed';
  private failures = 0;
  private openedAt = 0;
  private trialInFlight = false;
  private readonly provider: string;
  private readonly failureThreshold: number;
  private readonly resetAfterMs: number;
  private readonly now: () => number;

  constructor(options: {
    provider: string;
    failureThreshold?: number;
    resetAfterMs?: number;
    now?: () => number;
  }) {
    this.provider = options.provider;
    this.failureThreshold = options.failureThreshold ?? 5;
    this.resetAfterMs = options.resetAfterMs ?? 30_000;
    this.now = options.now ?? Date.now;
  }

  get status(): BreakerState {
    return this.state;
  }

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.state === 'open') {
      const remaining = this.openedAt + this.resetAfterMs - this.now();
      if (remaining > 0) {
        throw new ProviderError(
          this.provider,
          'transient',
          'circuit open after repeated provider failures',
          {
            retryAfterMs: remaining,
          },
        );
      }
      this.state = 'half_open';
    }
    if (this.state === 'half_open') {
      if (this.trialInFlight) {
        throw new ProviderError(
          this.provider,
          'transient',
          'circuit half-open; trial call in progress',
          {
            retryAfterMs: 1_000,
          },
        );
      }
      this.trialInFlight = true;
    }
    try {
      const result = await fn();
      this.state = 'closed';
      this.failures = 0;
      return result;
    } catch (error) {
      if (isProviderError(error) && error.retryable) {
        this.failures += 1;
        if (this.state === 'half_open' || this.failures >= this.failureThreshold) {
          this.state = 'open';
          this.openedAt = this.now();
        }
      } else if (this.state === 'half_open') {
        // The provider answered; it is reachable again.
        this.state = 'closed';
        this.failures = 0;
      }
      throw error;
    } finally {
      this.trialInFlight = false;
    }
  }
}
