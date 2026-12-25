/**
 * Public type definitions for the Clipia API.
 *
 * Mirrors `docs/projects/public-api/API_REFERENCE.md`. All shapes use the
 * wire format (snake_case fields) returned by `https://api.clipia.ai/v1/*`.
 */

/**
 * Lifecycle status of a generation request.
 *
 * `CANCELED` is terminal: a generation can be canceled out-of-band (e.g. from
 * the Clipia web UI) — the public API has no cancel endpoint, but `status` may
 * still report `CANCELED`, so clients must treat it as a terminal outcome.
 */
export type GenerationStatus =
  | "IN_QUEUE"
  | "IN_PROGRESS"
  | "COMPLETED"
  | "FAILED"
  | "CANCELED";

/** Terminal statuses — no further polling required once reached. */
export const TERMINAL_STATUSES = ["COMPLETED", "FAILED", "CANCELED"] as const;
export type TerminalStatus = (typeof TERMINAL_STATUSES)[number];

/** Arbitrary, model-specific generation input (see `GET /v1/models/{slug}`). */
export interface GenerationInput {
  /** Text prompt for text-to-* models. */
  prompt?: string;
  /** Input image URL for image-to-* models. */
  image_url?: string;
  /** Multiple input images for multi-reference models. */
  image_urls?: string[];
  /** Aspect ratio, e.g. `16:9`, `1:1`, `9:16`. */
  aspect_ratio?: string;
  /** Video duration in seconds (video models). */
  duration?: number;
  /** Output resolution, e.g. `720p`, `1080p`, `4k`. */
  resolution?: string;
  /** Any additional model-specific parameters. */
  [key: string]: unknown;
}

/** Options accepted by `queue.submit` / `subscribe`. */
export interface SubmitOptions {
  /** Model-specific generation parameters. */
  input: GenerationInput;
  /** Optional URL to receive a POST webhook when the generation completes. */
  webhookUrl?: string;
  /**
   * Spending limit of this call in credits (a whole number from 1). When the
   * estimated cost — the same price `models.estimate` returns — is above it,
   * the API answers `402 cost_exceeds_limit` and starts and charges nothing.
   * The key budget and balance checks still apply.
   */
  maxCredits?: number;
  /**
   * Idempotency key (UUID v4). Generated once per call when omitted; every
   * internal retry of that call reuses it, so a transient failure never
   * enqueues or charges twice. Pass your own key to make *your* retries
   * (a second `submit` for the same order) resolve to the same request.
   */
  idempotencyKey?: string;
  /** Per-request AbortSignal. */
  signal?: AbortSignal;
}

/**
 * An `input` key the model will not apply. The request is still accepted and
 * handled exactly as before; the warning only reports the key.
 *
 * The same shape reports a parameter dropped while the request was running
 * (`audio_dropped`) — see `warnings` on `StatusResponse` and `ResultResponse`.
 */
export interface InputWarning {
  /**
   * Machine-readable reason: `unknown_parameter` (the key is not known to the
   * API at all, e.g. a typo), `unsupported_parameter` (the key exists, but
   * this model neither declares nor uses it) or `audio_dropped` (sound was
   * requested, but the audio track did not pass the model's safety check: the
   * video is generated without sound, the price of the request is unchanged —
   * reported only on status and result responses). New reasons may be added.
   */
  code:
    | "unknown_parameter"
    | "unsupported_parameter"
    | "audio_dropped"
    | (string & {});
  /** The `input` key that was ignored (`generate_audio` for `audio_dropped`). */
  parameter: string;
  /** English explanation; for ignored keys it lists the parameters the model declares. */
  message: string;
}

/** Response of `POST /v1/models/{model}` (enqueue). */
export interface SubmitResponse {
  request_id: string;
  status: GenerationStatus;
  /**
   * @deprecated Always `0`: the queue position is not computed. Kept for
   * compatibility; poll `status` / `progress` instead.
   */
  queue_position?: number;
  status_url: string;
  response_url: string;
  /** Fixed credit cost reserved for this operation. */
  cost?: number;
  /**
   * `input` keys the model will not apply. Present only when there are any;
   * check it after `submit` to catch typos and parameters of another model.
   */
  warnings?: InputWarning[];
}

