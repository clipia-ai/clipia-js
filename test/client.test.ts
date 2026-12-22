import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  ClipiaApiError,
  createClient,
  type ClipiaClient,
} from '../src/index.js';

const API_KEY = 'clipia_live_testkey';
const BASE_URL = 'https://api.clipia.ai';

/** Build a Response-like object for the mocked fetch. */
function jsonResponse(status: number, body: unknown): Response {
  return new Response(body === undefined ? '' : JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

type FetchMock = ReturnType<typeof vi.fn<typeof fetch>>;

let fetchMock: FetchMock;
let client: ClipiaClient;

beforeEach(() => {
  fetchMock = vi.fn<typeof fetch>();
  vi.stubGlobal('fetch', fetchMock);
  client = createClient({ apiKey: API_KEY });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Extract the [url, init] of the Nth fetch call. */
function callArgs(n = 0): { url: string; init: RequestInit } {
  const call = fetchMock.mock.calls[n]!;
  return { url: call[0] as string, init: (call[1] ?? {}) as RequestInit };
}

describe('createClient', () => {
  it('throws when apiKey is missing', () => {
    // @ts-expect-error intentionally invalid
    expect(() => createClient({})).toThrow(TypeError);
  });

  it('strips a trailing slash from a custom baseUrl', async () => {
    const c = createClient({ apiKey: API_KEY, baseUrl: 'https://x.test/' });
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { data: [] }));
    await c.models.list();
    expect(callArgs().url).toBe('https://x.test/v1/models');
  });

  it('accepts an https baseUrl', () => {
    expect(() =>
      createClient({ apiKey: API_KEY, baseUrl: 'https://api.example.com' }),
    ).not.toThrow();
  });

  it('allows http://localhost for local development', async () => {
    const c = createClient({ apiKey: API_KEY, baseUrl: 'http://localhost:3000' });
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { data: [] }));
    await c.models.list();
    expect(callArgs().url).toBe('http://localhost:3000/v1/models');
  });

  it('allows http://127.0.0.1 for local development', () => {
    expect(() =>
      createClient({ apiKey: API_KEY, baseUrl: 'http://127.0.0.1:8080' }),
    ).not.toThrow();
  });

  it('throws on a plain http baseUrl (key would leak in cleartext)', () => {
    expect(() =>
      createClient({ apiKey: API_KEY, baseUrl: 'http://api.example.com' }),
    ).toThrow(/https/);
  });

  it('rejects a localhost-lookalike host over http', () => {
    expect(() =>
      createClient({ apiKey: API_KEY, baseUrl: 'http://localhost.evil.com' }),
    ).toThrow(/https/);
  });
});

describe('queue.submit', () => {
  it('sends Authorization: Bearer, auto Idempotency-Key, and a JSON body', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, {
        request_id: 'req-1',
        status: 'IN_QUEUE',
        queue_position: 0,
        status_url: 'a',
        response_url: 'b',
        cost: 12,
      }),
    );

    const res = await client.queue.submit('nano-banana-2', {
      input: { prompt: 'a sunset' },
    });

    expect(res.request_id).toBe('req-1');
    const { url, init } = callArgs();
    expect(url).toBe(`${BASE_URL}/v1/models/nano-banana-2`);
    expect(init.method).toBe('POST');

    const headers = init.headers as Record<string, string>;
    expect(headers['Authorization']).toBe(`Bearer ${API_KEY}`);
    expect(headers['Content-Type']).toBe('application/json');
    // Auto UUID v4 idempotency key.
    expect(headers['Idempotency-Key']).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );

    expect(JSON.parse(init.body as string)).toEqual({
      input: { prompt: 'a sunset' },
    });
  });

  it('honors an explicit idempotencyKey and serializes webhookUrl as webhook_url', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, { request_id: 'r', status: 'IN_QUEUE', status_url: '', response_url: '' }),
    );

    await client.queue.submit('nano-banana-2', {
      input: { prompt: 'x' },
      idempotencyKey: 'fixed-key-123',
      webhookUrl: 'https://hook.test/cb',
    });

    const { init } = callArgs();
    const headers = init.headers as Record<string, string>;
    expect(headers['Idempotency-Key']).toBe('fixed-key-123');
    expect(JSON.parse(init.body as string)).toEqual({
      input: { prompt: 'x' },
      webhook_url: 'https://hook.test/cb',
    });
  });

  it('#5943: maxCredits goes as max_credits; 402 cost_exceeds_limit is not retried', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(402, {
        error: {
          type: 'billing_error',
          code: 'cost_exceeds_limit',
          message: 'The estimated cost is 30 credits, above max_credits 10. Nothing was started or charged.',
          cost: 30,
          max_credits: 10,
        },
      }),
    );

    const error = await client.queue
      .submit('seedance-2-fast-t2v', { input: { prompt: 'x' }, maxCredits: 10 })
      .catch((caught: unknown) => caught);

    expect(JSON.parse(callArgs().init.body as string)).toEqual({
      input: { prompt: 'x' },
      max_credits: 10,
    });
    expect(error).toBeInstanceOf(ClipiaApiError);
    expect((error as ClipiaApiError).status).toBe(402);
    expect((error as ClipiaApiError).code).toBe('cost_exceeds_limit');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('rejects when input is not an object', async () => {
    // @ts-expect-error intentionally invalid
    await expect(client.queue.submit('m', {})).rejects.toThrow(TypeError);
  });
});

