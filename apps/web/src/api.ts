import { randomUUID } from 'node:crypto';

/** An error response from the API, with its machine-readable code. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly correlationId: string | undefined;
  readonly details: Record<string, unknown> | undefined;

  constructor(
    status: number,
    body: {
      code?: string;
      message?: string;
      correlationId?: string;
      details?: Record<string, unknown>;
    },
  ) {
    super(body.message ?? `The API answered ${status}.`);
    this.name = 'ApiError';
    this.status = status;
    this.code = body.code ?? 'UNKNOWN';
    this.correlationId = body.correlationId;
    this.details = body.details;
  }
}

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

export type Query = Record<string, string | number | boolean | undefined | null>;

export interface ApiClientOptions {
  /** API origin as the dashboard server reaches it, without `/v1`. */
  baseUrl: string;
  fetch?: Fetch;
  /** The browser's address, forwarded so API rate limits and logs see the real client. */
  clientIp?: string;
  /** Propagated as `x-request-id`, so one action has one correlation id across both logs. */
  requestId?: string;
}

const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{8,255}$/;

/** A thin client for `/v1`, acting with one session key (or none, for login). */
export class Api {
  private readonly options: ApiClientOptions;
  private readonly token: string | undefined;

  constructor(options: ApiClientOptions, token?: string) {
    this.options = options;
    this.token = token;
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    const headers: Record<string, string> = { accept: 'application/json', ...extra };
    if (this.token) headers.authorization = `Bearer ${this.token}`;
    if (this.options.clientIp) headers['x-forwarded-for'] = this.options.clientIp;
    if (this.options.requestId) headers['x-request-id'] = this.options.requestId;
    return headers;
  }

  private url(path: string, query?: Query): string {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== undefined && value !== null && value !== '') params.set(key, String(value));
    }
    const qs = params.toString();
    return `${this.options.baseUrl}/v1${path}${qs ? `?${qs}` : ''}`;
  }

  /** Low-level request; the caller handles the response (used for video streaming). */
  raw(
    path: string,
    init: { method?: string; headers?: Record<string, string> } = {},
  ): Promise<Response> {
    const doFetch = this.options.fetch ?? fetch;
    return doFetch(this.url(path), {
      method: init.method ?? 'GET',
      headers: this.headers(init.headers),
      redirect: 'error',
    });
  }

  async get<T>(path: string, query?: Query): Promise<T> {
    const doFetch = this.options.fetch ?? fetch;
    const res = await doFetch(this.url(path, query), {
      method: 'GET',
      headers: this.headers(),
      redirect: 'error',
    });
    return parse<T>(res);
  }

  /** Uploads a file as raw bytes (`application/octet-stream`), with metadata in the query. */
  async upload<T>(
    path: string,
    query: Query,
    data: Buffer,
    options: { idempotencyKey?: string | undefined } = {},
  ): Promise<T> {
    const doFetch = this.options.fetch ?? fetch;
    const key =
      options.idempotencyKey && IDEMPOTENCY_KEY.test(options.idempotencyKey)
        ? options.idempotencyKey
        : `web:${randomUUID()}`;
    const headers = this.headers({
      'idempotency-key': key,
      'content-type': 'application/octet-stream',
    });
    const res = await doFetch(this.url(path, query), {
      method: 'POST',
      headers,
      redirect: 'error',
      body: new Uint8Array(data),
    });
    return parse<T>(res);
  }

  /**
   * A write. `idempotencyKey` should come from the form that was rendered, so a double submit
   * replays the first result instead of acting twice.
   */
  async send<T>(
    method: 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    path: string,
    body?: unknown,
    options: { idempotencyKey?: string | undefined; contentType?: string | undefined } = {},
  ): Promise<T> {
    const doFetch = this.options.fetch ?? fetch;
    const key =
      options.idempotencyKey && IDEMPOTENCY_KEY.test(options.idempotencyKey)
        ? options.idempotencyKey
        : `web:${randomUUID()}`;
    const contentType = options.contentType ?? 'application/json';
    const headers = this.headers(this.token ? { 'idempotency-key': key } : {});
    if (body !== undefined) headers['content-type'] = contentType;
    const res = await doFetch(this.url(path), {
      method,
      headers,
      redirect: 'error',
      ...(body !== undefined
        ? { body: typeof body === 'string' ? body : JSON.stringify(body) }
        : {}),
    });
    return parse<T>(res);
  }
}

async function parse<T>(res: Response): Promise<T> {
  const text = await res.text();
  let body: unknown;
  try {
    body = text ? JSON.parse(text) : undefined;
  } catch {
    body = undefined;
  }
  if (!res.ok) throw new ApiError(res.status, (body as Record<string, never>) ?? {});
  return body as T;
}
