/**
 * clipia — official TypeScript client for the Clipia public API.
 *
 * Zero runtime dependencies; built on the global `fetch`. Queue-based flow
 * (`submit → status → result` + a high-level `subscribe`) with Clipia-native
 * names and credit-based billing.
 *
 * @example
 * ```ts
 * import { createClient } from 'clipia-ai';
 *
 * const clipia = createClient({ apiKey: process.env.CLIPIA_KEY! });
 * const out = await clipia.subscribe('nano-banana-2', {
 *   input: { prompt: 'a sunset over mountains, cinematic' },
 *   onQueueUpdate: (s) => console.log(s.status),
 * });
 * console.log(out.output?.images?.[0]?.url);
 * ```
 */

import type {
  Account,
  AnyModelDetail,
  ApiErrorEnvelope,
  AvatarCallOptions,
  AvatarCard,
  AvatarChanged,
  AvatarCreated,
  AvatarCreateRequest,
  AvatarDeleted,
  AvatarEstimate,
  AvatarGenerateEstimate,
  AvatarGenerateRequest,
  AvatarGenerateResponse,
  AvatarGetOptions,
  AvatarList,
  AvatarUpdateRequest,
  AvatarWardrobeItemAdded,
  AvatarWardrobeItemRemoved,
  AvatarWardrobeItemRequest,
  EstimateResponse,
  GenerationInput,
  ListRequestsOptions,
  ModelList,
  RequestList,
  ResultResponse,
  StatusResponse,
  SubmitOptions,
  SubmitResponse,
  SubscribeOptions,
} from './types.js';
import { TERMINAL_STATUSES } from './types.js';
import { jitteredBackoff } from './backoff.js';

export * from './types.js';
export { verifyWebhookSignature } from './webhook.js';
export type {
  VerifyWebhookOptions,
  WebhookPayload,
} from './webhook.js';

const DEFAULT_BASE_URL = 'https://api.clipia.ai';
const DEFAULT_POLL_INTERVAL_MS = 1000;
const DEFAULT_TIMEOUT_MS = 600_000;
/** Default per-request timeout (`ClientConfig.timeoutMs`). */
const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;
/** Largest delay a JS timer can hold (2^31 - 1 ms); anything above fires at once. */
const MAX_TIMER_DELAY_MS = 2_147_483_647;

/** SDK version — keep in sync with package.json. */
export const VERSION = '1.6.0';
const USER_AGENT = `clipia-sdk-js/${VERSION}`;

/** Configuration for {@link createClient}. */
export interface ClientConfig {
  /** API key (`clipia_live_…` / `clipia_test_…`). Sent as `Authorization: Bearer <apiKey>`. */
  apiKey: string;
  /** Override the API base URL. Default `https://api.clipia.ai`. */
  baseUrl?: string;
  /** Inject a custom fetch implementation (defaults to the global `fetch`). */
  fetch?: typeof fetch;
  /**
   * How many times `queue.submit` (and therefore `subscribe`) retries a
   * transient failure — network error, timeout, `429`, `500`, `502`, `503`,
   * `504` — before surfacing it. Every attempt of one call reuses the same
   * `Idempotency-Key`, so a retry can never enqueue or charge twice.
   * `409 request_in_progress` (the first attempt is still being processed) has
   * its own wait of up to 60 s and does not use this budget.
   * Default `2`; `0` disables every retry of `queue.submit`.
   */
  maxRetries?: number;
  /**
   * Base delay in milliseconds of the backoff between submit retries, used
   * only when the server did not send `Retry-After`. The wait is a uniform
   * random value between half and all of
   * `min(retryDelayMs * 2 ** attempt, 30 000)`, so clients that failed together
   * do not retry together. Default `500`.
   */
  retryDelayMs?: number;
  /**
   * Timeout of one HTTP request in milliseconds — connect, response headers
   * and body together. A request that exceeds it is aborted and surfaces as a
   * `ClipiaApiError` with `code: 'request_timeout'` (`status: 0`); `submit`
   * and `subscribe` treat it as transient and retry under their usual rules
   * (same `Idempotency-Key`). Combined with a caller's `signal` when one is
   * passed. An integer from `0` to `2147483647`; default `60_000`, `0` disables
   * the timeout.
   */
  timeoutMs?: number;
}

