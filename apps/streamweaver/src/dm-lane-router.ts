// Discord DM lane routing + round-robin provider rotation (MT spec
// 2026-12-21). Design skeleton: provider choices are NOT baked in here —
// lanes, pools, and adapters are config/injection points the research
// pass fills in. Nothing in this module calls a provider by itself.
//
// Rules MT set, encoded here:
// - Reply in kind by default, extrapolate by context: voice note ->
//   STT -> AI reply -> TTS voice note (transcript only when asked);
//   image -> image back (describe/summarize/edit/copy only when the
//   context says so); video -> GIF slot / analysis / video back.
// - ROUND ROBIN, not priority-hammering: each lane rotates through its
//   pool a configurable batch at a time so free tiers drain evenly.
// - Free-tier exhaustion = hard stop for that provider: bench ~7 days,
//   then ONE half-open retest; still exhausted -> bench again; success
//   -> back in rotation. A provider-reported reset time (Retry-After,
//   rate-limit reset headers, quota reset in the body) wins over the
//   7-day default. There is no paid-overflow path: paid-tier entries
//   are dropped from pools, never used as overflow.
// - DM chain inherits the public chain with per-lane overrides
//   ("same as public but this instead").
// - MT's DMs are the template for all future users; the ecosystem is
//   18+ with age verification at account creation (future gate below).
// - Rotation/bench state persists via the dev-store (survives
//   redeploy) and degrades to in-memory — never dies with the node.
import { PRIVATE_DM_STATE_KEY, type DevStoreLike } from "./private-dm-controls.js";

export const DM_LANES = ["chat", "image", "video", "voice", "stt", "transcribe", "describe", "edit"] as const;
export type DmLane = typeof DM_LANES[number];
export type DmReplyKind = "text" | "image" | "video" | "voice" | "gif";

export interface DmAttachmentLike {
  url: string;
  name: string;
  contentType?: string;
  size?: number;
}
export type DmAttachmentKind = "image" | "gif" | "video" | "audio" | "file";

export function classifyDmAttachment(item: { name: string; contentType?: string }): DmAttachmentKind {
  const type = (item.contentType ?? "").toLowerCase();
  const name = item.name.toLowerCase();
  if (type === "image/gif" || name.endsWith(".gif")) return "gif";
  if (type.startsWith("image/") || /\.(png|jpe?g|webp|bmp|avif)$/.test(name)) return "image";
  if (type.startsWith("video/") || /\.(mp4|mov|webm|mkv)$/.test(name)) return "video";
  if (type.startsWith("audio/") || /\.(ogg|opus|mp3|m4a|wav|flac|aac)$/.test(name)) return "audio";
  return "file";
}

// ---------------------------------------------------------------------
// Intent routing: deterministic heuristics + provider-classifier hook.
// Explicit user verbs are authoritative. The classifier hook is only
// consulted for ambiguous media captions the heuristics cannot place,
// and only a confident answer overrides the reply-in-kind default.
// ---------------------------------------------------------------------

export interface DmIntentRoute {
  intent: DmLane;
  replyKind: DmReplyKind;
  /** Lanes the reply pipeline runs, in order (e.g. voice = stt,chat,voice). */
  pipeline: DmLane[];
  /** Sub-mode where one lane covers several behaviors (gif-slot, copy…). */
  mode?: string;
  reason: string;
  /** 0..1; explicit verbs and bare-media reply-in-kind are high. */
  confidence: number;
  /** Message text with the "[Attachment]" placeholder stripped. */
  promptText: string;
  attachmentKinds: DmAttachmentKind[];
}

export interface DmIntentInput {
  text: string;
  attachments?: DmAttachmentLike[];
}

/** Extension point: a cheap classifier model may place ambiguous captions. */
export type DmIntentClassifier = (
  input: DmIntentInput & { heuristic: DmIntentRoute },
) => Promise<{ intent: DmLane; confidence: number } | undefined>;

const TRANSCRIBE_RE = /\b(transcri(be|ption)|dictat(e|ion)|type (that|this|it) out|write (that|this|it) down|what did (i|he|she|they) say)\b/;
const DESCRIBE_RE = /\b(describe|summar(y|ize|ise)|what (is|are) (this|that|these)|what do you see|what'?s (in|on) (this|that)|explain (this|that)|read (the )?(text|words)|ocr|analy[sz]e|what happens|what'?s happening)\b/;
const EDIT_RE = /\b(edit|change|remove|erase|add|replace|recolou?r|make (it|this|that|her|him|them)|turn (it|this|that) into|put .{0,40} (on|in)|crop|extend|upscale|fix (this|that|the))\b/;
const COPY_RE = /\b(copy|recreate|remake|same (as|thing|image|picture)|one like (this|that)|draw (this|that) again|version of (this|that))\b/;
const IMAGE_ASK_RE = /\b(draw|paint|generate|create|make|show) (me )?(an? )?(image|picture|photo|art|drawing|portrait|wallpaper)\b|\bpicture of\b|\bimage of\b/;
const VIDEO_ASK_RE = /\b(make|generate|create|animate|turn .{0,40} into) (me )?(an? )?(video|animation|clip)\b|\banimate (this|that|it)\b/;
const VOICE_ASK_RE = /\b(say|read|speak) (that|this|it)( out loud| aloud)?\b|\bvoice (note|message|reply)\b|\bsend (me )?a voice\b|\bin your voice\b/;
const GIF_SLOT_RE = /\b(special gif|make (this|that|it) (a |the )?gif|save (this|that|it) as (a |the )?gif|gif slot)\b/;

