# clipia

Official TypeScript client and `clipia` CLI for the [Clipia](https://api.clipia.ai)
public API — a queue-based API for AI image, video, speech and music generation.

The flow is `submit → status → result` plus a high-level `subscribe`, with
Clipia-native method names and credit-based billing.

- Zero runtime dependencies in the SDK core (built on the global `fetch`).
- Dual **ESM + CJS** builds with bundled TypeScript types.
- Built-in **webhook signature verification** (HMAC-SHA256, timing-safe).
- Bundled **CLI** (`clipia`).

> Prefer talking to Clipia from an AI agent (Claude Code / Cursor) instead of
> writing code? Clipia ships a hosted **MCP server** — no SDK required. See
> [Using Clipia via MCP](#using-clipia-via-mcp-claude-code--cursor) below.

## Installation

```bash
npm install clipia-ai
# or: pnpm add clipia-ai / yarn add clipia-ai
```

Requires Node.js 18+ (for the global `fetch`). For older runtimes, pass a
custom `fetch` implementation via `createClient({ apiKey, fetch })`.

## Authentication

Create an API key in the API keys section of the Clipia Developer Console
(`clipia.ai/developer/keys`). The key is
shown once. It is sent as `Authorization: Bearer <apiKey>` and is a
**server-side secret** — never ship it in a browser or mobile app.

```ts
import { createClient } from "clipia-ai";

const clipia = createClient({
  apiKey: process.env.CLIPIA_KEY!,
  // baseUrl: 'https://api.clipia.ai', // optional override
  // maxRetries: 2,                     // transient submit retries (same Idempotency-Key)
});
```

Keys come in two flavours: `clipia_live_…` (production, charges credits) and
`clipia_test_…` (sandbox — instant mock results, no credits charged). Use a
test key to validate your integration before going live.

## Quickstart

### High-level: `subscribe` (submit + poll until done)

```ts
const result = await clipia.subscribe("nano-banana-2", {
  input: { prompt: "a sunset over mountains, cinematic" },
  onQueueUpdate: (s) => console.log(s.status, s.progress ?? ""),
  pollIntervalMs: 1000, // default 1000
  timeoutMs: 600_000, // default 600000
});

console.log(result.output?.images?.[0]?.url);
```

`subscribe` enqueues the request, polls `status` until a terminal state
(`COMPLETED` / `FAILED`), then resolves the full result. A `subscribe_timeout`
`ClipiaApiError` is thrown if `timeoutMs` elapses first.

### Low-level: manual queue control

```ts
// Submit. One Idempotency-Key (UUID v4) is generated per call and reused by
// every internal retry, so a transient failure never enqueues or charges twice.
const job = await clipia.queue.submit("nano-banana-2", {
  input: { prompt: "a red panda coding at night" },
  webhookUrl: "https://your-server.com/clipia/webhook", // optional
  // idempotencyKey: 'order-42', // optional: make YOUR re-runs resolve to the same request
  // maxCredits: 50, // optional: refuse (402 cost_exceeds_limit) if the run costs more
});

const status = await clipia.queue.status(job.request_id);
// { status: 'IN_PROGRESS', progress: 45, ... }

const result = await clipia.queue.result(job.request_id);
// When still running, the API returns 202; result() returns the shape with
// `pending: true` instead of throwing.
if (result.pending) {
  console.log("still running:", result.status);
}
```

> A generation cannot be canceled: credits are reserved the moment it starts
> and the underlying compute cannot be interrupted. Submit deliberately — and
> use a `clipia_test_…` sandbox key while iterating.

### Your generations

`queue.list` pages through the account's generations, newest first
(`GET /v1/requests`, needs the `read` scope that keys have by default). Each
entry has the `queue.result` fields plus `media_kind`, a prompt excerpt and
`preview_url`:

```ts
let cursor: string | undefined;
do {
  const page = await clipia.queue.list({ type: "video", status: "COMPLETED", limit: 20, cursor });
  for (const item of page.data) console.log(item.request_id, item.preview_url);
  cursor = page.next_cursor ?? undefined;
} while (cursor);
```

### Models, cost estimate and account

```ts
const { data } = await clipia.models.list(); // text + image/video/audio
const model = await clipia.models.get("seedance-2-fast-t2v");

// Deterministic credit cost for a given input, before you submit.
const { credits } = await clipia.models.estimate("seedance-2-fast-t2v", {
  prompt: "aerial shot over a neon city",
  duration: 8,
  resolution: "1080p",
});
console.log(`this will cost ${credits} credits`);

const account = await clipia.account.get();
console.log(account.balance.credits); // available to this key
console.log(account.balance.api_credits); // API balance (live key): no subscription needed
```

### Ignored parameters (`warnings`)

`queue.submit()` and `models.estimate()` still accept an `input` key the model
will not apply (a typo, a parameter of another model), but the response then
carries `warnings` — one entry per ignored key, naming it and listing the
parameters the model declares. The field is absent when everything was accepted.

```ts
for (const warning of job.warnings ?? []) {
  console.warn(warning.code, warning.parameter, warning.message);
  // unknown_parameter aspect_ration Parameter "aspect_ration" is not recognized and was ignored. …
}
```

`queue.status()`, `queue.result()` and `subscribe()` use the same field for a
parameter dropped while the request was running. The only reason so far is
`audio_dropped`: sound was requested, but the audio track did not pass the
model's safety check, so the video is generated without sound (the price of the
request is unchanged).

```ts
if (result.warnings?.some((w) => w.code === "audio_dropped")) {
  console.warn("The video has no sound.");
}
```

The unified catalog also returns OpenAI-compatible text models such as
`gpt-6.2-sol`; their entries use `id`, `context_length` and per-token
`pricing`. Use the standard OpenAI SDK with
`baseURL: 'https://api.clipia.ai/v1'` for chat completions.

Generation models carry `type: 'image' | 'video' | 'audio'`. Text-to-speech
models additionally expose `text_limits` (`min_chars` / `max_chars`) and a
per-1000-characters `pricing` block (`billing_unit: 'characters'`).

### Video generation

```ts
const result = await clipia.subscribe("seedance-2-fast-i2v", {
  input: {
    image_url: "https://example.com/start-frame.jpg",
    prompt: "slow dolly-in, golden hour",
    duration: 8,
    resolution: "720p",
    aspect_ratio: "16:9",
  },
});
console.log(result.output?.video?.url);
```

### Speech and music

```ts
// Text-to-speech: the narration travels in `prompt`; `voice` comes from the
// model's input_schema (see clipia.models.get(slug)).
const speech = await clipia.subscribe("gemini-3-1-flash-tts", {
  input: { prompt: "Welcome to Clipia.", voice: "Zephyr" },
});
console.log(speech.output?.audio?.url); // audio file on media.clipia.ai; container is in audio.format

// Music from a description.
const track = await clipia.subscribe("suno-v6", {
  input: { prompt: "calm piano, warm strings, no vocals", instrumental: true },
});
console.log(track.output?.audio?.url);
```

### Avatars

A reusable character of the Avatars section: Clipia makes a portrait and a
character sheet once, then every work keeps the person's look. Photos only of the
user or of an adult who allowed it — pass both consent flags after the user
confirmed them. A test key reads and estimates, but does not create or change
avatars.

```ts
const price = await clipia.avatars.estimate({ name: "Mira", description: "A red-haired woman of about 30" });
const avatar = await clipia.avatars.create({ name: "Mira", description: "A red-haired woman of about 30" });

// Wait on the server (up to 30 s per call) until the portrait and sheet are ready.
let card = await clipia.avatars.get(avatar.avatar_id, { waitSeconds: 30 });
while (card.status === "creating") card = await clipia.avatars.get(avatar.avatar_id, { waitSeconds: 30 });

const work = await clipia.avatars.generate(avatar.avatar_id, {
  kind: "photo",
  location_text: "a cozy cafe by the window",
});
const result = await clipia.queue.result(work.request_id!); // 202 → poll until COMPLETED
```

## Idempotency and retries

Every `queue.submit` / `subscribe` call generates one `Idempotency-Key`
(UUID v4) and sends the same key on every internal retry of that call —
network errors, timeouts, `429` (`Retry-After` is honored), `500`, `502`, `503`,
`504`. The server resolves a repeated key with the same body to the same
`request_id`, so a blip can never enqueue or charge twice. `maxRetries`
(default `2`) and `retryDelayMs` (default `500`) are set on `createClient`;
`maxRetries: 0` disables submit retries. The wait before a retry is a uniform
random value between half and all of `min(retryDelayMs * 2 ** attempt, 30 000)`
(capped exponential backoff with jitter), unless the server sent `Retry-After`.

If an earlier attempt of the call is still being processed, the server answers
`409 request_in_progress`. The SDK waits that out for up to 60 s with the same
key, outside the `maxRetries` budget.

Pass your own `idempotencyKey` (for example your order id) when _your_
application may call `submit` twice for the same job — both calls then return
the same request. Keys are remembered for 24 hours; the same key with a
different body yields `409 idempotency_key_reuse`.

Every error from submitting carries the key in `err.idempotencyKey`. The job may
already be running and charged, so repeat the call with this key: a call without
it generates a new key and creates a second job.

## Timeouts

Every HTTP request is aborted after `timeoutMs` (default `60_000` — 60 s for
connect, headers and body together; `0` disables it). A stalled request
surfaces as a `ClipiaApiError` with `code: "request_timeout"`
(`type: "timeout_error"`, `status: 0`); `queue.submit` and `subscribe` retry it
like any other transient failure, other calls surface it. Pass your own `signal`
to cancel a call earlier: it is combined with the timeout and always rejects with
`AbortError`.

The separate `timeoutMs` of `subscribe` (default `600_000`) bounds the wait for a
result: no pause outlasts it, though a request in flight can overrun it by the
client's own `timeoutMs`. Errors `subscribe` raises after a successful submit
carry `err.requestId`: the job keeps running, read it later with `queue.status`
and `queue.result`.

```ts
const clipia = createClient({ apiKey: process.env.CLIPIA_KEY!, timeoutMs: 30_000 });
```

## Webhooks

Pass `webhookUrl` on `submit`/`subscribe` and Clipia POSTs the result to your
server when the generation finishes. Verify every delivery with the bundled
helper before trusting it.

```ts
import { verifyWebhookSignature } from "clipia-ai";
// or: import { verifyWebhookSignature } from 'clipia-ai/webhook';

// Express example — make sure you have the RAW request body.
app.post(
  "/clipia/webhook",
  express.raw({ type: "application/json" }),
  (req, res) => {
    const ok = verifyWebhookSignature({
      secret: process.env.CLIPIA_WEBHOOK_SECRET!,
      headers: req.headers, // case-insensitive; Headers or plain object
      body: req.body, // RAW bytes, NOT parsed JSON
      toleranceSeconds: 300, // optional replay window (default 300s)
    });

    if (!ok) return res.status(401).end();

    const event = JSON.parse(req.body.toString("utf8"));
    // event.status is 'OK' (success) or 'ERROR' (failed).
    // Handle event.request_id idempotently; deliveries may repeat.
    res.status(200).end();
  },
);
```

`verifyWebhookSignature` checks both the HMAC-SHA256 signature (timing-safe)
and the freshness of `X-Clipia-Timestamp`. It returns `true` only when both
pass and never throws on malformed input.

## Error handling

Every non-2xx response throws a typed `ClipiaApiError`:

```ts
import { ClipiaApiError } from "clipia-ai";

try {
  await clipia.queue.submit("nano-banana-2", { input: { prompt: "..." } });
} catch (err) {
  if (err instanceof ClipiaApiError) {
    console.error(err.status); // 402
    console.error(err.code); // 'insufficient_credits'
    console.error(err.type); // 'billing_error'
    console.error(err.message);
  }
}
```

| HTTP | `code`                                          | Meaning                                                    |
| ---- | ----------------------------------------------- | ---------------------------------------------------------- |
| 400  | `invalid_request`                               | invalid body/params; the reason (e.g. `webhook_url_invalid`) is in `err.message` |
| 401  | `invalid_api_key`                               | missing/invalid/revoked key                                |
| 402  | `insufficient_credits`                          | not enough credits — top up the API balance (`topup_url` in the error body) |
| 402  | `subscription_required`                         | the subscription ended while the request was being processed; without one a key spends the API balance |
| 402  | `insufficient_quota`                            | the request doesn't fit the key's budget                   |
| 402  | `cost_exceeds_limit`                            | the cost is above `maxCredits`; nothing started or charged (`cost` in the error body) |
| 403  | `insufficient_scope`                            | key lacks the required scope                               |
| 404  | `not_found`                                     | unknown `request_id` / model; `err.message` says which     |
| 409  | `idempotency_key_reuse` / `request_in_progress` | key reused with another body / first attempt still running |
| 422  | `model_input_invalid`                           | params don't match the model                               |
| 429  | `rate_limit_exceeded`                           | requests-per-minute limit hit (`Retry-After`)              |
| 429  | `concurrency_limit_exceeded`                    | too many generations in flight (`Retry-After`)             |
| 5xx  | `internal_error` / `service_unavailable`        | retried automatically on submit; else back off             |

`err.type` groups the codes: `invalid_request_error`, `authentication_error`,
`permission_error`, `billing_error`, `rate_limit_error`, `api_error`. On `429`
the SDK exposes the parsed header as `err.retryAfterMs`.

Network/connection failures throw `ClipiaApiError` with `status: 0` and
`code: 'network_error'`; a request over the client's `timeoutMs` throws it with
`status: 0` and `code: 'request_timeout'`.

## CLI

The package ships a `clipia` binary. Auth resolves from `--key` or the
`CLIPIA_KEY` environment variable. All commands print JSON to stdout.

```bash
export CLIPIA_KEY=clipia_live_xxxxxxxx

# Submit (returns request_id immediately)
clipia generate nano-banana-2 --input '{"prompt":"a sunset over mountains"}'

# Submit and wait for the final result
clipia generate nano-banana-2 --input '{"prompt":"a sunset"}' --wait

# Submit with a webhook
clipia generate nano-banana-2 --input '{"prompt":"x"}' --webhook https://you/cb

# Re-runnable submit: the same key always maps to the same request
clipia generate nano-banana-2 --input '{"prompt":"x"}' --idempotency-key order-42

clipia status   <request_id>
clipia result   <request_id>
clipia estimate nano-banana-2 --input '{"prompt":"x","aspect_ratio":"16:9"}'
clipia models                 # list all models
clipia models nano-banana-2   # one model's schema
clipia account                # balance + 30-day usage
```

Global flags: `--key <key>`, `--base-url <url>`.

> Security: `--key` is convenient but **insecure on shared hosts** — it is
> visible to other users via the process list (`ps`). Prefer the `CLIPIA_KEY`
> environment variable in any multi-user or CI environment.

## API surface

```ts
import {
  createClient,
  ClipiaApiError,
  verifyWebhookSignature,
  VERSION,
} from 'clipia-ai';

const clipia = createClient({ apiKey, baseUrl?, fetch?, maxRetries?, retryDelayMs?, timeoutMs? });

clipia.queue.submit(model, { input, webhookUrl?, idempotencyKey?, maxCredits?, signal? });
clipia.queue.status(requestId, signal?);
clipia.queue.result(requestId, signal?);
clipia.queue.list({ type?, status?, limit?, cursor?, signal? });
clipia.subscribe(model, { input, onQueueUpdate?, pollIntervalMs?, timeoutMs?, ... });
clipia.models.list(signal?);
clipia.models.get(slug, signal?);
clipia.models.estimate(slug, input, signal?);
clipia.account.get(signal?);
clipia.avatars.list(signal?);
clipia.avatars.create(body, { idempotencyKey?, maxCredits?, signal? });
clipia.avatars.estimate(body, signal?);
clipia.avatars.get(avatarId, { waitSeconds?, waitFor?, includeOptions?, assetKind?, limit?, offset?, signal? });
clipia.avatars.update(avatarId, { name } | { voice_id } | { portrait_asset_id }, signal?);
clipia.avatars.delete(avatarId, { confirmName, deletePhotos?, signal? });
clipia.avatars.generate(avatarId, { kind, ... }, { idempotencyKey?, maxCredits?, signal? });
clipia.avatars.estimateGenerate(avatarId, { kind, ... }, signal?);
clipia.avatars.addWardrobeItem({ kind, label?, image_url }, signal?);
clipia.avatars.removeWardrobeItem(wardrobeItemId, signal?);
```

## Using Clipia via MCP (Claude Code / Cursor)

Clipia hosts a remote **Model Context Protocol** server, so an AI coding agent
can generate images, video, speech and music, poll results, list models, search
prompt templates and read your balance directly — **no SDK or code required**.
The server is stateless Streamable HTTP at `https://mcp.clipia.ai/mcp` and
authenticates with the same API key (as a Bearer token).

Tools exposed: `generate_image`, `generate_video`, `generate_audio`,
`generate_music`, `wait_generation`, `get_generation`, `list_models`,
`get_model`, `get_balance`, `search_templates`.

### Claude Code

```bash
claude mcp add --transport http clipia https://mcp.clipia.ai/mcp \
  --header "Authorization: Bearer clipia_live_xxxxxxxx"
```

### Cursor

Add to `~/.cursor/mcp.json` (or the project's `.cursor/mcp.json`):

```json
{
  "mcpServers": {
    "clipia": {
      "url": "https://mcp.clipia.ai/mcp",
      "headers": {
        "Authorization": "Bearer clipia_live_xxxxxxxx"
      }
    }
  }
}
```

Use a `clipia_test_…` key first to exercise the integration with instant mock
results and no credit charges.

## Development

```bash
npm install
npm run build      # tsup → dist (ESM + CJS + .d.ts + CLI)
npm test           # vitest
npm run typecheck  # tsc --noEmit
```

## License

MIT — see [LICENSE](./LICENSE).