describe('queue.submit retries', () => {
  const queued = () =>
    jsonResponse(200, { request_id: 'req-s', status: 'IN_QUEUE', status_url: '', response_url: '' });

  it('retries a transient 503 and reuses the SAME auto-generated Idempotency-Key', async () => {
    const c = createClient({ apiKey: API_KEY, retryDelayMs: 1 });
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse(503, { error: { type: 'api_error', code: 'service_unavailable', message: 'x' } }),
      )
      .mockResolvedValueOnce(queued());

    const res = await c.queue.submit('m', { input: { prompt: 'x' } });
    expect(res.request_id).toBe('req-s');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const first = (callArgs(0).init.headers as Record<string, string>)['Idempotency-Key'];
    const second = (callArgs(1).init.headers as Record<string, string>)['Idempotency-Key'];
    expect(first).toMatch(/^[0-9a-f-]{36}$/i);
    expect(second).toBe(first);
    // Same body on both attempts.
    expect(callArgs(1).init.body).toBe(callArgs(0).init.body);
  });

  it('retries a network failure with the explicit key unchanged', async () => {
    const c = createClient({ apiKey: API_KEY, retryDelayMs: 1 });
    fetchMock.mockRejectedValueOnce(new TypeError('fetch failed')).mockResolvedValueOnce(queued());

    await c.queue.submit('m', { input: { prompt: 'x' }, idempotencyKey: 'order-42' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    for (const n of [0, 1]) {
      expect((callArgs(n).init.headers as Record<string, string>)['Idempotency-Key']).toBe('order-42');
    }
  });

  it('honors Retry-After on a 429 before retrying', async () => {
    const c = createClient({ apiKey: API_KEY, retryDelayMs: 10_000 });
    const throttled = new Response(
      JSON.stringify({ error: { type: 'rate_limit_error', code: 'concurrency_limit_exceeded', message: 'busy' } }),
      { status: 429, headers: { 'Content-Type': 'application/json', 'Retry-After': '0' } },
    );
    fetchMock.mockResolvedValueOnce(throttled).mockResolvedValueOnce(queued());

    const started = Date.now();
    const res = await c.queue.submit('m', { input: { prompt: 'x' } });
    expect(res.request_id).toBe('req-s');
    // Retry-After: 0 wins over the 10 s backoff base.
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('gives up after maxRetries transient failures (default 2 → 3 attempts)', async () => {
    const c = createClient({ apiKey: API_KEY, retryDelayMs: 1 });
    fetchMock.mockImplementation(async () =>
      jsonResponse(502, { error: { type: 'api_error', code: 'service_unavailable', message: 'x' } }),
    );
    const err = await c.queue.submit('m', { input: { prompt: 'x' } }).catch((e) => e);
    expect(err).toBeInstanceOf(ClipiaApiError);
    expect(err.status).toBe(502);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('does not retry a non-transient error (402) and maxRetries: 0 disables retries', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(402, { error: { type: 'billing_error', code: 'insufficient_credits', message: 'x' } }),
    );
    await expect(client.queue.submit('m', { input: { prompt: 'x' } })).rejects.toMatchObject({
      code: 'insufficient_credits',
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    fetchMock.mockReset();
    const noRetry = createClient({ apiKey: API_KEY, maxRetries: 0 });
    fetchMock.mockResolvedValueOnce(
      jsonResponse(503, { error: { type: 'api_error', code: 'service_unavailable', message: 'x' } }),
    );
    await expect(noRetry.queue.submit('m', { input: { prompt: 'x' } })).rejects.toMatchObject({
      status: 503,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('subscribe survives a transient submit failure and keeps one key', async () => {
    const c = createClient({ apiKey: API_KEY, retryDelayMs: 1 });
    fetchMock
      .mockRejectedValueOnce(new TypeError('socket hang up'))
      .mockResolvedValueOnce(queued())
      .mockResolvedValueOnce(jsonResponse(200, { request_id: 'req-s', status: 'COMPLETED' }))
      .mockResolvedValueOnce(
        jsonResponse(200, { request_id: 'req-s', status: 'COMPLETED', output: { audio: { url: 'https://media.clipia.ai/a.mp3' } } }),
      );
    const out = await c.subscribe('tts', { input: { prompt: 'hello' }, pollIntervalMs: 1 });
    expect(out.output?.audio?.url).toBe('https://media.clipia.ai/a.mp3');
    const k0 = (callArgs(0).init.headers as Record<string, string>)['Idempotency-Key'];
    const k1 = (callArgs(1).init.headers as Record<string, string>)['Idempotency-Key'];
    expect(k1).toBe(k0);
  });

  it('rejects invalid retry configuration', () => {
    expect(() => createClient({ apiKey: API_KEY, maxRetries: -1 })).toThrow(TypeError);
    expect(() => createClient({ apiKey: API_KEY, maxRetries: 1.5 })).toThrow(TypeError);
    expect(() => createClient({ apiKey: API_KEY, retryDelayMs: -5 })).toThrow(TypeError);
  });

  it('waits a jittered backoff: between half and all of the exponential window', async () => {
    // Math.random → 1 gives the top of the window (retryDelayMs * 2^attempt):
    // 20 ms, then 40 ms before the 2nd and 3rd attempts.
    vi.spyOn(Math, 'random').mockReturnValue(1);
    const c = createClient({ apiKey: API_KEY, retryDelayMs: 20 });
    fetchMock
      .mockResolvedValueOnce(jsonResponse(503, { error: { type: 'api_error', code: 'service_unavailable', message: 'x' } }))
      .mockResolvedValueOnce(jsonResponse(503, { error: { type: 'api_error', code: 'service_unavailable', message: 'x' } }))
      .mockResolvedValueOnce(queued());

    const started = Date.now();
    await c.queue.submit('m', { input: { prompt: 'x' } });
    const elapsed = Date.now() - started;
    expect(fetchMock).toHaveBeenCalledTimes(3);
    // ≥ 60 ms of backoff happened (timers are not fake here, so allow slack).
    expect(elapsed).toBeGreaterThanOrEqual(50);

    // Math.random → 0 is the floor of the window: half of it, never an immediate retry.
    vi.spyOn(Math, 'random').mockReturnValue(0);
    fetchMock.mockReset();
    fetchMock
      .mockResolvedValueOnce(jsonResponse(503, { error: { type: 'api_error', code: 'service_unavailable', message: 'x' } }))
      .mockResolvedValueOnce(queued());
    const floorStart = Date.now();
    await createClient({ apiKey: API_KEY, retryDelayMs: 100 }).queue.submit('m', { input: { prompt: 'x' } });
    const floorElapsed = Date.now() - floorStart;
    expect(floorElapsed).toBeGreaterThanOrEqual(45);
    expect(floorElapsed).toBeLessThan(1_000);
    vi.restoreAllMocks();
  });

  describe('409 request_in_progress', () => {
    const inProgress = () =>
      jsonResponse(409, {
        error: { type: 'idempotency_error', code: 'request_in_progress', message: 'request_in_progress' },
      });

    it('waits for the first attempt with the same key instead of failing', async () => {
      const c = createClient({ apiKey: API_KEY, retryDelayMs: 1, maxRetries: 1 });
      fetchMock
        .mockResolvedValueOnce(inProgress())
        .mockResolvedValueOnce(inProgress())
        .mockResolvedValueOnce(inProgress())
        .mockResolvedValueOnce(queued());

      const res = await c.queue.submit('m', { input: { prompt: 'x' } });
      expect(res.request_id).toBe('req-s');
      // More attempts than maxRetries: this wait has its own budget.
      expect(fetchMock).toHaveBeenCalledTimes(4);
      const keys = [0, 1, 2, 3].map(
        (n) => (callArgs(n).init.headers as Record<string, string>)['Idempotency-Key'],
      );
      expect(new Set(keys).size).toBe(1);
    });

    it('a timed-out attempt followed by 409 resolves to the first request', async () => {
      let calls = 0;
      fetchMock.mockImplementation((_url, init) => {
        calls += 1;
        if (calls === 1) {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
          });
        }
        return Promise.resolve(calls === 2 ? inProgress() : queued());
      });
      const c = createClient({ apiKey: API_KEY, timeoutMs: 20, retryDelayMs: 1 });
      const res = await c.queue.submit('m', { input: { prompt: 'x' } });
      expect(res.request_id).toBe('req-s');
      expect(fetchMock).toHaveBeenCalledTimes(3);
    });

    it('gives up after the attempt limit and puts the key on the error', async () => {
      const c = createClient({ apiKey: API_KEY, retryDelayMs: 0 });
      fetchMock.mockImplementation(async () => inProgress());
      const err = await c.queue.submit('m', { input: { prompt: 'x' } }).catch((e) => e);
      expect(err).toBeInstanceOf(ClipiaApiError);
      expect(err.code).toBe('request_in_progress');
      const sent = (callArgs(0).init.headers as Record<string, string>)['Idempotency-Key'];
      expect(err.idempotencyKey).toBe(sent);
      // One attempt plus MAX_IN_PROGRESS_RETRIES.
      expect(fetchMock).toHaveBeenCalledTimes(21);
    });

    it('maxRetries: 0 disables this wait too', async () => {
      const c = createClient({ apiKey: API_KEY, maxRetries: 0 });
      fetchMock.mockResolvedValueOnce(inProgress());
      await expect(
        c.queue.submit('m', { input: { prompt: 'x' }, idempotencyKey: 'order-42' }),
      ).rejects.toMatchObject({ code: 'request_in_progress', idempotencyKey: 'order-42' });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  });

  it('puts the key on any error from submit', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(402, { error: { type: 'billing_error', code: 'subscription_required', message: 'x' } }),
    );
    await expect(
      client.queue.submit('m', { input: { prompt: 'x' }, idempotencyKey: 'order-7' }),
    ).rejects.toMatchObject({ code: 'subscription_required', idempotencyKey: 'order-7' });
  });
});

describe('request timeout', () => {
  /** A fetch that never answers until its signal aborts (a stalled socket). */
  const stalled = () =>
    fetchMock.mockImplementation(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          if (!signal) return;
          if (signal.aborted) {
            reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
            return;
          }
          signal.addEventListener(
            'abort',
            () => reject(signal.reason ?? new DOMException('Aborted', 'AbortError')),
            { once: true },
          );
        }),
    );

  it('aborts a stalled request after timeoutMs with a request_timeout ClipiaApiError', async () => {
    stalled();
    const c = createClient({ apiKey: API_KEY, timeoutMs: 20, maxRetries: 0 });
    const err = await c.models.list().catch((e) => e);
    expect(err).toBeInstanceOf(ClipiaApiError);
    expect(err).toMatchObject({ code: 'request_timeout', type: 'timeout_error', status: 0 });
    expect(err.message).toBe('Request timed out after 20ms.');
  });

  it('passes an AbortSignal with a timeout to fetch by default (60 s)', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { models: [] }));
    await client.models.list();
    const signal = (callArgs(0).init as RequestInit).signal;
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(signal?.aborted).toBe(false);
  });

  it('timeoutMs: 0 disables the timeout and passes only the caller signal', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { models: [] }));
    const c = createClient({ apiKey: API_KEY, timeoutMs: 0 });
    const own = new AbortController();
    await c.models.list(own.signal);
    expect((callArgs(0).init as RequestInit).signal).toBe(own.signal);
  });

  it('a caller abort still surfaces as AbortError, not as a timeout', async () => {
    stalled();
    const c = createClient({ apiKey: API_KEY, timeoutMs: 10_000, maxRetries: 0 });
    const own = new AbortController();
    const pending = c.account.get(own.signal).catch((e) => e);
    own.abort();
    const err = await pending;
    expect(err).toBeInstanceOf(DOMException);
    expect((err as DOMException).name).toBe('AbortError');
  });

  it('submit retries a timed-out attempt with the same Idempotency-Key', async () => {
    let calls = 0;
    fetchMock.mockImplementation((_url, init) => {
      calls += 1;
      if (calls === 1) {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
        });
      }
      return Promise.resolve(
        jsonResponse(200, { request_id: 'req-t', status: 'IN_QUEUE', status_url: '', response_url: '' }),
      );
    });
    const c = createClient({ apiKey: API_KEY, timeoutMs: 20, retryDelayMs: 0 });
    const res = await c.queue.submit('m', { input: { prompt: 'x' } });
    expect(res.request_id).toBe('req-t');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const k0 = (callArgs(0).init.headers as Record<string, string>)['Idempotency-Key'];
    const k1 = (callArgs(1).init.headers as Record<string, string>)['Idempotency-Key'];
    expect(k1).toBe(k0);
  });

  it.each([
    ['AbortSignal.timeout()', () => AbortSignal.timeout(5)],
    [
      'abort(new Error())',
      () => {
        const own = new AbortController();
        setTimeout(() => own.abort(new Error('stop')), 5);
        return own.signal;
      },
    ],
  ])('a caller abort is AbortError whatever the reason: %s', async (_name, makeSignal) => {
    stalled();
    const c = createClient({ apiKey: API_KEY, timeoutMs: 10_000 });
    const err = await c.models.list(makeSignal()).catch((e) => e);
    expect(err).toBeInstanceOf(DOMException);
    expect((err as DOMException).name).toBe('AbortError');
  });

  it('a caller abort is AbortError with the timeout disabled too', async () => {
    stalled();
    const c = createClient({ apiKey: API_KEY, timeoutMs: 0 });
    const own = new AbortController();
    const pending = c.models.list(own.signal).catch((e) => e);
    own.abort(new Error('stop'));
    expect(((await pending) as DOMException).name).toBe('AbortError');
  });

  it('rejects an invalid timeoutMs', () => {
    for (const timeoutMs of [-1, Number.NaN, 1500.5, 0.1 * 3 * 1000, 2 ** 31, Number.POSITIVE_INFINITY]) {
      expect(() => createClient({ apiKey: API_KEY, timeoutMs })).toThrow(TypeError);
    }
    expect(() => createClient({ apiKey: API_KEY, timeoutMs: 2 ** 31 - 1 })).not.toThrow();
  });

  describe('runtime without AbortSignal.any or AbortSignal.timeout', () => {
    const statics = AbortSignal as unknown as { any?: unknown; timeout?: unknown };
    const realAny = statics.any;
    const realTimeout = statics.timeout;

    afterEach(() => {
      statics.any = realAny;
      statics.timeout = realTimeout;
    });

    it('still times out through a timer', async () => {
      statics.any = undefined;
      statics.timeout = undefined;
      stalled();
      const c = createClient({ apiKey: API_KEY, timeoutMs: 20, maxRetries: 0 });
      await expect(c.models.list()).rejects.toMatchObject({ code: 'request_timeout', status: 0 });
    });

    it('releases the timer after a normal answer', async () => {
      statics.any = undefined;
      statics.timeout = undefined;
      const clear = vi.spyOn(globalThis, 'clearTimeout');
      fetchMock.mockResolvedValueOnce(jsonResponse(200, { data: [] }));
      await createClient({ apiKey: API_KEY, timeoutMs: 10_000 }).models.list();
      expect(clear).toHaveBeenCalled();
      clear.mockRestore();
    });

    it('tells a caller abort from a timeout without AbortSignal.any', async () => {
      statics.any = undefined;
      stalled();
      const c = createClient({ apiKey: API_KEY, timeoutMs: 20, maxRetries: 0 });
      await expect(c.models.list(new AbortController().signal)).rejects.toMatchObject({
        code: 'request_timeout',
      });

      const own = new AbortController();
      const pending = createClient({ apiKey: API_KEY, timeoutMs: 10_000 })
        .models.list(own.signal)
        .catch((e) => e);
      own.abort();
      expect(((await pending) as DOMException).name).toBe('AbortError');
    });
  });
});