function route(
  intent: DmLane, replyKind: DmReplyKind, pipeline: DmLane[],
  reason: string, confidence: number, promptText: string,
  attachmentKinds: DmAttachmentKind[], mode?: string,
): DmIntentRoute {
  return {
    intent, replyKind, pipeline, reason, confidence, promptText, attachmentKinds,
    ...(mode ? { mode } : {}),
  };
}

export function routeDmIntent(input: DmIntentInput): DmIntentRoute {
  const attachments = input.attachments ?? [];
  const kinds = attachments.map(classifyDmAttachment);
  const promptText = input.text.trim() === "[Attachment]" ? "" : input.text.trim();
  const text = promptText.toLowerCase();
  const has = (kind: DmAttachmentKind) => kinds.includes(kind);

  // Voice note in -> voice note back, unless a transcript was asked for.
  if (has("audio")) {
    if (TRANSCRIBE_RE.test(text)) {
      return route("transcribe", "text", ["stt"], "audio + explicit transcription ask", 0.95, promptText, kinds);
    }
    return route("voice", "voice", ["stt", "chat", "voice"],
      text ? "audio + caption: answer by voice" : "bare voice note: reply in kind", 0.9, promptText, kinds);
  }

  // Video in -> GIF slot by default; analysis or video back per context.
  if (has("video")) {
    if (GIF_SLOT_RE.test(text)) {
      return route("video", "gif", ["video"], "explicit special-GIF ask", 0.95, promptText, kinds, "gif-slot");
    }
    if (DESCRIBE_RE.test(text)) {
      return route("describe", "text", ["describe"], "video + analysis ask", 0.9, promptText, kinds, "video-analysis");
    }
    if (VIDEO_ASK_RE.test(text) || /\b(remake|redo|another (one|video|clip))\b/.test(text)) {
      return route("video", "video", ["video"], "video + generation ask", 0.85, promptText, kinds, "generate");
    }
    return route("video", "gif", ["video"],
      text ? "video + caption: keep as special GIF, answer in text too" : "bare video: special-GIF slot",
      0.8, promptText, kinds, "gif-slot");
  }

  // GIF in -> special-GIF slot (existing #814 behavior).
  if (has("gif") && !has("image")) {
    return route("video", "gif", ["video"], "GIF attachment: special-GIF slot", 0.9, promptText, kinds, "gif-slot");
  }

  // Image in -> image back, unless describe/summarize/edit/copy context.
  if (has("image")) {
    if (DESCRIBE_RE.test(text)) {
      return route("describe", "text", ["describe"], "image + describe/summarize ask", 0.95, promptText, kinds, "image-summary");
    }
    if (EDIT_RE.test(text)) {
      return route("edit", "image", ["edit"], "image + edit ask", 0.9, promptText, kinds);
    }
    if (COPY_RE.test(text)) {
      return route("image", "image", ["image"], "image + copy/recreate ask", 0.9, promptText, kinds, "copy");
    }
    if (VIDEO_ASK_RE.test(text)) {
      return route("video", "video", ["video"], "image + animate/video ask", 0.9, promptText, kinds, "image-to-video");
    }
    if (!text) {
      return route("image", "image", ["image"], "bare image: reply in kind", 0.85, promptText, kinds);
    }
    // Free-form caption the verbs cannot place: reply-in-kind default,
    // low confidence so the classifier hook may re-place it.
    return route("image", "image", ["image"], "image + free-form caption: reply in kind (ambiguous)", 0.5, promptText, kinds);
  }

  // Text only: generation asks route to their lane, everything else chat.
  if (IMAGE_ASK_RE.test(text)) {
    return route("image", "image", ["image"], "text image-generation ask", 0.9, promptText, kinds);
  }
  if (VIDEO_ASK_RE.test(text)) {
    return route("video", "video", ["video"], "text video-generation ask", 0.9, promptText, kinds);
  }
  if (VOICE_ASK_RE.test(text)) {
    return route("voice", "voice", ["voice"], "text voice-reply ask (TTS)", 0.85, promptText, kinds, "tts-only");
  }
  if (TRANSCRIBE_RE.test(text)) {
    return route("chat", "text", ["chat"], "transcription ask with no audio attached", 0.7, promptText, kinds, "nothing-to-transcribe");
  }
  return route("chat", "text", ["chat"], "plain text", 0.9, promptText, kinds);
}

const REPLY_KIND_FOR: Record<DmLane, { replyKind: DmReplyKind; pipeline: DmLane[] }> = {
  chat: { replyKind: "text", pipeline: ["chat"] },
  image: { replyKind: "image", pipeline: ["image"] },
  video: { replyKind: "video", pipeline: ["video"] },
  voice: { replyKind: "voice", pipeline: ["stt", "chat", "voice"] },
  stt: { replyKind: "text", pipeline: ["stt"] },
  transcribe: { replyKind: "text", pipeline: ["stt"] },
  describe: { replyKind: "text", pipeline: ["describe"] },
  edit: { replyKind: "image", pipeline: ["edit"] },
};

/**
 * Heuristics first; the classifier hook only sees ambiguous routes
 * (confidence < 0.7) and must answer confidently (>= 0.6) to override.
 * A failing classifier degrades to the heuristic route, never throws.
 */
export async function routeDmIntentWithClassifier(
  input: DmIntentInput,
  classifier?: DmIntentClassifier,
): Promise<DmIntentRoute> {
  const heuristic = routeDmIntent(input);
  if (!classifier || heuristic.confidence >= 0.7) return heuristic;
  try {
    const verdict = await classifier({ ...input, heuristic });
    if (!verdict || verdict.confidence < 0.6 || !(DM_LANES as readonly string[]).includes(verdict.intent)) {
      return heuristic;
    }
    const shape = REPLY_KIND_FOR[verdict.intent];
    return {
      ...heuristic, intent: verdict.intent, replyKind: shape.replyKind,
      pipeline: shape.pipeline, confidence: verdict.confidence,
      reason: `classifier override of ambiguous heuristic (${heuristic.reason})`,
    };
  } catch {
    return heuristic;
  }
}