/** Response of `GET /v1/requests/{id}/status`. */
export interface StatusResponse {
  request_id: string;
  status: GenerationStatus;
  /**
   * @deprecated Always `0` (or `null`): the queue position is not computed.
   * Kept for compatibility; rely on `status` and `progress` instead.
   */
  queue_position?: number | null;
  /** Progress 0–100 while `IN_PROGRESS`. */
  progress?: number;
  logs?: unknown[];
  /**
   * Parameters dropped while the request was running (currently only
   * `audio_dropped`). Present only when there are any.
   */
  warnings?: InputWarning[];
}

/** A single produced image. */
export interface OutputImage {
  /** Optimized delivery URL (typically WebP) — best for display. */
  url: string;
  /** Full-quality original (PNG/JPG) when available — use for downloads. */
  original_url?: string;
  width?: number;
  height?: number;
}

/** A produced video. */
export interface OutputVideo {
  url: string;
  /** Full-quality original when available. */
  original_url?: string;
  /** Poster frame from the provider — lets you render a preview without downloading the video. */
  thumbnail_url?: string;
  width?: number;
  height?: number;
  duration?: number;
}

/** A produced audio track (text-to-speech and music models). */
export interface OutputAudio {
  /** CDN URL of the audio file (MP3 for speech and music). */
  url: string;
  /** Container format derived from the file (`mp3`, `wav`, …); may be absent. */
  format?: string;
}

/**
 * Output payload of a completed generation.
 *
 * Note: the webhook delivery carries a slimmer shape than `GET /v1/requests/{id}` —
 * `original_url` is not included there. Fetch the result by `request_id` when the
 * full-quality original is needed.
 */
export interface GenerationOutput {
  images?: OutputImage[];
  video?: OutputVideo;
  /** First audio track (the only one for text-to-speech). */
  audio?: OutputAudio;
  /**
   * Every produced audio track. Music models return several variants per
   * request; the first element equals `audio`.
   */
  audios?: OutputAudio[];
  [key: string]: unknown;
}

/** Sanitized error attached to a FAILED result. */
export interface ResultError {
  code: string;
  message: string;
}

/**
 * Response of `GET /v1/requests/{id}`.
 *
 * Terminal statuses (`COMPLETED`/`FAILED`) come with HTTP 200. Non-terminal
 * statuses come with HTTP 202; the SDK still returns this shape but with
 * `pending: true` set so callers can branch without catching.
 */
export interface ResultResponse {
  request_id: string;
  status: GenerationStatus;
  model?: string;
  output?: GenerationOutput;
  error?: ResultError;
  /**
   * Credits: the reserve while the request is running, the amount actually
   * charged once it is finished (0 for `FAILED` / `CANCELED` — the reserve is
   * returned).
   */
  cost?: number;
  created_at?: string;
  completed_at?: string;
  /** `true` when the API responded 202 (still IN_QUEUE / IN_PROGRESS). */
  pending?: boolean;
  /**
   * Parameters dropped while the request was running. Currently only
   * `audio_dropped`: the video was generated without sound although sound was
   * requested. Present only when there are any; never set for `FAILED` /
   * `CANCELED`.
   */
  warnings?: InputWarning[];
}

/** `type` filter of {@link ListRequestsOptions}: `image` includes upscales, `music` is audio of music models. */
export type RequestListType = "image" | "video" | "audio" | "music";

/** Filters and page of `GET /v1/requests` (all optional). */
export interface ListRequestsOptions {
  type?: RequestListType;
  status?: GenerationStatus;
  /** Page size, 1–50 (default 20). */
  limit?: number;
  /** `next_cursor` of the previous page, as is. */
  cursor?: string;
  signal?: AbortSignal;
}

