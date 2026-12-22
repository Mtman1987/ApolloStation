// Agnes Video 2.5 Flash lane (MT approved 2026-12-22).
//
// True text-to-video for phone/console followers while the Angel
// User Trial price is $0/second (list $0.025/s, limited time, promo
// end unpublished — official docs wiki.agnes-ai.com/en/docs/
// agnes-video-25-flash). Strict-$0 guardrails, because a promo can
// end without our code changing:
//   - ONLY the Flash model, ONLY 720P, seconds capped at 5, n=1.
//   - Standard lane only. Adult prompts NEVER reach Agnes (caller
//     gates adultMode; this module also refuses adultMode=true).
//   - Any billing signal (402, or a charge/cost/price field > 0 in
//     a response) benches the lane for 7 days and the caller falls
//     back to the server GIF. We never silently bill, and MT never
//     adds a payment method for this lane.
//   - Bench by cause: bad key/retired model 6h, quota/429 honors
//     Retry-After else 15min, 400 5min, transient 60s, billing 7d.
//   - No key sealed = lane reports unconfigured and caller uses
//     the server GIF floor. Nothing waits on Agnes.
//
// API (official docs): POST https://apihub.agnes-ai.com/v1/videos
// {model, prompt, mode:"text", seconds:"4".."12", size:"720P",
// aspect_ratio, n:1} -> {video_id, status}; poll
// GET https://apihub.agnes-ai.com/agnesapi?video_id=..&
// model_name=agnes-video-2.5-flash every ~2s until completed
// (top-level `url`) or failed. Key is server-side only, from
// AGNES_API_KEY env (Actions secret sealed by MT, env-synced to
// Node 2); never logged, never in an embed.

export const AGNES_VIDEO_MODEL = "agnes-video-2.5-flash";
export const AGNES_PROVIDER_LABEL = "agnes-video-2.5-flash · free-trial";
export const AGNES_MAX_SECONDS = 5;
const AGNES_CREATE_URL = "https://apihub.agnes-ai.com/v1/videos";
const AGNES_POLL_URL = "https://apihub.agnes-ai.com/agnesapi";
const MAX_CLIP_BYTES = Math.floor(19.5 * 1024 * 1024);

export type AgnesErrorCode =
  | "not-configured" | "benched" | "billing" | "auth" | "quota"
  | "bad-request" | "failed" | "timeout" | "too-large" | "network";

export class AgnesVideoError extends Error {
  readonly code: AgnesErrorCode;
  readonly benchMs: number;
  constructor(code: AgnesErrorCode, message: string, benchMs = 0) {
    super(message);
    this.name = "AgnesVideoError";
    this.code = code;
    this.benchMs = benchMs;
  }
}

// In-process bench (Node 2 is one process for this lane; a redeploy
// clearing it is fine — the next failure re-benches by cause, and a
// billing bench re-arms on the first billing signal after deploy).
let benchedUntilMs = 0;
let benchReason = "";

export function agnesBenchState(nowMs = Date.now()): { benched: boolean; untilMs: number; reason: string } {
  return { benched: nowMs < benchedUntilMs, untilMs: benchedUntilMs, reason: benchReason };
}

/** Test hook / manual unbench after MT re-seals a key. */
export function resetAgnesBench(): void {
  benchedUntilMs = 0;
  benchReason = "";
}

function bench(error: AgnesVideoError): AgnesVideoError {
  if (error.benchMs > 0) {
    benchedUntilMs = Math.max(benchedUntilMs, Date.now() + error.benchMs);
    benchReason = error.code;
  }
  return error;
}

/** Any positive charge/cost/price field anywhere shallow = billing. */
export function agnesBillingSignal(payload: unknown): boolean {
  if (!payload || typeof payload !== "object") return false;
  for (const [key, value] of Object.entries(payload as Record<string, unknown>)) {
    if (/^(charge|charged|cost|price|amount|fee|credits?_used|billing)/i.test(key)) {
      const n = typeof value === "number" ? value : Number(value);
      if (Number.isFinite(n) && n > 0) return true;
    }
    if (value && typeof value === "object" && agnesBillingSignal(value)) return true;
  }
  return false;
}

export function agnesConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean((env.AGNES_API_KEY ?? "").trim());
}