describe('queue.status', () => {
  it('maps the status response', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, {
        request_id: 'req-1',
        status: 'IN_PROGRESS',
        queue_position: null,
        progress: 45,
        logs: [],
      }),
    );

    const status = await client.queue.status('req-1');
    expect(status.status).toBe('IN_PROGRESS');
    expect(status.progress).toBe(45);
    expect(callArgs().url).toBe(`${BASE_URL}/v1/requests/req-1/status`);
    expect(callArgs().init.method).toBe('GET');
  });
});

describe('queue.result', () => {
  it('maps a COMPLETED 200 result with pending=false', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, {
        request_id: 'req-1',
        status: 'COMPLETED',
        model: 'nano-banana-2',
        output: { images: [{ url: 'https://media.clipia.ai/a.png', width: 1024, height: 1024 }] },
        cost: 12,
      }),
    );

    const result = await client.queue.result('req-1');
    expect(result.status).toBe('COMPLETED');
    expect(result.pending).toBe(false);
    expect(result.output?.images?.[0]?.url).toBe('https://media.clipia.ai/a.png');
    expect(callArgs().url).toBe(`${BASE_URL}/v1/requests/req-1`);
  });

  it('returns pending=true on a 202 instead of throwing', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(202, { request_id: 'req-1', status: 'IN_PROGRESS' }),
    );

    const result = await client.queue.result('req-1');
    expect(result.pending).toBe(true);
    expect(result.status).toBe('IN_PROGRESS');
  });

  it('exposes audio_dropped in warnings of the result and of the status', async () => {
    const warning = {
      code: 'audio_dropped',
      parameter: 'generate_audio',
      message: 'The video is generated without sound.',
    };
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, {
        request_id: 'req-1',
        status: 'COMPLETED',
        model: 'seedance-2-fast-t2v',
        output: { video: { url: 'https://media.clipia.ai/a.mp4' } },
        cost: 40,
        warnings: [warning],
      }),
    );
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, { request_id: 'req-1', status: 'IN_PROGRESS', warnings: [warning] }),
    );

    const result = await client.queue.result('req-1');
    expect(result.warnings).toEqual([warning]);
    expect(result.warnings?.[0]?.code).toBe('audio_dropped');

    const status = await client.queue.status('req-1');
    expect(status.warnings).toEqual([warning]);
  });
});