/**
 * Typed error thrown for every non-2xx API response. Carries the HTTP
 * `status`, the machine-readable `code`, the error `type`, and a `message`.
 */
export class ClipiaApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly type: string;
  /**
   * Parsed `Retry-After` delay in milliseconds, when the server sent one
   * (typically on `429`/`503`). Used by `subscribe` to pace transient retries.
   */
  readonly retryAfterMs?: number;
  /**
   * `Idempotency-Key` of the failed `queue.submit` / `subscribe` call, set on
   * every error from submitting. The work may already be running and charged:
   * repeat the call with this key to get the same `request_id`, because a call
   * without it generates a new key and creates a second job.
   */
  idempotencyKey?: string;
  /**
   * `request_id` of the job, set on errors `subscribe` raises after a successful
   * submit. The job keeps running: read it later with `queue.status` /
   * `queue.result`.
   */
  requestId?: string;

  constructor(params: {
    status: number;
    code: string;
    type: string;
    message: string;
    retryAfterMs?: number;
  }) {
    super(params.message);
    this.name = 'ClipiaApiError';
    this.status = params.status;
    this.code = params.code;
    this.type = params.type;
    this.retryAfterMs = params.retryAfterMs;
    // Restore prototype chain for instanceof across transpile targets.
    Object.setPrototypeOf(this, ClipiaApiError.prototype);
  }
}

/** HTTP statuses worth retrying during polling (transient server/throttle). */
const TRANSIENT_STATUSES = new Set([429, 500, 502, 503, 504]);
/** Max consecutive transient failures tolerated per poll before giving up. */
const MAX_POLL_RETRIES = 4;
/**
 * How long `queue.submit` keeps repeating `409 request_in_progress`. The server
 * answers a POST within 60 s (longer requests are cut at the edge), so after
 * this window the first attempt has either finished or died.
 */
const IN_PROGRESS_RETRY_WINDOW_MS = 60_000;
/** Upper bound of the wait between `request_in_progress` retries. */
const MAX_IN_PROGRESS_BACKOFF_MS = 5_000;
/** Attempt limit of the same wait, for a base delay of zero. */
const MAX_IN_PROGRESS_RETRIES = 20;
/** Default number of transient retries for `queue.submit` (same Idempotency-Key). */
const DEFAULT_SUBMIT_RETRIES = 2;
/** Base delay of the submit retry backoff when no `Retry-After` was sent. */
const DEFAULT_RETRY_DELAY_MS = 500;
/** Upper bound of any retry backoff. */
const MAX_BACKOFF_MS = 30_000;

/** Parse an HTTP `Retry-After` header (delta-seconds or HTTP-date) to ms. */
function parseRetryAfter(value: string | null): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) {
    return seconds >= 0 ? seconds * 1000 : undefined;
  }
  const date = Date.parse(value);
  if (!Number.isNaN(date)) {
    const delta = date - Date.now();
    return delta > 0 ? delta : 0;
  }
  return undefined;
}

/**
 * Whether an error is transient and worth retrying (network failure, throttling
 * or a 5xx). Used both while polling and for `submit` retries.
 */
function isRetryablePollError(err: unknown): err is ClipiaApiError {
  return (
    err instanceof ClipiaApiError &&
    (err.code === 'network_error' ||
      err.code === 'request_timeout' ||
      TRANSIENT_STATUSES.has(err.status))
  );
}