// ---------------------------------------------------------------------
// Chain config: DM inherits public, per-lane overrides replace fields.
// "Same as public but this instead" = override only the field that
// differs; providers/blacklist/batch/bench inherit independently.
// No provider order is hardcoded here — pools arrive via config.
// ---------------------------------------------------------------------

export interface DmProviderConfig {
  /** Stable pool id; defaults to `provider` or `provider:model`. */
  id: string;
  provider: string;
  model?: string;
  /** Only free entries ever run. Paid entries are dropped, not overflow. */
  tier?: "free" | "paid";
}

export interface DmLaneConfig {
  providers: DmProviderConfig[];
  /** Consecutive picks per provider before rotating (default 1). */
  rotationBatchSize?: number;
  /** Exhaustion bench when the provider reports no reset (default 7d). */
  benchMs?: number;
  transientCooldownMs?: number;
  fatalCooldownMs?: number;
  /** Quality gate: provider ids MT benched after seeing output. */
  blacklist?: string[];
}

export type DmLaneOverride = Partial<DmLaneConfig>;

export interface DmChainConfig {
  public: Partial<Record<DmLane, DmLaneConfig>>;
  dm?: Partial<Record<DmLane, DmLaneOverride>>;
}

export interface ResolvedDmLaneConfig {
  providers: DmProviderConfig[];
  rotationBatchSize: number;
  benchMs: number;
  transientCooldownMs: number;
  fatalCooldownMs: number;
  blacklist: string[];
}

/**
 * Strict-free rule (MT 2026-12-21: "if it isn't free take it out").
 * Paid, top-up, trial-only, or production-banned providers never enter
 * a DM pool, even if config JSON names them. Adult lane = AI Horde
 * (volunteer, $0) only; Venice is paid per token and stays out.
 */
export const DM_BANNED_PROVIDERS: ReadonlySet<string> = new Set([
  "venice", "cohere", "sambanova", "nvidia", "nvidia-nim",
  "anthropic", "openai", "edenai", "eden", "together", "cerebras",
  "mistral", "novita", "ollama-cloud", "aion", "aion-labs",
]);

export function isDmProviderBanned(provider: string): boolean {
  return DM_BANNED_PROVIDERS.has(provider.trim().toLowerCase());
}

/**
 * MT's strict-free chat rotation, in order (round-robin weighted by
 * config batch; every entry $0, no card, no top-up, no trial clock).
 * Keys live in Actions secrets and sync to Node 2 runtime via
 * hostless-env-sync.yml; Pollinations Classic + OVH anonymous are
 * keyless overflow. Adapters resolve keys by provider name at call
 * time; a missing key degrades that slot, never the lane.
 */
export const STRICT_FREE_DM_CHAT_PROVIDERS: readonly DmProviderConfig[] = [
  { id: "gemini:gemini-3.5-flash-lite", provider: "gemini", model: "gemini-3.5-flash-lite", tier: "free" },
  { id: "gemini:gemini-3.8-flash", provider: "gemini", model: "gemini-3.8-flash", tier: "free" },
  { id: "cloudflare:@cf/google/gemma-4-26b-a4b-it", provider: "cloudflare", model: "@cf/google/gemma-4-26b-a4b-it", tier: "free" },
  { id: "groq:openai/gpt-oss-120b", provider: "groq", model: "openai/gpt-oss-120b", tier: "free" },
  { id: "zai:glm-4.7-flash", provider: "zai", model: "glm-4.7-flash", tier: "free" },
  { id: "openrouter:free", provider: "openrouter", model: "openrouter/free", tier: "free" },
  { id: "pollinations:classic", provider: "pollinations", model: "openai-fast", tier: "free" },
  { id: "ovh:gpt-oss-120b", provider: "ovh", model: "gpt-oss-120b", tier: "free" },
  { id: "ai-horde:text", provider: "ai-horde", tier: "free" },
];

/** Adult-capable DM lane: AI Horde only (free volunteer network). */
export const STRICT_FREE_DM_ADULT_PROVIDERS: readonly DmProviderConfig[] = [
  { id: "ai-horde:text", provider: "ai-horde", tier: "free" },
];

export function strictFreeDmChainConfig(): DmChainConfig {
  return {
    public: {
      chat: { providers: [...STRICT_FREE_DM_CHAT_PROVIDERS] },
      image: { providers: [{ id: "ai-horde:image", provider: "ai-horde", tier: "free" }] },
    },
  };
}

export const DEFAULT_DM_BENCH_MS = 7 * 24 * 60 * 60 * 1000;
export const DEFAULT_ROTATION_BATCH_SIZE = 1;
const MAX_PROVIDERS_PER_LANE = 12;

function positive(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

function normalizeProviders(value: unknown): DmProviderConfig[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const providers: DmProviderConfig[] = [];
  for (const item of value.slice(0, MAX_PROVIDERS_PER_LANE)) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const provider = typeof record.provider === "string" ? record.provider.trim().slice(0, 80) : "";
    if (!provider) continue;
    const model = typeof record.model === "string" && record.model.trim()
      ? record.model.trim().slice(0, 160) : undefined;
    const id = (typeof record.id === "string" && record.id.trim()
      ? record.id.trim().slice(0, 160)
      : model ? `${provider}:${model}` : provider);
    if (seen.has(id)) continue;
    seen.add(id);
    providers.push({
      id, provider,
      ...(model ? { model } : {}),
      ...(record.tier === "paid" || record.tier === "free" ? { tier: record.tier } : {}),
    });
  }
  return providers;
}