/**
 * One entry of `GET /v1/requests`: the fields of {@link ResultResponse} at the
 * time of the call plus `media_kind`, a prompt excerpt and `preview_url`.
 */
export interface RequestListItem {
  request_id: string;
  status: GenerationStatus;
  /** `image`, `video`, `audio`, `compose` or `presentation`. */
  media_kind: string | null;
  model: string;
  /** Start of the prompt, up to 200 characters, whitespace collapsed. */
  prompt: string;
  /** First image of the result or the video thumbnail; `null` until there is a result and for audio. */
  preview_url: string | null;
  output: GenerationOutput;
  cost: number;
  created_at: string;
  completed_at: string | null;
  /** Only while `IN_QUEUE` / `IN_PROGRESS`. */
  stage?: string;
  /** Only for `FAILED`. */
  error?: ResultError;
  warnings?: InputWarning[];
}

/** Response of `GET /v1/requests`: own generations, newest first. */
export interface RequestList {
  object: "list";
  data: RequestListItem[];
  has_more: boolean;
  /** Pass as `cursor` for the next page; `null` on the last page. */
  next_cursor: string | null;
}

/** Pricing summary in the model catalog. */
export interface ModelPricing {
  /** Reference quote; absent when authoritative pricing is unavailable. */
  credits?: number;
  billing_unit?: "characters";
  unit_size?: number;
  character_count?: "spoken_text" | "trimmed_text";
  rounding?: "ceil";
  minimum_credits?: number;
  available?: false;
  /**
   * `true` when the model works but its price depends on the submitted input
   * (e.g. the length of the source media): `credits` is absent — call
   * `estimate` with the actual input.
   */
  estimate_required?: true;
  credits_base?: number;
  multipliers?: Record<string, Record<string, number>>;
  note?: string;
}

/** A model entry in `GET /v1/models`. */
export interface ModelSummary {
  /** OpenAI-compatible id; present when the unified LLM catalog is enabled. */
  id?: string;
  object?: "model";
  created?: number;
  owned_by?: string;
  slug: string;
  type: "image" | "video" | "audio" | string;
  name: string;
  /** Supported capabilities, e.g. `text-to-image`, `image-to-video`, `text-to-speech`. */
  capabilities?: string[];
  pricing?: ModelPricing;
}

/** OpenAI-compatible text model entry in `GET /v1/models`. */
export interface LlmModelSummary {
  id: string;
  canonical_slug: string;
  object: "model";
  name: string;
  created: number;
  owned_by: string;
  description: string;
  context_length: number;
  architecture: {
    modality: string;
    input_modalities: string[];
    output_modalities: string[];
    tokenizer: string;
  };
  /** USD-per-token decimal strings (OpenAI-compatible catalog format). */
  pricing: { prompt?: string; completion?: string };
  top_provider: {
    context_length: number;
    max_completion_tokens: number;
    is_moderated: boolean;
  };
  supported_parameters: string[];
  per_request_limits: null;
}

/** Response of `GET /v1/models`. */
export interface ModelList {
  object?: "list";
  data: Array<ModelSummary | LlmModelSummary>;
}

/** Response of `POST /v1/models/{model}/estimate`. */
export interface EstimateResponse {
  /** Deterministic credit cost for the given `input` on this model. */
  credits: number;
  /** `input` keys the model will not apply. Present only when there are any. */
  warnings?: InputWarning[];
}

/** A single field in a model input schema. */
export interface ModelInputField {
  type: string;
  required?: boolean;
  enum?: (string | number)[];
  default?: unknown;
}

/** Model input descriptor in the canonical parameter list. */
export interface ModelInputParameter extends ModelInputField {
  name: string;
  label?: string;
  hint?: string;
  options?: Array<{ value: string | number; label: string }>;
  validation?: {
    minLength?: number;
    maxLength?: number;
    [key: string]: unknown;
  };
  min?: number;
  max?: number;
  step?: number;
  minLength?: number;
  maxLength?: number;
}

export interface ModelInputSchema {
  parameters: ModelInputParameter[];
  parameterGroups?: Array<Record<string, unknown>>;
}