/** The answer to a repeated key while the first attempt is still processed. */
function isRequestInProgress(err: unknown): err is ClipiaApiError {
  return (
    err instanceof ClipiaApiError && err.status === 409 && err.code === 'request_in_progress'
  );
}

/**
 * A signal that aborts after `timeoutMs`. Runtimes without `AbortSignal.timeout`
 * (the README allows older ones with a custom `fetch`) get the same behaviour
 * from a timer; `cancel` releases it once the request is over.
 */
function createTimeoutSignal(timeoutMs: number): { signal: AbortSignal; cancel: () => void } {
  const native = (AbortSignal as { timeout?: (ms: number) => AbortSignal }).timeout;
  if (typeof native === 'function') {
    return { signal: native.call(AbortSignal, timeoutMs), cancel: () => {} };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  // Node keeps the process alive for a pending timer; the request itself must decide that.
  (timer as { unref?: () => void }).unref?.();
  return { signal: controller.signal, cancel: () => clearTimeout(timer) };
}

/**
 * A request signal that fires on the caller's `signal` *or* after `timeoutMs`.
 * `timedOut()` tells the two apart after the fact: a caller's abort must
 * surface as the native `AbortError`, a timeout as a retryable
 * `ClipiaApiError`.
 */
function withTimeout(
  userSignal: AbortSignal | undefined,
  timeoutMs: number,
): { signal: AbortSignal | undefined; timedOut: () => boolean; cleanup: () => void } {
  if (!(timeoutMs > 0)) {
    return { signal: userSignal, timedOut: () => false, cleanup: () => {} };
  }
  const timeout = createTimeoutSignal(timeoutMs);
  const timeoutSignal = timeout.signal;
  const timedOut = () => timeoutSignal.aborted && !userSignal?.aborted;
  if (!userSignal) {
    return { signal: timeoutSignal, timedOut, cleanup: timeout.cancel };
  }
  const any = (AbortSignal as { any?: (signals: AbortSignal[]) => AbortSignal }).any;
  if (typeof any === 'function') {
    return { signal: any([userSignal, timeoutSignal]), timedOut, cleanup: timeout.cancel };
  }
  // Node 18 has no AbortSignal.any: compose the two signals by hand.
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (userSignal.aborted || timeoutSignal.aborted) controller.abort();
  userSignal.addEventListener('abort', onAbort, { once: true });
  timeoutSignal.addEventListener('abort', onAbort, { once: true });
  return {
    signal: controller.signal,
    timedOut,
    cleanup: () => {
      timeout.cancel();
      userSignal.removeEventListener('abort', onAbort);
      timeoutSignal.removeEventListener('abort', onAbort);
    },
  };
}

/** Generate a RFC-4122 v4 UUID without runtime dependencies. */
function generateUuid(): string {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === 'function') {
    return c.randomUUID();
  }
  // Idempotency keys must be unguessable; a weak PRNG (Math.random) is not an
  // acceptable fallback, so fail loudly instead of degrading silently.
  if (!c || typeof c.getRandomValues !== 'function') {
    throw new Error(
      'Secure crypto (randomUUID/getRandomValues) is not available in this environment',
    );
  }
  const bytes = new Uint8Array(16);
  c.getRandomValues(bytes);
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0'));
  return (
    hex.slice(0, 4).join('') +
    '-' +
    hex.slice(4, 6).join('') +
    '-' +
    hex.slice(6, 8).join('') +
    '-' +
    hex.slice(8, 10).join('') +
    '-' +
    hex.slice(10, 16).join('')
  );
}

const sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });

/** The fully constructed client returned by {@link createClient}. */
export interface ClipiaClient {
  queue: {
    submit(model: string, options: SubmitOptions): Promise<SubmitResponse>;
    status(requestId: string, signal?: AbortSignal): Promise<StatusResponse>;
    result(requestId: string, signal?: AbortSignal): Promise<ResultResponse>;
    /**
     * Own generations of the key's account, newest first (`GET /v1/requests`,
     * scope `read`). Follow `next_cursor` until it is `null`.
     */
    list(options?: ListRequestsOptions): Promise<RequestList>;
  };
  subscribe(model: string, options: SubscribeOptions): Promise<ResultResponse>;
  models: {
    list(signal?: AbortSignal): Promise<ModelList>;
    get(slug: string, signal?: AbortSignal): Promise<AnyModelDetail>;
    /** Estimate the deterministic credit cost of an `input` for a model. */
    estimate(
      slug: string,
      input: GenerationInput,
      signal?: AbortSignal,
    ): Promise<EstimateResponse>;
  };
  account: {
    get(signal?: AbortSignal): Promise<Account>;
  };
  /** Avatars of the Avatars section (`/v1/avatars`, #6655). */
  avatars: {
    list(signal?: AbortSignal): Promise<AvatarList>;
    /** Create an avatar from 1–4 photos (with consent) or a description; spends credits. */
    create(body: AvatarCreateRequest, options?: AvatarCallOptions): Promise<AvatarCreated>;
    /** Price of `create` (portrait plus character sheet); creates and charges nothing. */
    estimate(body: AvatarCreateRequest, signal?: AbortSignal): Promise<AvatarEstimate>;
    get(avatarId: string, options?: AvatarGetOptions): Promise<AvatarCard>;
    /** One change per call: `name`, `voice_id` or `portrait_asset_id`. */
    update(
      avatarId: string,
      body: AvatarUpdateRequest,
      signal?: AbortSignal,
    ): Promise<AvatarChanged>;
    /** Delete for good; `confirmName` must equal the avatar's name. */
    delete(
      avatarId: string,
      options: { confirmName: string; deletePhotos?: boolean; signal?: AbortSignal },
    ): Promise<AvatarDeleted>;
    /** Start works with a ready avatar; read each `request_id` with `queue.result`. */
    generate(
      avatarId: string,
      body: AvatarGenerateRequest,
      options?: AvatarCallOptions,
    ): Promise<AvatarGenerateResponse>;
    /** Price of `generate`; starts and charges nothing. */
    estimateGenerate(
      avatarId: string,
      body: AvatarGenerateRequest,
      signal?: AbortSignal,
    ): Promise<AvatarGenerateEstimate>;
    addWardrobeItem(
      body: AvatarWardrobeItemRequest,
      signal?: AbortSignal,
    ): Promise<AvatarWardrobeItemAdded>;
    removeWardrobeItem(
      wardrobeItemId: string,
      signal?: AbortSignal,
    ): Promise<AvatarWardrobeItemRemoved>;
  };
}

/**
 * Create a Clipia API client.
 *
 * @param config - {@link ClientConfig} with at least `apiKey`.
 */