export function resolveDmLaneConfig(
  chain: DmChainConfig,
  lane: DmLane,
  surface: "dm" | "public" = "dm",
): ResolvedDmLaneConfig {
  const base = chain.public[lane];
  const override = surface === "dm" ? chain.dm?.[lane] : undefined;
  const providers = normalizeProviders(override?.providers ?? base?.providers)
    // Strict-free: paid entries and banned paid/trial providers are
    // dropped, never used as overflow (MT 2026-12-21).
    .filter((entry) => entry.tier !== "paid" && !isDmProviderBanned(entry.provider));
  const blacklist = [...new Set([
    ...(base?.blacklist ?? []),
    ...(override?.blacklist ?? []),
  ].filter((item) => typeof item === "string" && item.trim()).map((item) => item.trim()))];
  return {
    providers,
    rotationBatchSize: Math.max(1, Math.floor(positive(
      override?.rotationBatchSize ?? base?.rotationBatchSize, DEFAULT_ROTATION_BATCH_SIZE))),
    benchMs: positive(override?.benchMs ?? base?.benchMs, DEFAULT_DM_BENCH_MS),
    transientCooldownMs: positive(override?.transientCooldownMs ?? base?.transientCooldownMs, 60_000),
    fatalCooldownMs: positive(override?.fatalCooldownMs ?? base?.fatalCooldownMs, 60 * 60_000),
    blacklist,
  };
}

/**
 * Parse a chain config from JSON (e.g. the non-secret DM_LANE_CHAIN_JSON
 * env var). Malformed input degrades to empty pools, never throws —
 * an unconfigured lane is honest, a crashed node is not.
 */
export function parseDmChainConfigJson(text: string | undefined): DmChainConfig {
  const empty: DmChainConfig = { public: {} };
  if (!text?.trim()) return empty;
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return empty; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return empty;
  const record = parsed as Record<string, unknown>;
  const lanes = (value: unknown): Partial<Record<DmLane, DmLaneConfig>> => {
    const out: Partial<Record<DmLane, DmLaneConfig>> = {};
    if (!value || typeof value !== "object" || Array.isArray(value)) return out;
    for (const lane of DM_LANES) {
      const entry = (value as Record<string, unknown>)[lane];
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const laneRecord = entry as Record<string, unknown>;
      out[lane] = {
        providers: normalizeProviders(laneRecord.providers),
        ...(typeof laneRecord.rotationBatchSize === "number" ? { rotationBatchSize: laneRecord.rotationBatchSize } : {}),
        ...(typeof laneRecord.benchMs === "number" ? { benchMs: laneRecord.benchMs } : {}),
        ...(Array.isArray(laneRecord.blacklist)
          ? { blacklist: laneRecord.blacklist.filter((item): item is string => typeof item === "string") }
          : {}),
      };
    }
    return out;
  };
  return { public: lanes(record.public), dm: lanes(record.dm) };
}

// ---------------------------------------------------------------------
// Provider failure classification + reset-time parsing.
// Quota/free-tier exhaustion is distinguished from transient outages so
// only exhaustion earns the long bench; a reported reset time (header
// or body) replaces the 7-day default with the exact moment.
// ---------------------------------------------------------------------

export type DmFailureKind = "quota" | "transient" | "fatal";
export interface DmProviderFailure {
  kind: DmFailureKind;
  status?: number;
  /** Epoch ms when the provider says its quota resets, if reported. */
  resetAtMs?: number;
  message: string;
}

const QUOTA_MESSAGE_RE = /(quota|rate.?limit|too many requests|insufficient[ _-]?(quota|credit|balance|funds)|free[ _-]?tier|usage limit|resource[ _-]?exhausted|billing|credits? (exhausted|depleted)|out of credits)/i;
const MONTHS: Record<string, number> = {
  jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
  jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11,
};

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

/** Numeric reset values: epoch ms, epoch s, or a duration in seconds. */
function numericReset(value: number, nowMs: number, unit: "s" | "ms"): number | undefined {
  if (!Number.isFinite(value) || value <= 0) return undefined;
  if (unit === "ms") return value > 1e12 ? value : nowMs + value;
  if (value > 1e12) return value; // epoch ms in a seconds field
  if (value > 1e9) return value * 1000; // epoch s
  return nowMs + value * 1000; // duration s
}

function headerValue(headers: unknown, names: string[]): string | undefined {
  if (!headers) return undefined;
  const getter = (headers as { get?: unknown }).get;
  if (typeof getter === "function") {
    for (const name of names) {
      const value = (getter as (key: string) => unknown).call(headers, name);
      if (typeof value === "string" && value.trim()) return value.trim();
      if (typeof value === "number") return String(value);
    }
    return undefined;
  }
  const record = recordOf(headers);
  if (!record) return undefined;
  const lowered = new Map(Object.entries(record).map(([key, value]) => [key.toLowerCase(), value]));
  for (const name of names) {
    const value = lowered.get(name);
    if (typeof value === "string" && value.trim()) return value.trim();
    if (typeof value === "number") return String(value);
    if (Array.isArray(value) && typeof value[0] === "string") return value[0].trim();
  }
  return undefined;
}