/**
 * Character bounds of the narration text for a text-to-speech model.
 *
 * The text travels in `input.prompt`; the catalog also describes it in
 * `input_schema.parameters`. A request outside these bounds is rejected with 400 before the generation is
 * created, which means no credits are reserved.
 */
export interface ModelTextLimits {
  min_chars: number;
  max_chars: number;
}

/** Response of `GET /v1/models/{slug}` (full schema). */
export interface ModelDetail extends ModelSummary {
  input_schema?: ModelInputSchema | null;
  /** Text-to-speech models only. */
  text_limits?: ModelTextLimits;
}

/** `GET /v1/models/{slug}` returns either generation or text-model details. */
export type AnyModelDetail = ModelDetail | LlmModelSummary;

/** Balance of `GET /v1/account`. The optional fields come with a live key only. */
export interface AccountBalance {
  /**
   * Credits available to this key. A live key with an active subscription:
   * account credits and the API balance together; without a subscription: only
   * the API balance.
   */
  credits: number;
  /** Available API balance (topped up in the Developer Console, no subscription needed). */
  api_credits?: number;
  /** Available account credits; without an active subscription the key does not spend them. */
  account_credits?: number;
  /** `account_then_api`: account credits first, then the API balance; `api`: only the API balance. */
  spend_order?: "account_then_api" | "api" | (string & {});
}

/** Response of `GET /v1/account`. */
export interface Account {
  account_id: string;
  balance: AccountBalance;
  usage_30d: { requests: number; credits_spent: number };
}

// ==================== Avatars (#6655) ====================

/** Status of an avatar: `creating` while its portrait and character sheet are made. */
export type AvatarStatus = "ready" | "creating" | "failed";

/** An avatar of the Avatars section (`GET /v1/avatars`). */
export interface Avatar {
  avatar_id: string;
  name: string;
  status: AvatarStatus;
  has_character_sheet: boolean;
  preview_url: string | null;
  source: "photo" | "description";
  avatar_url: string;
  updated_at: string;
}

/** Response of `GET /v1/avatars`. */
export interface AvatarList {
  avatars: Avatar[];
}

/**
 * Body of `POST /v1/avatars` and `POST /v1/avatars/estimate`: 1–4 photos with
 * both consent flags confirmed by the user, or a `description` of a fictional
 * adult character — not both.
 */
export interface AvatarCreateRequest {
  name: string;
  photo_urls?: string[];
  description?: string;
  rights_confirmed?: boolean;
  adult_confirmed?: boolean;
}

/** Response of `POST /v1/avatars`. */
export interface AvatarCreated extends Avatar {
  model: string;
  /** Charged by this call (the portrait); 0 on a replay. */
  cost_credits: number;
  /** The character sheet starts by itself when the portrait is ready, up to this sum. */
  follow_up_cost_credits: number;
  replayed?: boolean;
}

/** Response of `POST /v1/avatars/estimate`. */
export interface AvatarEstimate {
  /** Portrait plus character sheet. */
  credits: number;
  cost_credits: number;
  follow_up_cost_credits: number;
  model: string;
}

/** Query of `GET /v1/avatars/{avatar_id}`. */
export interface AvatarGetOptions {
  /** Wait up to this many seconds (0–30) while the avatar is being created. */
  waitSeconds?: number;
  waitFor?: "avatar" | "operations";
  /** Also return `options`: the Avatars section catalog. */
  includeOptions?: boolean;
  assetKind?:
    | "portrait"
    | "sheet"
    | "motion-frame"
    | "look"
    | "photo"
    | "video"
    | "talking"
    | "animation";
  limit?: number;
  offset?: number;
  signal?: AbortSignal;
}

/** An image or video of the avatar in its card. */
export interface AvatarAsset {
  asset_id: string;
  kind: string;
  media_type: "image" | "video";
  url: string;
  preview_url: string;
  label: string | null;
  model: string;
  created_at: string;
  selected?: true;
  favorite?: true;
  outdated?: true;
}

