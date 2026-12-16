/**
 * Failure classes every provider adapter reports (INTEGRATION-CONTRACTS §7). The class decides
 * what callers may do next; adapters must never return fabricated data instead of failing.
 */
export type ProviderErrorKind =
  /** Credentials missing, expired or revoked. Not retryable; needs re-authorization. */
  | 'unauthorized'
  /** The app/scope/audit has not been approved. Not retryable; needs owner action. */
  | 'scope_not_approved'
  /** The provider cannot do this for this market/account. Not retryable. */
  | 'not_supported'
  /** Throttled. Retryable after `retryAfterMs`. */
  | 'rate_limited'
  /** Timeouts, 5xx, connection resets. Retryable with backoff. */
  | 'transient'
  /**
   * The request may or may not have taken effect (e.g. timeout after submitting a post).
   * Never retried blindly: the caller must reconcile with the provider first.
   */
  | 'uncertain'
  /** The provider rejected the input. Not retryable without changing it. */
  | 'invalid_request';

const RETRYABLE: ReadonlySet<ProviderErrorKind> = new Set(['rate_limited', 'transient']);

const DEFAULT_ACTION: Partial<Record<ProviderErrorKind, string>> = {
  unauthorized: 'Re-authorize the account through the official flow.',
  scope_not_approved: 'Request the required scope or audit in the developer console.',
  uncertain: 'Reconcile with the provider before retrying.',
};

export interface ProviderErrorOptions {
  retryAfterMs?: number;
  actionRequired?: string;
  details?: Record<string, unknown>;
  cause?: unknown;
}

export class ProviderError extends Error {
  readonly provider: string;
  readonly kind: ProviderErrorKind;
  readonly retryable: boolean;
  readonly retryAfterMs: number | undefined;
  readonly actionRequired: string | undefined;
  readonly details: Record<string, unknown> | undefined;

  constructor(
    provider: string,
    kind: ProviderErrorKind,
    message: string,
    options: ProviderErrorOptions = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'ProviderError';
    this.provider = provider;
    this.kind = kind;
    this.retryable = RETRYABLE.has(kind);
    this.retryAfterMs = options.retryAfterMs;
    this.actionRequired = options.actionRequired ?? DEFAULT_ACTION[kind];
    this.details = options.details;
  }

  /** The error body shape from INTEGRATION-CONTRACTS §7. */
  toJSON(): Record<string, unknown> {
    return {
      provider: this.provider,
      code: this.kind.toUpperCase(),
      message: this.message,
      retryable: this.retryable,
      ...(this.actionRequired ? { actionRequired: this.actionRequired } : {}),
    };
  }
}

export function isProviderError(error: unknown): error is ProviderError {
  return error instanceof ProviderError;
}