/** Parse a reset moment out of free text ("resets Dec 5 1pm", ISO, "in 2 hours"). */
export function parseResetText(text: string, nowMs: number): number | undefined {
  const iso = /\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2})?(\.\d+)?(Z|[+-]\d{2}:?\d{2})?\b/.exec(text);
  if (iso) {
    const parsed = Date.parse(iso[0].replace(" ", "T"));
    if (Number.isFinite(parsed) && parsed > nowMs) return parsed;
  }
  const named = /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(\d{4}))?(?:\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?)?/i.exec(text);
  if (named && /(reset|retry|again|available|back)/i.test(text)) {
    const month = MONTHS[named[1]!.toLowerCase()]!;
    const day = Number(named[2]);
    const now = new Date(nowMs);
    let year = named[3] ? Number(named[3]) : now.getFullYear();
    let hour = named[4] ? Number(named[4]) : 0;
    const minute = named[5] ? Number(named[5]) : 0;
    const meridiem = named[6]?.toLowerCase();
    if (meridiem === "pm" && hour < 12) hour += 12;
    if (meridiem === "am" && hour === 12) hour = 0;
    let candidate = new Date(year, month, day, hour, minute).getTime();
    if (!named[3] && candidate <= nowMs) {
      year += 1;
      candidate = new Date(year, month, day, hour, minute).getTime();
    }
    if (candidate > nowMs) return candidate;
  }
  const duration = /\bin\s+(\d+(?:\.\d+)?)\s*(seconds?|secs?|minutes?|mins?|hours?|hrs?|days?)\b/i.exec(text);
  if (duration && /(retry|again|reset|available|back|wait)/i.test(text)) {
    const amount = Number(duration[1]);
    const unit = duration[2]!.toLowerCase();
    const factor = unit.startsWith("day") ? 86_400_000
      : unit.startsWith("hour") || unit.startsWith("hr") ? 3_600_000
      : unit.startsWith("min") ? 60_000 : 1000;
    if (amount > 0) return nowMs + amount * factor;
  }
  return undefined;
}

function bodyResetAt(body: unknown, nowMs: number, depth = 0): number | undefined {
  const record = recordOf(body);
  if (!record || depth > 3) return undefined;
  for (const [key, value] of Object.entries(record)) {
    const lowered = key.toLowerCase();
    if (/(retry|reset|available|quota)/.test(lowered)) {
      if (typeof value === "number") {
        const parsed = numericReset(value, nowMs, lowered.includes("ms") ? "ms" : "s");
        if (parsed && parsed > nowMs) return parsed;
      }
      if (typeof value === "string" && value.trim()) {
        const numeric = Number(value);
        if (Number.isFinite(numeric) && numeric > 0) {
          const parsed = numericReset(numeric, nowMs, lowered.includes("ms") ? "ms" : "s");
          if (parsed && parsed > nowMs) return parsed;
        }
        const parsed = Date.parse(value) || parseResetText(value, nowMs);
        if (parsed && parsed > nowMs) return parsed;
      }
    }
  }
  for (const key of ["error", "detail", "details", "data"]) {
    const nested = bodyResetAt(record[key], nowMs, depth + 1);
    if (nested) return nested;
  }
  return undefined;
}

/**
 * Extract a provider-reported reset moment from an error in any common
 * shape: {status, headers, body}, {response:{status,headers}}, a fetch
 * Response-like, or a plain Error whose message carries the reset.
 */
export function parseProviderResetAt(error: unknown, nowMs: number = Date.now()): number | undefined {
  const record = recordOf(error);
  const response = recordOf(record?.response);
  const headers = record?.headers ?? response?.headers;
  const retryAfterMs = headerValue(headers, ["retry-after-ms", "x-retry-after-ms"]);
  if (retryAfterMs) {
    const parsed = numericReset(Number(retryAfterMs), nowMs, "ms");
    if (parsed && parsed > nowMs) return parsed;
  }
  const retryAfter = headerValue(headers, ["retry-after", "x-retry-after"]);
  if (retryAfter) {
    const numeric = Number(retryAfter);
    const parsed = Number.isFinite(numeric) && numeric > 0
      ? numericReset(numeric, nowMs, "s")
      : Date.parse(retryAfter);
    if (parsed && parsed > nowMs) return parsed;
  }
  const resetHeader = headerValue(headers, [
    "x-ratelimit-reset", "ratelimit-reset", "x-rate-limit-reset", "rate-limit-reset",
    "x-ratelimit-reset-requests", "x-ratelimit-reset-tokens",
  ]);
  if (resetHeader) {
    const numeric = Number(resetHeader);
    const parsed = Number.isFinite(numeric) && numeric > 0
      ? numericReset(numeric, nowMs, "s")
      : Date.parse(resetHeader);
    if (parsed && parsed > nowMs) return parsed;
  }
  const fromBody = bodyResetAt(record?.body ?? response?.body ?? record, nowMs);
  if (fromBody) return fromBody;
  const message = error instanceof Error ? error.message
    : typeof record?.message === "string" ? record.message : "";
  return message ? parseResetText(message, nowMs) : undefined;
}

export function classifyProviderFailure(error: unknown, nowMs: number = Date.now()): DmProviderFailure {
  const record = recordOf(error);
  const response = recordOf(record?.response);
  const statusValue = record?.status ?? record?.statusCode ?? response?.status;
  const status = typeof statusValue === "number" && statusValue >= 100 && statusValue < 600
    ? statusValue : undefined;
  const bodyText = typeof record?.body === "string" ? record.body : "";
  const codeText = [record?.code, recordOf(record?.error)?.code, recordOf(record?.body)?.code]
    .filter((item) => typeof item === "string").join(" ");
  const message = (error instanceof Error ? error.message
    : typeof record?.message === "string" ? record.message : "provider request failed").slice(0, 300);
  const haystack = `${message} ${codeText} ${bodyText.slice(0, 1000)}`;
  const resetAtMs = parseProviderResetAt(error, nowMs);
  let kind: DmFailureKind;
  if (status === 429 || status === 402 || QUOTA_MESSAGE_RE.test(haystack)) {
    kind = "quota";
  } else if (status === undefined || status === 408 || status >= 500) {
    kind = "transient";
  } else {
    kind = "fatal";
  }
  return {
    kind, message,
    ...(status !== undefined ? { status } : {}),
    ...(resetAtMs !== undefined ? { resetAtMs } : {}),
  };
}