describe('queue.list', () => {
  it('hits /v1/requests without a query by default', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, { object: 'list', data: [], has_more: false, next_cursor: null }),
    );
    const page = await client.queue.list();
    expect(page).toEqual({ object: 'list', data: [], has_more: false, next_cursor: null });
    expect(callArgs().url).toBe(`${BASE_URL}/v1/requests`);
    expect(callArgs().init.method).toBe('GET');
  });

  it('passes filters, limit and cursor as query parameters', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, {
        object: 'list',
        data: [
          {
            request_id: 'req-1',
            status: 'COMPLETED',
            media_kind: 'video',
            model: 'seedance-2-fast-i2v',
            prompt: 'A fox in the snow',
            preview_url: 'https://media.clipia.ai/works/a-thumb.jpg',
            output: { video: { url: 'https://media.clipia.ai/works/a.mp4' } },
            cost: 23,
            created_at: '2026-06-01T12:00:00.000Z',
            completed_at: '2026-06-01T12:00:42.000Z',
          },
        ],
        has_more: true,
        next_cursor: 'abc_-1',
      }),
    );
    const page = await client.queue.list({
      type: 'video',
      status: 'COMPLETED',
      limit: 5,
      cursor: 'prev_cursor-1',
    });
    expect(page.data[0]?.request_id).toBe('req-1');
    expect(page.next_cursor).toBe('abc_-1');
    expect(callArgs().url).toBe(
      `${BASE_URL}/v1/requests?type=video&status=COMPLETED&limit=5&cursor=prev_cursor-1`,
    );
  });

  it('surfaces 403 insufficient_scope as ClipiaApiError', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(403, {
        error: { type: 'permission_error', code: 'insufficient_scope', message: 'scope read' },
      }),
    );
    const err = await client.queue.list().catch((e) => e);
    expect(err).toBeInstanceOf(ClipiaApiError);
    expect(err.status).toBe(403);
    expect(err.code).toBe('insufficient_scope');
  });
});