function retryAfterMs(response: Response): number | undefined {
  const raw = response.headers.get("retry-after");
  if (!raw) return undefined;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds > 0) return Math.min(seconds * 1000, 24 * 3600_000);
  const at = Date.parse(raw);
  return Number.isFinite(at) ? Math.max(0, Math.min(at - Date.now(), 24 * 3600_000)) : undefined;
}

async function errorDetail(response: Response): Promise<string> {
  // Agnes error bodies carry {"detail": "..."} — keep a short sanitized
  // snippet in the log message; a bare 503 told us nothing (2026-12-22).
  try {
    const text = (await response.text()).slice(0, 300);
    const parsed = JSON.parse(text) as Record<string, unknown>;
    const msg = [parsed.code, parsed.detail ?? parsed.message ?? parsed.error].filter((v) => typeof v === "string" && v).join(": ") || undefined;
    return typeof msg === "string" && msg ? ` Agnes said: ${msg.slice(0, 200)}` : "";
  } catch { return ""; }
}

function httpError(status: number, response: Response, detail = ""): AgnesVideoError {
  if (status === 402) {
    return bench(new AgnesVideoError("billing",
      "Agnes answered 402 (payment required) — the $0 trial looks over, so the lane is benched and !vid falls back to the server GIF. Nothing was billed by us.",
      7 * 24 * 3600_000));
  }
  if (status === 401 || status === 403 || status === 404) {
    return bench(new AgnesVideoError("auth",
      `Agnes rejected the key/model (HTTP ${status}) — benched 6h, server GIF covers !vid meanwhile.`,
      6 * 3600_000));
  }
  if (status === 429) {
    return bench(new AgnesVideoError("quota",
      "Agnes free tier is rate-limited right now — benched until it resets, server GIF covers !vid meanwhile.",
      retryAfterMs(response) ?? 15 * 60_000));
  }
  if (status === 400) {
    return bench(new AgnesVideoError("bad-request",
      "Agnes rejected that request shape (HTTP 400) — benched 5min, server GIF covers !vid meanwhile.",
      5 * 60_000));
  }
  if (/video_queue_full|queue is full/i.test(detail)) {
    // Proven live 2026-12-22: key/model fine (GET /v1/models 200,
    // Flash listed), create 503 video_queue_full — rejected before
    // task creation, so the console counts 0 calls/0 tokens.
    return bench(new AgnesVideoError("quota",
      `Agnes free video queue is full right now — benched 15min, server GIF covers !vid meanwhile.${detail}`,
      15 * 60_000));
  }
  return bench(new AgnesVideoError("network",
    `Agnes answered HTTP ${status} — benched 60s, server GIF covers !vid meanwhile.${detail}`,
    60_000));
}

export interface AgnesClip {
  bytes: Buffer;
  contentType: string;
  provider: string;
}

export interface AgnesOptions {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  adultMode?: boolean;
  seconds?: number;
  /** Poll cadence / total budget (tests shrink these). */
  pollMs?: number;
  timeoutMs?: number;
  sleepImpl?: (ms: number) => Promise<void>;
}

/**
 * Generate one true-video clip from a text prompt, or throw
 * AgnesVideoError with a bench already armed. Caller ALWAYS falls
 * back to the server GIF on any throw — Agnes is an upgrade lane,
 * never a gate.
 */