/** Adapter-friendly error: throw this from a lane executor on HTTP failure. */
export class DmProviderHttpError extends Error {
  readonly status: number;
  readonly headers?: unknown;
  readonly body?: unknown;
  constructor(provider: string, status: number, options: { headers?: unknown; body?: unknown; message?: string } = {}) {
    super(options.message ?? `${provider} returned HTTP ${status}`);
    this.name = "DmProviderHttpError";
    this.status = status;
    if (options.headers !== undefined) this.headers = options.headers;
    if (options.body !== undefined) this.body = options.body;
  }
}

// ---------------------------------------------------------------------
// Round-robin rotation with bench / half-open retest state.
// One state document for all lanes, persisted through the dev-store;
// in-memory fallback when the store is unavailable (degrade, not die).
// ---------------------------------------------------------------------

export const DM_LANE_STATE_KEY = "discord-dm-lanes:spacemountainlive";

export interface DmProviderRotationState {
  benchedUntil?: number;
  /** Bench expired (or expiring): exactly one probe decides re-entry. */
  needsRetest?: boolean;
  cooldownUntil?: number;
  /** Runtime quality-gate flag (MT benched it after seeing output). */
  blacklisted?: boolean;
  blacklistReason?: string;
  successes: number;
  failures: number;
  lastUsedAt?: number;
  lastErrorKind?: DmFailureKind;
}

export interface DmLaneRotationState {
  cursor: number;
  servedInBatch: number;
  providers: Record<string, DmProviderRotationState>;
}

export interface DmRotationState {
  v: 1;
  lanes: Partial<Record<DmLane, DmLaneRotationState>>;
  updatedAt?: string;
}

export function normalizeDmRotationState(value: unknown): DmRotationState {
  const record = recordOf(value);
  const lanes: DmRotationState["lanes"] = {};
  const rawLanes = recordOf(record?.lanes);
  for (const lane of DM_LANES) {
    const raw = recordOf(rawLanes?.[lane]);
    if (!raw) continue;
    const providers: Record<string, DmProviderRotationState> = {};
    const rawProviders = recordOf(raw.providers);
    if (rawProviders) {
      for (const [id, entry] of Object.entries(rawProviders).slice(0, 64)) {
        const item = recordOf(entry);
        if (!item || !id.trim()) continue;
        const num = (field: unknown) => typeof field === "number" && Number.isFinite(field) && field > 0
          ? field : undefined;
        const benchedUntil = num(item.benchedUntil);
        const cooldownUntil = num(item.cooldownUntil);
        const lastUsedAt = num(item.lastUsedAt);
        providers[id.slice(0, 160)] = {
          successes: Math.max(0, Math.floor(num(item.successes) ?? 0)),
          failures: Math.max(0, Math.floor(num(item.failures) ?? 0)),
          ...(benchedUntil ? { benchedUntil } : {}),
          ...(item.needsRetest === true ? { needsRetest: true } : {}),
          ...(cooldownUntil ? { cooldownUntil } : {}),
          ...(item.blacklisted === true ? { blacklisted: true } : {}),
          ...(typeof item.blacklistReason === "string"
            ? { blacklistReason: item.blacklistReason.slice(0, 200) } : {}),
          ...(lastUsedAt ? { lastUsedAt } : {}),
          ...(item.lastErrorKind === "quota" || item.lastErrorKind === "transient" || item.lastErrorKind === "fatal"
            ? { lastErrorKind: item.lastErrorKind } : {}),
        };
      }
    }
    lanes[lane] = {
      cursor: Math.max(0, Math.floor(typeof raw.cursor === "number" && Number.isFinite(raw.cursor) ? raw.cursor : 0)),
      servedInBatch: Math.max(0, Math.floor(
        typeof raw.servedInBatch === "number" && Number.isFinite(raw.servedInBatch) ? raw.servedInBatch : 0)),
      providers,
    };
  }
  return { v: 1, lanes };
}

export interface DmRotationPersistence {
  load(): Promise<unknown>;
  save(state: DmRotationState): void | Promise<void>;
}

/**
 * Dev-store-backed persistence (debounced save() — the store coalesces
 * writes, so per-request cursor updates do not spam the DM channel).
 * Missing/failing store degrades to memory-only; never throws.
 */
export function devStoreRotationPersistence(
  store: DevStoreLike | undefined,
  key: string = DM_LANE_STATE_KEY,
  onError?: (message: string) => void,
): DmRotationPersistence {
  let memory: unknown;
  return {
    async load() {
      if (memory !== undefined) return memory;
      if (!store?.enabled) return undefined;
      try {
        memory = await store.load(key);
        return memory;
      } catch (error) {
        onError?.(`lane state load failed: ${error instanceof Error ? error.message : "unknown"}`);
        return undefined;
      }
    },
    save(state) {
      memory = state;
      if (!store?.enabled) return;
      try {
        store.save(key, state);
      } catch (error) {
        onError?.(`lane state save failed: ${error instanceof Error ? error.message : "unknown"}`);
      }
    },
  };
}

export class DmLaneUnavailableError extends Error {
  readonly lane: DmLane;
  readonly reason: "no-providers-configured" | "all-benched-or-blacklisted";
  /** Earliest moment a benched provider may be retested, if known. */
  readonly retryAtMs?: number;
  constructor(lane: DmLane, reason: DmLaneUnavailableError["reason"], retryAtMs?: number) {
    super(reason === "no-providers-configured"
      ? `DM ${lane} lane has no providers configured`
      : `DM ${lane} lane providers are all benched or blacklisted`);
    this.name = "DmLaneUnavailableError";
    this.lane = lane;
    this.reason = reason;
    if (retryAtMs !== undefined) this.retryAtMs = retryAtMs;
  }
}