describe('models.estimate', () => {
  it('POSTs /v1/models/{slug}/estimate with the input and returns credits', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { credits: 12 }));

    const res = await client.models.estimate('nano-banana-2', {
      prompt: 'a sunset',
      aspect_ratio: '16:9',
    });

    expect(res.credits).toBe(12);
    const { url, init } = callArgs();
    expect(url).toBe(`${BASE_URL}/v1/models/nano-banana-2/estimate`);
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body as string)).toEqual({
      input: { prompt: 'a sunset', aspect_ratio: '16:9' },
    });
  });
});

describe('subscribe', () => {
  it('polls until COMPLETED and resolves the result', async () => {
    fetchMock
      // submit
      .mockResolvedValueOnce(
        jsonResponse(200, {
          request_id: 'req-9',
          status: 'IN_QUEUE',
          queue_position: 1,
          status_url: '',
          response_url: '',
        }),
      )
      // status poll 1
      .mockResolvedValueOnce(jsonResponse(200, { request_id: 'req-9', status: 'IN_QUEUE', queue_position: 0 }))
      // status poll 2
      .mockResolvedValueOnce(jsonResponse(200, { request_id: 'req-9', status: 'IN_PROGRESS', progress: 50 }))
      // status poll 3 -> terminal
      .mockResolvedValueOnce(jsonResponse(200, { request_id: 'req-9', status: 'COMPLETED' }))
      // result
      .mockResolvedValueOnce(
        jsonResponse(200, {
          request_id: 'req-9',
          status: 'COMPLETED',
          output: { images: [{ url: 'https://media.clipia.ai/x.png' }] },
          cost: 12,
        }),
      );

    const updates: string[] = [];
    const out = await client.subscribe('nano-banana-2', {
      input: { prompt: 'cat' },
      pollIntervalMs: 1,
      onQueueUpdate: (s) => updates.push(s.status),
    });

    expect(out.status).toBe('COMPLETED');
    expect(out.output?.images?.[0]?.url).toBe('https://media.clipia.ai/x.png');
    // initial enqueue update + 3 status polls.
    expect(updates).toEqual(['IN_QUEUE', 'IN_QUEUE', 'IN_PROGRESS', 'COMPLETED']);
    // submit + 3 status + result = 5 calls.
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });

  it('#5943: forwards maxCredits to the submit body', async () => {
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse(200, { request_id: 'req-m', status: 'COMPLETED', status_url: '', response_url: '' }),
      )
      .mockResolvedValueOnce(jsonResponse(200, { request_id: 'req-m', status: 'COMPLETED' }))
      .mockResolvedValueOnce(jsonResponse(200, { request_id: 'req-m', status: 'COMPLETED', cost: 2 }));

    await client.subscribe('nano-banana-2', { input: { prompt: 'cat' }, maxCredits: 7, pollIntervalMs: 1 });

    const submitInit = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect(JSON.parse(submitInit.body as string)).toEqual({ input: { prompt: 'cat' }, max_credits: 7 });
  });

  it('fetches the result even when terminal status is FAILED', async () => {
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse(200, { request_id: 'req-f', status: 'IN_QUEUE', status_url: '', response_url: '' }),
      )
      .mockResolvedValueOnce(jsonResponse(200, { request_id: 'req-f', status: 'FAILED' }))
      .mockResolvedValueOnce(
        jsonResponse(200, {
          request_id: 'req-f',
          status: 'FAILED',
          error: { code: 'generation_failed', message: 'boom' },
        }),
      );

    const out = await client.subscribe('m', { input: { prompt: 'x' }, pollIntervalMs: 1 });
    expect(out.status).toBe('FAILED');
    expect(out.error?.code).toBe('generation_failed');
  });

  it('stops polling on terminal CANCELED (regression: subscribe must not hang)', async () => {
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse(200, { request_id: 'req-c', status: 'IN_QUEUE', status_url: '', response_url: '' }),
      )
      .mockResolvedValueOnce(jsonResponse(200, { request_id: 'req-c', status: 'CANCELED' }))
      .mockResolvedValueOnce(jsonResponse(200, { request_id: 'req-c', status: 'CANCELED' }));

    const out = await client.subscribe('m', { input: { prompt: 'x' }, pollIntervalMs: 1, timeoutMs: 500 });
    expect(out.status).toBe('CANCELED');
  });

  it('retries a transient 503 during polling instead of failing the whole op', async () => {
    fetchMock
      // submit
      .mockResolvedValueOnce(
        jsonResponse(200, { request_id: 'req-r', status: 'IN_QUEUE', status_url: '', response_url: '' }),
      )
      // status poll 1 -> transient 503 (should be retried, not surfaced)
      .mockResolvedValueOnce(
        jsonResponse(503, { error: { type: 'api_error', code: 'service_unavailable', message: 'try later' } }),
      )
      // status poll 2 -> terminal
      .mockResolvedValueOnce(jsonResponse(200, { request_id: 'req-r', status: 'COMPLETED' }))
      // result
      .mockResolvedValueOnce(
        jsonResponse(200, {
          request_id: 'req-r',
          status: 'COMPLETED',
          output: { images: [{ url: 'https://media.clipia.ai/r.png' }] },
        }),
      );

    const out = await client.subscribe('m', { input: { prompt: 'x' }, pollIntervalMs: 1 });
    expect(out.status).toBe('COMPLETED');
    expect(out.output?.images?.[0]?.url).toBe('https://media.clipia.ai/r.png');
    // submit + (503 + COMPLETED) status + result = 4 calls; the 503 did not abort.
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('gives up after exhausting poll retries on persistent transient errors', async () => {
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse(200, { request_id: 'req-e', status: 'IN_QUEUE', status_url: '', response_url: '' }),
      )
      // every status poll fails transiently; fresh Response per call.
      .mockImplementation(async () =>
        jsonResponse(500, { error: { type: 'api_error', code: 'internal_error', message: 'boom' } }),
      );

    const err = await client
      .subscribe('m', { input: { prompt: 'x' }, pollIntervalMs: 1, timeoutMs: 60_000 })
      .catch((e) => e);
    expect(err).toBeInstanceOf(ClipiaApiError);
    expect(err.status).toBe(500);
    // submit + (MAX_POLL_RETRIES=4 retries + 1 final throw) = 1 + 5 = 6 calls.
    expect(fetchMock).toHaveBeenCalledTimes(6);
  });

  it('does not retry a non-transient error (e.g. 404) during polling', async () => {
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse(200, { request_id: 'req-n', status: 'IN_QUEUE', status_url: '', response_url: '' }),
      )
      .mockResolvedValueOnce(
        jsonResponse(404, { error: { type: 'invalid_request_error', code: 'not_found', message: 'gone' } }),
      );

    const err = await client
      .subscribe('m', { input: { prompt: 'x' }, pollIntervalMs: 1 })
      .catch((e) => e);
    expect(err).toBeInstanceOf(ClipiaApiError);
    expect(err.status).toBe(404);
    // submit + single failing status (no retry) = 2 calls.
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('retries a transient failure of the final result read', async () => {
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse(200, { request_id: 'req-z', status: 'IN_QUEUE', status_url: '', response_url: '' }),
      )
      .mockResolvedValueOnce(jsonResponse(200, { request_id: 'req-z', status: 'COMPLETED' }))
      .mockResolvedValueOnce(
        jsonResponse(503, { error: { type: 'api_error', code: 'service_unavailable', message: 'x' } }),
      )
      .mockResolvedValueOnce(jsonResponse(200, { request_id: 'req-z', status: 'COMPLETED', output: {} }));

    const out = await client.subscribe('m', { input: { prompt: 'x' }, pollIntervalMs: 1 });
    expect(out.status).toBe('COMPLETED');
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('errors after a successful submit carry the requestId', async () => {
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse(200, { request_id: 'req-y', status: 'IN_QUEUE', status_url: '', response_url: '' }),
      )
      .mockResolvedValueOnce(jsonResponse(200, { request_id: 'req-y', status: 'COMPLETED' }))
      .mockImplementation(async () =>
        jsonResponse(500, { error: { type: 'api_error', code: 'internal_error', message: 'x' } }),
      );

    const fromResult = await client
      .subscribe('m', { input: { prompt: 'x' }, pollIntervalMs: 1 })
      .catch((e) => e);
    expect(fromResult).toMatchObject({ status: 500, requestId: 'req-y' });

    fetchMock.mockReset();
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse(200, { request_id: 'req-x', status: 'IN_QUEUE', status_url: '', response_url: '' }),
      )
      .mockResolvedValueOnce(
        jsonResponse(402, { error: { type: 'billing_error', code: 'insufficient_quota', message: 'x' } }),
      );
    const fromStatus = await client
      .subscribe('m', { input: { prompt: 'x' }, pollIntervalMs: 1 })
      .catch((e) => e);
    expect(fromStatus).toMatchObject({ status: 402, requestId: 'req-x' });
  });

  it('a 429 with Retry-After does not use up the poll retries', async () => {
    const paced = () =>
      new Response(
        JSON.stringify({ error: { type: 'rate_limit_error', code: 'rate_limit_exceeded', message: 'x' } }),
        { status: 429, headers: { 'Content-Type': 'application/json', 'Retry-After': '0' } },
      );
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, { request_id: 'req-p', status: 'IN_QUEUE', status_url: '', response_url: '' }),
    );
    // More in a row than MAX_POLL_RETRIES (4).
    for (let i = 0; i < 8; i += 1) fetchMock.mockResolvedValueOnce(paced());
    fetchMock
      .mockResolvedValueOnce(jsonResponse(200, { request_id: 'req-p', status: 'COMPLETED' }))
      .mockResolvedValueOnce(jsonResponse(200, { request_id: 'req-p', status: 'COMPLETED', output: {} }));

    const out = await client.subscribe('m', { input: { prompt: 'x' }, pollIntervalMs: 1 });
    expect(out.status).toBe('COMPLETED');
    expect(fetchMock).toHaveBeenCalledTimes(11);
  });

  it('a 429 without Retry-After still counts as a failure', async () => {
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse(200, { request_id: 'req-q', status: 'IN_QUEUE', status_url: '', response_url: '' }),
      )
      .mockImplementation(async () =>
        jsonResponse(429, { error: { type: 'rate_limit_error', code: 'rate_limit_exceeded', message: 'x' } }),
      );
    const err = await client
      .subscribe('m', { input: { prompt: 'x' }, pollIntervalMs: 1, timeoutMs: 60_000 })
      .catch((e) => e);
    expect(err).toMatchObject({ status: 429, requestId: 'req-q' });
    expect(fetchMock).toHaveBeenCalledTimes(6);
  });

  it('the deadline bounds a pause the server asked for', async () => {
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse(200, { request_id: 'req-d', status: 'IN_QUEUE', status_url: '', response_url: '' }),
      )
      .mockImplementation(
        async () =>
          new Response(
            JSON.stringify({ error: { type: 'rate_limit_error', code: 'rate_limit_exceeded', message: 'x' } }),
            { status: 429, headers: { 'Content-Type': 'application/json', 'Retry-After': '30' } },
          ),
      );

    const started = Date.now();
    const err = await client
      .subscribe('m', { input: { prompt: 'x' }, pollIntervalMs: 1, timeoutMs: 50 })
      .catch((e) => e);
    expect(err).toMatchObject({ code: 'subscribe_timeout', requestId: 'req-d' });
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('the deadline bounds the pause between polls', async () => {
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse(200, { request_id: 'req-i', status: 'IN_QUEUE', status_url: '', response_url: '' }),
      )
      .mockImplementation(async () =>
        jsonResponse(200, { request_id: 'req-i', status: 'IN_PROGRESS', progress: 10 }),
      );

    const started = Date.now();
    await expect(
      client.subscribe('m', { input: { prompt: 'x' }, pollIntervalMs: 30_000, timeoutMs: 50 }),
    ).rejects.toMatchObject({ code: 'subscribe_timeout', requestId: 'req-i' });
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('reads a finished result even if the deadline has just passed', async () => {
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse(200, { request_id: 'req-l', status: 'IN_QUEUE', status_url: '', response_url: '' }),
      )
      .mockImplementationOnce(async () => {
        await new Promise((resolve) => setTimeout(resolve, 30));
        return jsonResponse(200, { request_id: 'req-l', status: 'COMPLETED' });
      })
      .mockResolvedValueOnce(jsonResponse(200, { request_id: 'req-l', status: 'COMPLETED', output: {} }));

    const out = await client.subscribe('m', { input: { prompt: 'x' }, pollIntervalMs: 1, timeoutMs: 5 });
    expect(out.status).toBe('COMPLETED');
  });

  it('throws a subscribe_timeout ClipiaApiError when the deadline passes', async () => {
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse(200, { request_id: 'req-t', status: 'IN_QUEUE', status_url: '', response_url: '' }),
      )
      // Fresh Response per call: a Response body can only be read once.
      .mockImplementation(async () =>
        jsonResponse(200, { request_id: 'req-t', status: 'IN_PROGRESS', progress: 10 }),
      );

    await expect(
      client.subscribe('m', { input: { prompt: 'x' }, pollIntervalMs: 1, timeoutMs: 5 }),
    ).rejects.toMatchObject({ name: 'ClipiaApiError', code: 'subscribe_timeout' });
  });
});

