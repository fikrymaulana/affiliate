export interface AppErrorOptions {
  statusCode: number;
  retryable?: boolean;
  provider?: string;
  actionRequired?: string;
  details?: Record<string, unknown>;
  /** Extra top-level fields for the error body (e.g. GateDenied's `reasons`). */
  extensions?: Record<string, unknown>;
  cause?: unknown;
}

/**
 * An error whose code, HTTP status and retry classification are known. Maps onto the `Error`
 * schema in openapi.yaml; anything else reaching the API boundary is reported as INTERNAL_ERROR.
 */
export class AppError extends Error {
  readonly code: string;
  readonly statusCode: number;
  readonly retryable: boolean;
  readonly provider: string | undefined;
  readonly actionRequired: string | undefined;
  readonly details: Record<string, unknown> | undefined;
  readonly extensions: Record<string, unknown> | undefined;

  constructor(code: string, message: string, options: AppErrorOptions) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'AppError';
    this.code = code;
    this.statusCode = options.statusCode;
    this.retryable = options.retryable ?? false;
    this.provider = options.provider;
    this.actionRequired = options.actionRequired;
    this.details = options.details;
    this.extensions = options.extensions;
  }
}

export function isAppError(error: unknown): error is AppError {
  return error instanceof AppError;
}