export interface DmLaneRunResult<T> {
  value: T;
  provider: DmProviderConfig;
  /** Provider ids tried, in order, including the one that served. */
  attempts: string[];
  /** True when the serving provider was a half-open retest probe. */
  wasRetest: boolean;
}

export interface DmProviderStatus {
  id: string;
  provider: string;
  model?: string;
  state: "ready" | "benched" | "retest-due" | "cooldown" | "blacklisted";
  untilMs?: number;
  successes: number;
  failures: number;
}

export class DmLaneRotation {
  private state: DmRotationState = { v: 1, lanes: {} };
  private loaded: Promise<void> | undefined;
  private readonly probing = new Set<string>();
  private lastSave: Promise<void> = Promise.resolve();

  constructor(
    private readonly chain: DmChainConfig,
    private readonly options: {
      surface?: "dm" | "public";
      persistence?: DmRotationPersistence;
      now?: () => number;
      onEvent?: (message: string) => void;
    } = {},
  ) {}

  private now(): number { return this.options.now?.() ?? Date.now(); }
  private config(lane: DmLane): ResolvedDmLaneConfig {
    return resolveDmLaneConfig(this.chain, lane, this.options.surface ?? "dm");
  }

  private async init(): Promise<void> {
    if (!this.loaded) {
      this.loaded = (async () => {
        if (!this.options.persistence) return;
        try {
          this.state = normalizeDmRotationState(await this.options.persistence.load());
        } catch {
          this.state = { v: 1, lanes: {} }; // degrade to memory-only
        }
      })();
    }
    await this.loaded;
  }

  private laneState(lane: DmLane): DmLaneRotationState {
    let entry = this.state.lanes[lane];
    if (!entry) {
      entry = { cursor: 0, servedInBatch: 0, providers: {} };
      this.state.lanes[lane] = entry;
    }
    return entry;
  }

  private providerState(lane: DmLane, id: string): DmProviderRotationState {
    const entry = this.laneState(lane);
    let provider = entry.providers[id];
    if (!provider) {
      provider = { successes: 0, failures: 0 };
      entry.providers[id] = provider;
    }
    return provider;
  }

  private persist(): void {
    if (!this.options.persistence) return;
    this.state.updatedAt = new Date(this.now()).toISOString();
    const snapshot = this.state;
    this.lastSave = Promise.resolve()
      .then(() => this.options.persistence!.save(snapshot))
      .catch(() => undefined); // persistence failure never fails a reply
  }

  /** Await the last scheduled save (tests / shutdown drain). */
  async flush(): Promise<void> { await this.lastSave; }

  /** Quality gate: MT benches/unbenches a model after seeing its output. */
  async setBlacklisted(lane: DmLane, providerId: string, blacklisted: boolean, reason?: string): Promise<void> {
    await this.init();
    const provider = this.providerState(lane, providerId);
    if (blacklisted) {
      provider.blacklisted = true;
      if (reason) provider.blacklistReason = reason.slice(0, 200);
    } else {
      delete provider.blacklisted;
      delete provider.blacklistReason;
    }
    this.persist();
    this.options.onEvent?.(
      `[dm-lanes] ${lane}/${providerId} ${blacklisted ? "blacklisted (quality gate)" : "un-blacklisted"}`);
  }

  async snapshot(lane: DmLane): Promise<DmProviderStatus[]> {
    await this.init();
    const config = this.config(lane);
    const now = this.now();
    return config.providers.map((entry) => {
      const state = this.laneState(lane).providers[entry.id];
      const base = {
        id: entry.id, provider: entry.provider,
        ...(entry.model ? { model: entry.model } : {}),
        successes: state?.successes ?? 0, failures: state?.failures ?? 0,
      };
      if (config.blacklist.includes(entry.id) || state?.blacklisted) {
        return { ...base, state: "blacklisted" as const };
      }
      if (state?.benchedUntil && state.benchedUntil > now) {
        return { ...base, state: "benched" as const, untilMs: state.benchedUntil };
      }
      if (state?.needsRetest) return { ...base, state: "retest-due" as const };
      if (state?.cooldownUntil && state.cooldownUntil > now) {
        return { ...base, state: "cooldown" as const, untilMs: state.cooldownUntil };
      }
      return { ...base, state: "ready" as const };
    });
  }