describe('models & account', () => {
  it('models.list hits /v1/models', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { data: [{ slug: 'a', type: 'image', name: 'A' }] }));
    const res = await client.models.list();
    expect(res.data[0]).toMatchObject({ slug: 'a' });
    expect(callArgs().url).toBe(`${BASE_URL}/v1/models`);
  });

  it('models.list accepts OpenAI-compatible LLM entries', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, {
        object: 'list',
        data: [
          {
            id: 'gpt-5.6-sol',
            canonical_slug: 'openai/gpt-5.6-sol',
            object: 'model',
            name: 'GPT-5.6 Sol',
            created: 1783555200,
            owned_by: 'openai',
            description: 'Flagship model',
            context_length: 400000,
            architecture: {
              modality: 'text+image->text',
              input_modalities: ['text', 'image'],
              output_modalities: ['text'],
              tokenizer: 'GPT',
            },
            pricing: { prompt: '0.00000499875', completion: '0.00003' },
            top_provider: {
              context_length: 400000,
              max_completion_tokens: 8192,
              is_moderated: false,
            },
            supported_parameters: ['tools'],
            per_request_limits: null,
          },
        ],
      }),
    );
    const res = await client.models.list();
    expect(res.object).toBe('list');
    expect(res.data[0]).toMatchObject({
      id: 'gpt-5.6-sol',
      context_length: 400000,
    });
  });

  it('models.get hits /v1/models/{slug}', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { slug: 'nano-banana-2', type: 'image', name: 'NB2' }));
    const res = await client.models.get('nano-banana-2');
    expect(res).toMatchObject({ slug: 'nano-banana-2' });
    expect(callArgs().url).toBe(`${BASE_URL}/v1/models/nano-banana-2`);
  });

  it('account.get hits /v1/account', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, {
        account_id: 'acc',
        balance: { credits: 1840 },
        usage_30d: { requests: 512, credits_spent: 6120 },
      }),
    );
    const res = await client.account.get();
    expect(res.balance.credits).toBe(1840);
    expect(callArgs().url).toBe(`${BASE_URL}/v1/account`);
  });
});