/** Response of `GET /v1/avatars/{avatar_id}` (the fields of MCP `get_avatar`). */
export interface AvatarCard {
  avatar_id: string;
  name: string;
  status: AvatarStatus;
  source: "photo" | "description";
  description: string | null;
  voice: { voice_id: string; label: string; own?: true } | null;
  avatar_url: string;
  created_at: string;
  updated_at: string;
  portrait: { asset_id: string; url: string; preview_url: string } | null;
  character_sheet: {
    asset_id: string;
    url: string;
    preview_url: string;
  } | null;
  full_body: { asset_id: string; url: string; preview_url: string } | null;
  assets: AvatarAsset[];
  assets_total: number;
  offset: number;
  truncated: boolean;
  next_offset?: number;
  running_operations: number;
  operations: Array<{
    operation_id: string;
    kind: string;
    status: "running" | "failed";
    created_at: string;
    error_code?: string;
  }>;
  /** The Avatars section catalog, with `includeOptions`. */
  options?: Record<string, unknown>;
  [key: string]: unknown;
}

/** Body of `PATCH /v1/avatars/{avatar_id}`: exactly one field per request. */
export type AvatarUpdateRequest =
  | { name: string }
  | { voice_id: string }
  | { portrait_asset_id: string };

/** Response of `PATCH /v1/avatars/{avatar_id}`. */
export interface AvatarChanged {
  action: "rename" | "set_voice" | "select_portrait";
  avatar: Record<string, unknown>;
}

/** Response of `DELETE /v1/avatars/{avatar_id}`. */
export interface AvatarDeleted {
  action: "delete";
  deleted: true;
  avatar_id: string;
  name: string;
  photos_deleted: boolean;
}

/** Body of `POST /v1/avatars/wardrobe`. */
export interface AvatarWardrobeItemRequest {
  kind: "outfit" | "location" | "product" | "pose" | "style";
  label?: string;
  image_url: string;
}

/** A saved item of My items. */
export interface AvatarWardrobeItem {
  wardrobe_item_id: string;
  kind: string;
  label: string | null;
  image_url: string;
  created_at: string;
}

/** Response of `POST /v1/avatars/wardrobe`. */
export interface AvatarWardrobeItemAdded {
  action: "add_wardrobe_item";
  wardrobe_item: AvatarWardrobeItem;
}

/** Response of `DELETE /v1/avatars/wardrobe/{wardrobe_item_id}`. */
export interface AvatarWardrobeItemRemoved {
  action: "remove_wardrobe_item";
  deleted: true;
  wardrobe_item_id: string;
}

/** Kind of an avatar work (`POST /v1/avatars/{avatar_id}/generate`). */
export type AvatarGenerateKind =
  | "photoshoot"
  | "photo"
  | "look"
  | "video"
  | "talking"
  | "motion"
  | "portrait"
  | "character_sheet";

/**
 * Body of `POST /v1/avatars/{avatar_id}/generate` and its `/estimate`: `kind`
 * and its own fields (the same as MCP `avatar_generate`); open like
 * `GenerationInput` — a field of another kind is rejected by the server.
 */
export interface AvatarGenerateRequest {
  kind: AvatarGenerateKind;
  model?: string;
  source_asset_id?: string;
  pack_id?: string;
  prompt?: string;
  script?: string;
  audio_url?: string;
  audio_request_id?: string;
  motion_video_url?: string;
  wardrobe_item_ids?: string[];
  rights_confirmed?: boolean;
  adult_confirmed?: boolean;
  [key: string]: unknown;
}

/** One started (or earlier) work of the avatar. */
export interface AvatarGenerateItem {
  asset_id: string;
  /** Read it with `queue.result` / `GET /v1/requests/{request_id}`. */
  request_id: string | null;
  status: "started" | "starting" | "failed";
  scene_preset_id?: string;
}