  /**
   * Run one request through the lane pool, round-robin. Each eligible
   * provider is tried at most once per request (no hammering); quota
   * failure benches it and the next in rotation serves this request.
   */
  async run<T>(
    lane: DmLane,
    execute: (provider: DmProviderConfig) => Promise<T>,
  ): Promise<DmLaneRunResult<T>> {
    await this.init();
    const config = this.config(lane);
    if (config.providers.length === 0) {
      throw new DmLaneUnavailableError(lane, "no-providers-configured");
    }
    const entry = this.laneState(lane);
    const count = config.providers.length;
    const start = ((entry.cursor % count) + count) % count;
    const order = Array.from({ length: count }, (_, offset) => config.providers[(start + offset) % count]!);
    const attempts: string[] = [];
    let quotaFailures = 0;
    let earliestRetry: number | undefined;
    let lastError: unknown;

    for (const provider of order) {
      const now = this.now();
      const state = this.providerState(lane, provider.id);
      if (config.blacklist.includes(provider.id) || state.blacklisted) continue;
      if (state.benchedUntil && state.benchedUntil > now) {
        earliestRetry = Math.min(earliestRetry ?? Infinity, state.benchedUntil);
        continue;
      }
      if (state.cooldownUntil && state.cooldownUntil > now) {
        earliestRetry = Math.min(earliestRetry ?? Infinity, state.cooldownUntil);
        continue;
      }
      const isRetest = Boolean(state.needsRetest);
      const probeKey = `${lane}:${provider.id}`;
      if (isRetest && this.probing.has(probeKey)) continue; // single probe only
      if (isRetest) this.probing.add(probeKey);
      attempts.push(provider.id);
      try {
        const value = await execute(provider);
        state.successes += 1;
        state.lastUsedAt = this.now();
        delete state.benchedUntil;
        delete state.needsRetest;
        delete state.cooldownUntil;
        // Advance the rotation cursor past this provider's batch.
        const index = config.providers.findIndex((item) => item.id === provider.id);
        if (index === start) {
          entry.servedInBatch += 1;
          if (entry.servedInBatch >= config.rotationBatchSize) {
            entry.cursor = (start + 1) % count;
            entry.servedInBatch = 0;
          } else {
            entry.cursor = start;
          }
        } else if (config.rotationBatchSize <= 1) {
          entry.cursor = (index + 1) % count;
          entry.servedInBatch = 0;
        } else {
          entry.cursor = index;
          entry.servedInBatch = 1;
        }
        this.persist();
        if (isRetest) {
          this.options.onEvent?.(`[dm-lanes] ${lane}/${provider.id} passed half-open retest; back in rotation`);
        }
        return { value, provider, attempts, wasRetest: isRetest };
      } catch (error) {
        lastError = error;
        const failure = classifyProviderFailure(error, this.now());
        state.failures += 1;
        state.lastUsedAt = this.now();
        state.lastErrorKind = failure.kind;
        if (failure.kind === "quota") {
          quotaFailures += 1;
          // Hard stop: bench until the provider's own reset moment, or
          // the 7-day default. No retry, no paid overflow.
          const cap = this.now() + 366 * 24 * 60 * 60 * 1000;
          state.benchedUntil = Math.min(failure.resetAtMs ?? this.now() + config.benchMs, cap);
          state.needsRetest = true;
          delete state.cooldownUntil;
          earliestRetry = Math.min(earliestRetry ?? Infinity, state.benchedUntil);
          this.options.onEvent?.(
            `[dm-lanes] ${lane}/${provider.id} free tier exhausted; benched until ${new Date(state.benchedUntil).toISOString()}`);
        } else {
          state.cooldownUntil = this.now() + (failure.kind === "fatal"
            ? config.fatalCooldownMs : config.transientCooldownMs);
          earliestRetry = Math.min(earliestRetry ?? Infinity, state.cooldownUntil);
          // A half-open probe that fails transiently stays retest-due;
          // only renewed exhaustion re-benches it for another week.
        }
        this.persist();
      } finally {
        this.probing.delete(probeKey);
      }
    }

    // Nothing attempted (all benched/blacklisted) or everything tried
    // just exhausted its free tier: report unavailability + reset time
    // instead of a raw provider error, so callers can answer honestly.
    if (attempts.length === 0 || quotaFailures === attempts.length) {
      throw new DmLaneUnavailableError(lane, "all-benched-or-blacklisted",
        earliestRetry !== undefined && Number.isFinite(earliestRetry) ? earliestRetry : undefined);
    }
    throw lastError instanceof Error ? lastError : new Error(`DM ${lane} lane providers all failed`);
  }
}

// ---------------------------------------------------------------------
// Lane executors (adapter injection point) + per-user template.
// Adapters stay behind this interface until provider choices land;
// an executor receives the rotation-chosen provider (or undefined when
// the pool is unconfigured and the adapter owns its own choice).
// ---------------------------------------------------------------------

export interface DmLaneRequest {
  route: DmIntentRoute;
  text: string;
  attachments: DmAttachmentLike[];
  userId?: string;
  adultMode?: boolean;
}

export interface DmLaneResult {
  text?: string;
  /** Shown in the embed footer as `Athena · provider/model`. */
  provider?: string;
  model?: string;
  imageUrl?: string;
  audioUrl?: string;
  videoUrl?: string;
}

export type DmLaneExecutor = (
  request: DmLaneRequest,
  provider: DmProviderConfig | undefined,
) => Promise<DmLaneResult>;

export type DmLaneExecutors = Partial<Record<DmLane, DmLaneExecutor>>;

/** Footer label for a lane result: `provider/model`, provider, or model. */
export function dmFooterLabel(result: Pick<DmLaneResult, "provider" | "model">): string | undefined {
  const provider = result.provider?.trim().slice(0, 60);
  const model = result.model?.trim().slice(0, 80);
  if (provider && model) return `${provider}/${model}`;
  return provider || model || undefined;
}

// MT first, template for all future users. The ecosystem is 18+; age
// verification lands at account creation. Until that gate exists only
// the owner reaches the DM assistant (existing identity check), and
// this decision function is where future users get admitted/denied.
export interface DmUserContext {
  userId: string;
  tenantRole?: string;
  ageVerified?: boolean;
  adultMode?: boolean;
}

export function dmAccessDecision(
  user: DmUserContext,
  options: { requireAgeVerification?: boolean } = {},
): { allowed: boolean; reason: string } {
  if (user.tenantRole === "owner") return { allowed: true, reason: "owner-template" };
  if (options.requireAgeVerification && user.ageVerified !== true) {
    return { allowed: false, reason: "age-verification-required" };
  }
  return { allowed: true, reason: "verified-user" };
}

/**
 * Per-user DM state key. The owner keeps the existing #814 key so the
 * sweep cursor/GIF slot carry over; future users get their own keys.
 */
export function dmStateKeyForUser(userId: string, isOwner: boolean): string {
  return isOwner ? PRIVATE_DM_STATE_KEY : `discord-dm-assistant:user:${userId.slice(0, 80)}`;
}