export async function generateAgnesVideo(prompt: string, options: AgnesOptions = {}): Promise<AgnesClip> {
  if (options.adultMode) {
    throw new AgnesVideoError("bad-request",
      "adult prompts never go to Agnes; adult motion stays on-node/private lanes");
  }
  const env = options.env ?? process.env;
  const apiKey = (env.AGNES_API_KEY ?? "").trim();
  if (!apiKey) {
    throw new AgnesVideoError("not-configured",
      "AGNES_API_KEY is not sealed on this node yet, so !vid uses the server GIF");
  }
  const state = agnesBenchState();
  if (state.benched) {
    throw new AgnesVideoError("benched",
      `Agnes lane is benched (${state.reason}) until ${new Date(state.untilMs).toISOString()}; server GIF covers !vid`);
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  const sleep = options.sleepImpl ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const seconds = Math.max(4, Math.min(AGNES_MAX_SECONDS, Math.floor(options.seconds ?? AGNES_MAX_SECONDS)));
  const headers = { authorization: `Bearer ${apiKey}`, "content-type": "application/json" };

  let created: Record<string, unknown>;
  try {
    const response = await fetchImpl(AGNES_CREATE_URL, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: AGNES_VIDEO_MODEL,
        prompt: prompt.slice(0, 2000),
        mode: "text",
        seconds: String(seconds),
        size: "720P",
        aspect_ratio: "16:9",
        n: 1,
      }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw httpError(response.status, response, await errorDetail(response));
    created = (await response.json()) as Record<string, unknown>;
  } catch (error) {
    if (error instanceof AgnesVideoError) throw error;
    throw bench(new AgnesVideoError("network",
      "Agnes create call failed (network/timeout) — benched 60s, server GIF covers !vid meanwhile.",
      60_000));
  }
  if (agnesBillingSignal(created)) {
    throw bench(new AgnesVideoError("billing",
      "Agnes reported a non-$0 charge on create — lane benched 7 days, !vid falls back to the server GIF. Check the Agnes console bill; we never add a payment method.",
      7 * 24 * 3600_000));
  }
  const videoId = typeof created.video_id === "string" ? created.video_id : "";
  if (!videoId) {
    throw bench(new AgnesVideoError("failed",
      "Agnes create returned no video_id — benched 60s, server GIF covers !vid meanwhile.", 60_000));
  }

  const pollMs = options.pollMs ?? 2_000;
  const deadline = Date.now() + (options.timeoutMs ?? 5 * 60_000);
  let clipUrl = "";
  for (;;) {
    if (Date.now() > deadline) {
      throw bench(new AgnesVideoError("timeout",
        "Agnes clip did not finish inside 5 minutes — benched 5min, server GIF covers this !vid.",
        5 * 60_000));
    }
    await sleep(pollMs);
    let payload: Record<string, unknown>;
    try {
      const response = await fetchImpl(
        `${AGNES_POLL_URL}?video_id=${encodeURIComponent(videoId)}&model_name=${AGNES_VIDEO_MODEL}`,
        { headers: { authorization: `Bearer ${apiKey}` }, signal: AbortSignal.timeout(30_000) });
      if (response.status === 429) { await sleep(5_000); continue; }
      if (!response.ok) throw httpError(response.status, response, await errorDetail(response));
      payload = (await response.json()) as Record<string, unknown>;
    } catch (error) {
      if (error instanceof AgnesVideoError) throw error;
      continue; // transient poll blip: keep polling until deadline
    }
    if (agnesBillingSignal(payload)) {
      throw bench(new AgnesVideoError("billing",
        "Agnes reported a non-$0 charge while polling — lane benched 7 days, !vid falls back to the server GIF. Check the Agnes console bill; we never add a payment method.",
        7 * 24 * 3600_000));
    }
    const status = String(payload.status ?? "");
    if (status === "completed") {
      clipUrl = typeof payload.url === "string" ? payload.url : "";
      break;
    }
    if (status === "failed") {
      throw bench(new AgnesVideoError("failed",
        "Agnes marked that clip failed — benched 60s, server GIF covers this !vid.", 60_000));
    }
  }
  if (!clipUrl.startsWith("https://")) {
    throw bench(new AgnesVideoError("failed",
      "Agnes completed without a usable clip URL — benched 60s, server GIF covers this !vid.", 60_000));
  }

  // Download bounded: Discord cap is the ceiling, never buffer more.
  const response = await fetchImpl(clipUrl, { signal: AbortSignal.timeout(120_000) })
    .catch(() => undefined);
  if (!response?.ok || !response.body) {
    throw bench(new AgnesVideoError("network",
      `downloading the Agnes clip failed (HTTP ${response?.status ?? "network"}) — server GIF covers this !vid.`,
      60_000));
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > MAX_CLIP_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new AgnesVideoError("too-large",
        "the Agnes clip came back over Discord's upload limit, so the server GIF covers this !vid");
    }
    chunks.push(value);
  }
  const bytes = Buffer.concat(chunks);
  if (bytes.length < 1000) {
    throw bench(new AgnesVideoError("failed",
      "the Agnes clip downloaded empty — server GIF covers this !vid.", 60_000));
  }
  return { bytes, contentType: "video/mp4", provider: AGNES_PROVIDER_LABEL };
}