/** Response of `POST /v1/avatars/{avatar_id}/generate`. */
export interface AvatarGenerateResponse {
  status: "started" | "partially_started";
  avatar_id: string;
  kind: AvatarGenerateKind;
  model: string;
  request_id: string | null;
  request_ids: string[];
  asset_ids: string[];
  items: AvatarGenerateItem[];
  cost_credits: number;
  gift_credits?: number;
  replayed?: boolean;
  not_started?: Array<{ scene_preset_id?: string; reason: string }>;
  avatar_url: string;
}

/** Options of the paid avatar calls (`avatars.create`, `avatars.generate`). */
export interface AvatarCallOptions {
  /**
   * `Idempotency-Key` of this call (up to 255 characters). Default: a fresh
   * UUID per call. Pass the same key to retry safely: the server returns the
   * same avatar or works without charging again.
   */
  idempotencyKey?: string;
  /**
   * Spending limit of this call in credits (a whole number from 1), sent as
   * `max_credits`. When the section quote — the price `avatars.estimate` /
   * `avatars.estimateGenerate` returns — is above it, the API answers
   * `402 cost_exceeds_limit` and creates, starts and charges nothing.
   */
  maxCredits?: number;
  signal?: AbortSignal;
}

/** Response of `POST /v1/avatars/{avatar_id}/generate/estimate`. */
export interface AvatarGenerateEstimate {
  kind: AvatarGenerateKind;
  model: string;
  /** Credits from the balance; `null` when the cost depends on your file (audio or clip length). */
  credits: number | null;
  gift_credits?: number;
  photos?: number;
}

/**
 * Error `type` categories returned by the API (`error.type`). The list is
 * open-ended on the wire — treat unknown values as `api_error`.
 */
export type ApiErrorType =
  | "invalid_request_error"
  | "authentication_error"
  | "permission_error"
  | "billing_error"
  | "rate_limit_error"
  | "api_error"
  | (string & {});

/**
 * Machine-readable error codes (`error.code`). `concurrency_limit_exceeded`
 * and `rate_limit_exceeded` arrive as HTTP 429 with a `Retry-After` header;
 * `insufficient_credits` is a 402 fixed by topping up the API balance (the
 * address is in `topup_url`); `subscription_required` is a 402 for a
 * subscription that ended while the request was being processed.
 *
 * The generation REST API does not send `model_not_found` or
 * `webhook_url_invalid` as `code`: an unknown model is `404 not_found` and an
 * unsafe webhook URL is `400 invalid_request`, with those strings in
 * `message`. Both members stay in the union for backward compatibility.
 */
export type ApiErrorCode =
  | "invalid_request"
  | "invalid_api_key"
  | "insufficient_credits"
  | "subscription_required"
  | "cost_exceeds_limit"
  | "insufficient_scope"
  | "not_found"
  | "model_not_found"
  | "idempotency_key_reuse"
  | "request_in_progress"
  | "model_input_invalid"
  | "webhook_url_invalid"
  | "rate_limit_exceeded"
  | "concurrency_limit_exceeded"
  | "internal_error"
  | "service_unavailable"
  | (string & {});

/** Wire format of an API error envelope. */
export interface ApiErrorEnvelope {
  error: {
    type: ApiErrorType;
    code: ApiErrorCode;
    message: string;
    /** `cost_exceeds_limit` only: the estimated cost of the call, in credits. */
    cost?: number;
    /** `cost_exceeds_limit` only: the `max_credits` the call was sent with. */
    max_credits?: number;
    /** `insufficient_credits` only: where to top up the API balance. */
    topup_url?: string;
  };
}

/** Options for the high-level `subscribe` helper. */
export interface SubscribeOptions extends SubmitOptions {
  /** Called on each poll with the latest status. */
  onQueueUpdate?: (status: StatusResponse) => void;
  /** Poll interval in milliseconds. Default 1000. */
  pollIntervalMs?: number;
  /**
   * Maximum time to wait for a terminal status, in ms: no pause outlasts it,
   * though a request in flight can overrun it by the client's own `timeoutMs`.
   * Default 600000.
   */
  timeoutMs?: number;
}
