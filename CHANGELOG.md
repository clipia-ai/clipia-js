# Changelog — clipia-ai (TypeScript)

## 1.6.0 — Unreleased

- `queue.list({ type?, status?, limit?, cursor? })` — own generations of the
  key's account, newest first (`GET /v1/requests`, scope `read`). Each entry has
  the result fields of `queue.result` plus `media_kind`, a prompt excerpt and
  `preview_url`; follow `next_cursor` until it is `null`. New types
  `RequestList`, `RequestListItem`, `ListRequestsOptions`, `RequestListType`.
- `clipia.avatars` — avatars of the Avatars section (`/v1/avatars`, the same
  logic as the MCP avatar tools): `list`, `create` (1–4 photos with consent or a
  description), `estimate`, `get` (card, server-side wait, section catalog),
  `update` (one change: name, voice or portrait), `delete` (with the exact
  name), `generate` (photoshoot, photo, look, video, talking, motion, portrait,
  character sheet; read each `request_id` with `queue.result`),
  `estimateGenerate`, `addWardrobeItem`, `removeWardrobeItem`. Paid calls send
  one `Idempotency-Key` per call (pass `idempotencyKey` to retry safely) and
  keep it on a thrown `ClipiaApiError`.
- `queue.submit` / `subscribe` accept `maxCredits`, the spending limit of the
  call in credits (sent as `max_credits`). When the estimated cost — the price
  `models.estimate` returns — is above it, the API answers
  `402 cost_exceeds_limit`: nothing is started or charged, and the error body
  carries `cost` and `max_credits`. `"cost_exceeds_limit"` joined
  `ApiErrorCode`. The key budget and balance checks still apply.
  `avatars.create` and `avatars.generate` take the same `maxCredits` in their
  options, checked against the section quote of `avatars.estimate` /
  `estimateGenerate`.
- Every HTTP request now has a timeout: `timeoutMs` in `createClient({...})`, an
  integer from `0` to `2147483647`, default `60_000` (60 s for connect, headers
  and body together), `0` disables it. A stalled request surfaces as
  `ClipiaApiError` with `code: 'request_timeout'` (`type: 'timeout_error'`,
  `status: 0`); `queue.submit` / `subscribe` treat it as transient and retry
  under the usual rules with the same `Idempotency-Key`. Runtimes without
  `AbortSignal.timeout` get the same behaviour from a timer.
- `queue.submit` waits out `409 request_in_progress` (an earlier attempt of the
  call, one that timed out for example, is still being processed): up to 60 s
  with the same `Idempotency-Key`, outside the `maxRetries` budget.
  `maxRetries: 0` disables this wait too.
- `ClipiaApiError` gained `idempotencyKey` (every error from `queue.submit` /
  `subscribe` while submitting: the job may already be running, repeat with this
  key instead of creating a second one) and `requestId` (every error `subscribe`
  raises after a successful submit).
- `subscribe`: the final `queue.result` read retries transient failures like a
  status poll; a `429` with `Retry-After` no longer uses up the consecutive
  failure budget; no pause outlasts the `timeoutMs` deadline, including one the
  server asked for.
- A caller's `signal` always surfaces as `AbortError`, whatever reason it was
  aborted with (`AbortSignal.timeout()`, `abort(new Error(...))`). It used to
  read as a retryable `network_error`.
- Retry backoff uses jitter with a floor: the wait before a retry of `submit` and
  before a retry of a transient polling error is a uniform random value between
  half and all of `min(base * 2 ** attempt, 30 000)` instead of the exact
  exponential value, so clients that failed together no longer retry together.
  `Retry-After` still wins when the server sends it.
- Types: `Account.balance` is `AccountBalance` with the optional `api_credits`,
  `account_credits` and `spend_order` of a live key, and `ApiErrorEnvelope`
  gained `topup_url` — where to top up the API balance on
  `402 insufficient_credits`. A live key works without a subscription on the API
  balance.
- Types: `queue_position` on `SubmitResponse` / `StatusResponse` marked
  `@deprecated` — the API always returns `0`; rely on `status` / `progress`.

## 1.5.0 — 2026-10-13

- Types: `InputWarning` and `warnings?: InputWarning[]` on `SubmitResponse` and
  `EstimateResponse` — `input` keys the model will not apply (a typo, a
  parameter of another model). The request is still accepted and handled exactly
  as before; the field is absent when nothing was ignored.

## 1.4.0 — 2026-10-12

- Types: `GenerationOutput.audios` (every audio track — music models return
  several variants; the first equals `audio`), `ModelPricing.estimate_required`
  (the price depends on the input: call `estimate`), `ResultResponse.cost`
  documented as the charged amount (0 for `FAILED` / `CANCELED`).

## 1.3.0 — 2026-10-09

- `queue.submit` / `subscribe` retry transient failures (network error, 429,
  500/502/503/504) up to `maxRetries` times (default 2) reusing **one**
  `Idempotency-Key` per call, so a retry never enqueues or charges twice.
  `Retry-After` is honored; otherwise capped exponential backoff seeded by
  `retryDelayMs` (default 500). Both knobs live in `createClient({...})`;
  `maxRetries: 0` restores the previous behaviour.
- CLI: `clipia generate --idempotency-key <key>`.
- Types: `ApiErrorType` / `ApiErrorCode` unions (incl. `subscription_required`,
  `concurrency_limit_exceeded`, `webhook_url_invalid`, `model_not_found`),
  `ModelSummary.type` includes `audio`, `OutputAudio` documented as MP3.
- README: speech and music example, idempotency and retries section, error
  table, audio catalog fields, MCP tool list with `generate_audio` /
  `generate_music`.