export function createClient(config: ClientConfig): ClipiaClient {
  if (!config || typeof config.apiKey !== 'string' || !config.apiKey) {
    throw new TypeError('createClient: `apiKey` is required.');
  }

  const baseUrl = (config.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
  // Reject non-HTTPS base URLs so the API key (sent as a Bearer token) never
  // travels in cleartext on misconfiguration. http://localhost and
  // http://127.0.0.1 are allowed for local development. The host must be
  // *exactly* localhost / 127.0.0.1 (optionally with a port/path) — a
  // lookalike like http://localhost.evil.com must NOT pass.
  const lowerBaseUrl = baseUrl.toLowerCase();
  const isHttps = lowerBaseUrl.startsWith('https://');
  const isLocalHttp = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/.test(
    lowerBaseUrl,
  );
  if (!isHttps && !isLocalHttp) {
    throw new Error(
      'createClient: `baseUrl` must use https:// (the API key is sent as a ' +
        'Bearer token and would leak in cleartext over http). Only ' +
        'http://localhost and http://127.0.0.1 are allowed for local development.',
    );
  }
  const maxRetries = config.maxRetries ?? DEFAULT_SUBMIT_RETRIES;
  if (!Number.isInteger(maxRetries) || maxRetries < 0) {
    throw new TypeError('createClient: `maxRetries` must be a non-negative integer.');
  }
  const retryDelayMs = config.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
  if (!Number.isFinite(retryDelayMs) || retryDelayMs < 0) {
    throw new TypeError('createClient: `retryDelayMs` must be a non-negative number.');
  }
  const timeoutMs = config.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  // Stricter than "a number": `AbortSignal.timeout` throws on a fraction, and a
  // timer fires at once on a delay it cannot hold.
  if (!Number.isInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > MAX_TIMER_DELAY_MS) {
    throw new TypeError(
      `createClient: \`timeoutMs\` must be an integer from 0 to ${MAX_TIMER_DELAY_MS}.`,
    );
  }
  const fetchImpl = config.fetch ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    throw new TypeError(
      'createClient: global `fetch` is unavailable; pass a `fetch` implementation.',
    );
  }

  async function request<T>(
    path: string,
    init: {
      method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
      body?: unknown;
      headers?: Record<string, string>;
      signal?: AbortSignal;
      /** HTTP statuses that should NOT throw (e.g. 202 for pending results). */
      acceptStatuses?: number[];
    },
  ): Promise<{ status: number; data: T }> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${config.apiKey}`,
      Accept: 'application/json',
      'User-Agent': USER_AGENT,
      ...init.headers,
    };
    let body: string | undefined;
    if (init.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(init.body);
    }

    const timer = withTimeout(init.signal, timeoutMs);
    const fail: (err: unknown) => never = (err) => {
      // A caller's abort is always `AbortError`, whatever reason the signal
      // carries (`AbortSignal.timeout()`, `abort(new Error(...))`): fetch rejects
      // with that reason, and it must not read as a retryable network failure.
      if (init.signal?.aborted) {
        throw err instanceof DOMException && err.name === 'AbortError'
          ? err
          : new DOMException('Aborted', 'AbortError');
      }
      if (timer.timedOut()) {
        throw new ClipiaApiError({
          status: 0,
          code: 'request_timeout',
          type: 'timeout_error',
          message: `Request timed out after ${timeoutMs}ms.`,
        });
      }
      if (err instanceof DOMException && err.name === 'AbortError') throw err;
      // Do not embed the request path/baseUrl in the message — it can leak
      // internal URL structure when a custom baseUrl is configured.
      throw new ClipiaApiError({
        status: 0,
        code: 'network_error',
        type: 'connection_error',
        message: `Network request failed: ${
          err instanceof Error ? err.message : String(err)
        }`,
      });
    };

    let response: Response;
    let text: string;
    try {
      response = await fetchImpl(`${baseUrl}${path}`, {
        method: init.method,
        headers,
        body,
        signal: timer.signal,
      });
      // The body is part of the same budget: a server that answers headers and
      // then stalls must not hang the call either.
      text = await response.text();
    } catch (err) {
      fail(err);
    } finally {
      timer.cleanup();
    }

    const accept = init.acceptStatuses ?? [];
    let parsed: unknown;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = undefined;
      }
    }

    if (response.ok || accept.includes(response.status)) {
      return { status: response.status, data: parsed as T };
    }

    const envelope = parsed as ApiErrorEnvelope | undefined;
    const e = envelope?.error;
    throw new ClipiaApiError({
      status: response.status,
      code: e?.code ?? 'unknown_error',
      type: e?.type ?? 'api_error',
      message: e?.message ?? `Request failed with HTTP ${response.status}`,
      retryAfterMs: parseRetryAfter(response.headers.get('retry-after')),
    });
  }

  const queue: ClipiaClient['queue'] = {
    async submit(model, options) {
      if (!options || typeof options.input !== 'object' || options.input === null) {
        throw new TypeError('queue.submit: `input` object is required.');
      }
      // One key per *call*: every retry below (and any retry the caller does
      // with the same explicit key) resolves to the same request_id on the
      // server, so a blip can never enqueue or charge twice.
      const idempotencyKey = options.idempotencyKey ?? generateUuid();
      const body: Record<string, unknown> = { input: options.input };
      if (options.webhookUrl) body.webhook_url = options.webhookUrl;
      if (options.maxCredits !== undefined) body.max_credits = options.maxCredits;

      let attempt = 0;
      let inProgressAttempt = 0;
      let inProgressSince: number | undefined;
      for (;;) {
        try {
          const { data } = await request<SubmitResponse>(
            `/v1/models/${encodeURIComponent(model)}`,
            {
              method: 'POST',
              body,
              headers: { 'Idempotency-Key': idempotencyKey },
              signal: options.signal,
            },
          );
          return data;
        } catch (err) {
          // The caller's only way to reach this job again is this key.
          if (err instanceof ClipiaApiError) err.idempotencyKey = idempotencyKey;

          // An earlier attempt of this call (one that timed out, say) is still
          // being processed. It is not a failure and has its own wait: giving up
          // here would leave a running, charged job without a `request_id`.
          if (isRequestInProgress(err)) {
            inProgressSince ??= Date.now();
            if (
              maxRetries === 0 ||
              inProgressAttempt >= MAX_IN_PROGRESS_RETRIES ||
              Date.now() - inProgressSince >= IN_PROGRESS_RETRY_WINDOW_MS
            ) {
              throw err;
            }
            const wait = jitteredBackoff(retryDelayMs, inProgressAttempt, MAX_IN_PROGRESS_BACKOFF_MS);
            inProgressAttempt += 1;
            await sleep(err.retryAfterMs ?? wait, options.signal);
            continue;
          }

          if (!isRetryablePollError(err) || attempt >= maxRetries) throw err;
          const backoff = jitteredBackoff(retryDelayMs, attempt, MAX_BACKOFF_MS);
          attempt += 1;
          await sleep(err.retryAfterMs ?? backoff, options.signal);
        }
      }
    },

    async status(requestId, signal) {
      const { data } = await request<StatusResponse>(
        `/v1/requests/${encodeURIComponent(requestId)}/status`,
        { method: 'GET', signal },
      );
      return data;
    },

    async result(requestId, signal) {
      const { status, data } = await request<ResultResponse>(
        `/v1/requests/${encodeURIComponent(requestId)}`,
        { method: 'GET', signal, acceptStatuses: [202] },
      );
      // 202 → still running. Return the shape with a `pending` flag instead of
      // throwing, so callers can branch without try/catch.
      if (status === 202) {
        return { ...data, pending: true };
      }
      return { ...data, pending: false };
    },

    async list(options = {}) {
      const params = new URLSearchParams();
      if (options.type !== undefined) params.set('type', options.type);
      if (options.status !== undefined) params.set('status', options.status);
      if (options.limit !== undefined) params.set('limit', String(options.limit));
      if (options.cursor !== undefined) params.set('cursor', options.cursor);
      const query = params.toString();
      const { data } = await request<RequestList>(
        query ? `/v1/requests?${query}` : '/v1/requests',
        { method: 'GET', signal: options.signal },
      );
      return data;
    },
  };

  async function subscribe(
    model: string,
    options: SubscribeOptions,
  ): Promise<ResultResponse> {
    const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    const waitTimeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const signal = options.signal;

    const submitted = await queue.submit(model, {
      input: options.input,
      webhookUrl: options.webhookUrl,
      idempotencyKey: options.idempotencyKey,
      maxCredits: options.maxCredits,
      signal,
    });

    const requestId = submitted.request_id;
    const deadline = Date.now() + waitTimeoutMs;

    // Surface the initial enqueue state through the callback too.
    options.onQueueUpdate?.({
      request_id: requestId,
      status: submitted.status,
      queue_position: submitted.queue_position ?? null,
    });

    const throwIfPastDeadline = (): void => {
      if (Date.now() < deadline) return;
      const timeoutError = new ClipiaApiError({
        status: 0,
        code: 'subscribe_timeout',
        type: 'timeout_error',
        message: `subscribe: timed out after ${waitTimeoutMs}ms waiting for request ${requestId}.`,
      });
      timeoutError.requestId = requestId;
      throw timeoutError;
    };
    // No pause outlasts the deadline, not even one the server asked for.
    const pause = (ms: number): Promise<void> =>
      sleep(Math.min(ms, Math.max(0, deadline - Date.now())), signal);

    // Number of consecutive transient failures seen so far. A single
    // 5xx/429/network blip on an in-flight request must NOT lose the request_id,
    // and neither may one on the final read of a finished, charged result: both
    // retry a bounded number of times (capped backoff, honoring Retry-After)
    // before surfacing the error, and the error carries the `requestId`.
    let transientFailures = 0;
    const withPollRetry = async <T>(call: () => Promise<T>): Promise<T> => {
      for (;;) {
        try {
          const value = await call();
          transientFailures = 0;
          return value;
        } catch (err) {
          if (err instanceof ClipiaApiError) err.requestId = requestId;
          if (!isRetryablePollError(err)) throw err;
          // A 429 with Retry-After is the server pacing us, not a failure: it
          // must not use up the retries meant for an outage. The deadline still
          // bounds how long this can go on.
          const paced = err.status === 429 && err.retryAfterMs !== undefined;
          if (!paced) {
            if (transientFailures >= MAX_POLL_RETRIES) throw err;
            transientFailures += 1;
          }
          const backoff = jitteredBackoff(pollIntervalMs, transientFailures, MAX_BACKOFF_MS);
          await pause(err.retryAfterMs ?? backoff);
          throwIfPastDeadline();
        }
      }
    };

    for (;;) {
      throwIfPastDeadline();

      const status = await withPollRetry(() => queue.status(requestId, signal));

      options.onQueueUpdate?.(status);

      if ((TERMINAL_STATUSES as readonly string[]).includes(status.status)) {
        return withPollRetry(() => queue.result(requestId, signal));
      }

      await pause(pollIntervalMs);
    }
  }

  const models: ClipiaClient['models'] = {
    async list(signal) {
      const { data } = await request<ModelList>('/v1/models', {
        method: 'GET',
        signal,
      });
      return data;
    },
    async get(slug, signal) {
      const { data } = await request<AnyModelDetail>(
        `/v1/models/${encodeURIComponent(slug)}`,
        { method: 'GET', signal },
      );
      return data;
    },
    async estimate(slug, input, signal) {
      if (typeof input !== 'object' || input === null) {
        throw new TypeError('models.estimate: `input` object is required.');
      }
      const { data } = await request<EstimateResponse>(
        `/v1/models/${encodeURIComponent(slug)}/estimate`,
        { method: 'POST', body: { input }, signal },
      );
      return data;
    },
  };

  const account: ClipiaClient['account'] = {
    async get(signal) {
      const { data } = await request<Account>('/v1/account', {
        method: 'GET',
        signal,
      });
      return data;
    },
  };

  /** A paid avatar call: one `Idempotency-Key` per call, attached to a thrown error. */
  async function paidAvatarCall<T>(
    path: string,
    body: unknown,
    options: AvatarCallOptions | undefined,
  ): Promise<T> {
    const idempotencyKey = options?.idempotencyKey ?? generateUuid();
    // #5943: предел трат вызова — полем тела, как у `queue.submit`.
    const payload =
      options?.maxCredits !== undefined
        ? { ...(body as Record<string, unknown>), max_credits: options.maxCredits }
        : body;
    try {
      const { data } = await request<T>(path, {
        method: 'POST',
        body: payload,
        headers: { 'Idempotency-Key': idempotencyKey },
        signal: options?.signal,
      });
      return data;
    } catch (err) {
      if (err instanceof ClipiaApiError) err.idempotencyKey = idempotencyKey;
      throw err;
    }
  }

  const avatarPath = (avatarId: string) => `/v1/avatars/${encodeURIComponent(avatarId)}`;
  const requireObject = (method: string, body: unknown) => {
    if (typeof body !== 'object' || body === null) {
      throw new TypeError(`avatars.${method}: a body object is required.`);
    }
  };

  const avatars: ClipiaClient['avatars'] = {
    async list(signal) {
      const { data } = await request<AvatarList>('/v1/avatars', { method: 'GET', signal });
      return data;
    },
    async create(body, options) {
      requireObject('create', body);
      return paidAvatarCall<AvatarCreated>('/v1/avatars', body, options);
    },
    async estimate(body, signal) {
      requireObject('estimate', body);
      const { data } = await request<AvatarEstimate>('/v1/avatars/estimate', {
        method: 'POST',
        body,
        signal,
      });
      return data;
    },
    async get(avatarId, options = {}) {
      const query = new URLSearchParams();
      if (options.waitSeconds !== undefined) query.set('wait_seconds', String(options.waitSeconds));
      if (options.waitFor !== undefined) query.set('wait_for', options.waitFor);
      if (options.includeOptions !== undefined) {
        query.set('include_options', String(options.includeOptions));
      }
      if (options.assetKind !== undefined) query.set('asset_kind', options.assetKind);
      if (options.limit !== undefined) query.set('limit', String(options.limit));
      if (options.offset !== undefined) query.set('offset', String(options.offset));
      const search = query.toString();
      const { data } = await request<AvatarCard>(
        `${avatarPath(avatarId)}${search ? `?${search}` : ''}`,
        { method: 'GET', signal: options.signal },
      );
      return data;
    },
    async update(avatarId, body, signal) {
      requireObject('update', body);
      const { data } = await request<AvatarChanged>(avatarPath(avatarId), {
        method: 'PATCH',
        body,
        signal,
      });
      return data;
    },
    async delete(avatarId, options) {
      if (!options || typeof options.confirmName !== 'string' || !options.confirmName) {
        throw new TypeError("avatars.delete: `confirmName` (the avatar's exact name) is required.");
      }
      const query = new URLSearchParams({ confirm_name: options.confirmName });
      if (options.deletePhotos !== undefined) {
        query.set('delete_photos', String(options.deletePhotos));
      }
      const { data } = await request<AvatarDeleted>(`${avatarPath(avatarId)}?${query}`, {
        method: 'DELETE',
        signal: options.signal,
      });
      return data;
    },
    async generate(avatarId, body, options) {
      requireObject('generate', body);
      return paidAvatarCall<AvatarGenerateResponse>(
        `${avatarPath(avatarId)}/generate`,
        body,
        options,
      );
    },
    async estimateGenerate(avatarId, body, signal) {
      requireObject('estimateGenerate', body);
      const { data } = await request<AvatarGenerateEstimate>(
        `${avatarPath(avatarId)}/generate/estimate`,
        { method: 'POST', body, signal },
      );
      return data;
    },
    async addWardrobeItem(body, signal) {
      requireObject('addWardrobeItem', body);
      const { data } = await request<AvatarWardrobeItemAdded>('/v1/avatars/wardrobe', {
        method: 'POST',
        body,
        signal,
      });
      return data;
    },
    async removeWardrobeItem(wardrobeItemId, signal) {
      const { data } = await request<AvatarWardrobeItemRemoved>(
        `/v1/avatars/wardrobe/${encodeURIComponent(wardrobeItemId)}`,
        { method: 'DELETE', signal },
      );
      return data;
    },
  };

  return { queue, subscribe, models, account, avatars };
}