describe('error mapping', () => {
  it('maps a 401 envelope to ClipiaApiError with code/type/status', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(401, {
        error: { type: 'authentication_error', code: 'invalid_api_key', message: 'bad key' },
      }),
    );

    const err = await client.account.get().catch((e) => e);
    expect(err).toBeInstanceOf(ClipiaApiError);
    expect(err.status).toBe(401);
    expect(err.code).toBe('invalid_api_key');
    expect(err.type).toBe('authentication_error');
    expect(err.message).toBe('bad key');
  });

  it('maps a 402 insufficient_credits on submit', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(402, {
        error: { type: 'invalid_request_error', code: 'insufficient_credits', message: 'no credits' },
      }),
    );

    const err = await client.queue
      .submit('m', { input: { prompt: 'x' } })
      .catch((e) => e);
    expect(err).toBeInstanceOf(ClipiaApiError);
    expect(err.status).toBe(402);
    expect(err.code).toBe('insufficient_credits');
  });

  it('wraps network failures into a network_error ClipiaApiError', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('fetch failed'));
    const err = await client.models.list().catch((e) => e);
    expect(err).toBeInstanceOf(ClipiaApiError);
    expect(err.code).toBe('network_error');
    expect(err.status).toBe(0);
  });

  it('does not leak the request path in the network error message', async () => {
    const c = createClient({ apiKey: API_KEY, baseUrl: 'https://internal-host.local' });
    fetchMock.mockRejectedValueOnce(new TypeError('fetch failed'));
    const err = await c.models.get('secret-slug').catch((e) => e);
    expect(err).toBeInstanceOf(ClipiaApiError);
    expect(err.message).toBe('Network request failed: fetch failed');
    expect(err.message).not.toContain('/v1/models');
    expect(err.message).not.toContain('secret-slug');
    expect(err.message).not.toContain('internal-host.local');
  });
});

describe('URL encoding & idempotency key generation', () => {
  it('URL-encodes the model slug in the submit path', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, { request_id: 'r', status: 'IN_QUEUE', status_url: '', response_url: '' }),
    );
    await client.queue.submit('weird/slug x', { input: { prompt: 'p' } });
    expect(callArgs().url).toBe(`${BASE_URL}/v1/models/weird%2Fslug%20x`);
  });

  it('URL-encodes the request id in the status path', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, { request_id: 'r', status: 'IN_PROGRESS' }),
    );
    await client.queue.status('id/with space');
    expect(callArgs().url).toBe(`${BASE_URL}/v1/requests/id%2Fwith%20space/status`);
  });

  it('throws when no secure crypto is available (no Math.random fallback)', async () => {
    // Remove crypto entirely so the UUID generator must fail loudly rather
    // than degrade to a weak PRNG for the idempotency key.
    vi.stubGlobal('crypto', undefined);
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, { request_id: 'r', status: 'IN_QUEUE', status_url: '', response_url: '' }),
    );
    await expect(
      client.queue.submit('m', { input: { prompt: 'x' } }),
    ).rejects.toThrow(/Secure crypto .* is not available/);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('avatars (#6655)', () => {
  const AVATAR = '3f0c9a52-7d1e-4b8a-9c2f-5e6d7a8b9c01';

  it('create sends an auto Idempotency-Key and the body as is; estimate has no key', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, { avatar_id: AVATAR, status: 'creating', cost_credits: 20 }),
    );
    const body = { name: 'Mira', description: 'A red-haired woman of about 30' };
    const created = await client.avatars.create(body);
    expect(created.avatar_id).toBe(AVATAR);
    const { url, init } = callArgs();
    expect(url).toBe(`${BASE_URL}/v1/avatars`);
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body as string)).toEqual(body);
    const headers = init.headers as Record<string, string>;
    expect(headers['Idempotency-Key']).toMatch(/^[0-9a-f-]{36}$/);

    fetchMock.mockResolvedValueOnce(jsonResponse(200, { credits: 45 }));
    await client.avatars.estimate(body);
    const estimate = callArgs(1);
    expect(estimate.url).toBe(`${BASE_URL}/v1/avatars/estimate`);
    expect((estimate.init.headers as Record<string, string>)['Idempotency-Key']).toBeUndefined();
  });

  it('#5943: maxCredits goes as max_credits in create and generate bodies', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { avatar_id: AVATAR, cost_credits: 20 }));
    const body = { name: 'Mira', description: 'A red-haired woman of about 30' };
    await client.avatars.create(body, { maxCredits: 50 });
    expect(JSON.parse(callArgs().init.body as string)).toEqual({ ...body, max_credits: 50 });
    expect(body).toEqual({ name: 'Mira', description: 'A red-haired woman of about 30' });

    fetchMock.mockResolvedValueOnce(jsonResponse(200, { status: 'started', request_ids: [] }));
    await client.avatars.generate(AVATAR, { kind: 'photo' }, { maxCredits: 12 });
    expect(JSON.parse(callArgs(1).init.body as string)).toEqual({ kind: 'photo', max_credits: 12 });
  });

  it('get passes the card query; update is a PATCH; delete needs confirmName', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { avatar_id: AVATAR, assets: [] }));
    await client.avatars.get(AVATAR, { waitSeconds: 20, includeOptions: true, limit: 5 });
    expect(callArgs().url).toBe(
      `${BASE_URL}/v1/avatars/${AVATAR}?wait_seconds=20&include_options=true&limit=5`,
    );

    fetchMock.mockResolvedValueOnce(jsonResponse(200, { action: 'rename', avatar: {} }));
    await client.avatars.update(AVATAR, { name: 'Anna Smith' });
    expect(callArgs(1).init.method).toBe('PATCH');
    expect(JSON.parse(callArgs(1).init.body as string)).toEqual({ name: 'Anna Smith' });

    // @ts-expect-error confirmName is required
    await expect(client.avatars.delete(AVATAR, {})).rejects.toThrow(TypeError);
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { action: 'delete', deleted: true }));
    await client.avatars.delete(AVATAR, { confirmName: 'Anna Smith', deletePhotos: false });
    expect(callArgs(2).url).toBe(
      `${BASE_URL}/v1/avatars/${AVATAR}?confirm_name=Anna+Smith&delete_photos=false`,
    );
    expect(callArgs(2).init.method).toBe('DELETE');
  });

  it('generate keeps an explicit key on the thrown error; estimateGenerate posts to /estimate', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(402, {
        error: { type: 'billing_error', code: 'insufficient_credits', message: 'Top up' },
      }),
    );
    const error = await client.avatars
      .generate(AVATAR, { kind: 'photoshoot', pack_id: 'blogger' }, { idempotencyKey: 'k-1' })
      .catch((err: unknown) => err);
    expect(error).toBeInstanceOf(ClipiaApiError);
    expect((error as ClipiaApiError).idempotencyKey).toBe('k-1');
    expect(callArgs().url).toBe(`${BASE_URL}/v1/avatars/${AVATAR}/generate`);
    expect((callArgs().init.headers as Record<string, string>)['Idempotency-Key']).toBe('k-1');

    fetchMock.mockResolvedValueOnce(jsonResponse(200, { kind: 'talking', credits: null }));
    const estimate = await client.avatars.estimateGenerate(AVATAR, {
      kind: 'talking',
      audio_url: 'https://example.com/voice.wav',
    });
    expect(estimate.credits).toBeNull();
    expect(callArgs(1).url).toBe(`${BASE_URL}/v1/avatars/${AVATAR}/generate/estimate`);
  });

  it('wardrobe: add is a POST, remove is a DELETE by id', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { action: 'add_wardrobe_item' }));
    await client.avatars.addWardrobeItem({ kind: 'outfit', image_url: 'https://example.com/c.jpg' });
    expect(callArgs().url).toBe(`${BASE_URL}/v1/avatars/wardrobe`);
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { action: 'remove_wardrobe_item' }));
    await client.avatars.removeWardrobeItem('item-1');
    expect(callArgs(1).url).toBe(`${BASE_URL}/v1/avatars/wardrobe/item-1`);
    expect(callArgs(1).init.method).toBe('DELETE');
  });
});
