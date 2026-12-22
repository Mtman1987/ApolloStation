// Wan 2.2 video for Discord !vid / !mimic (MT 2026-12-21), strict-free
// via Hugging Face ZeroGPU community Spaces — the heavy GPU work runs on
// HF's servers, never the tiny node (min-max doctrine). Replaces the old
// local Ken Burns pan/zoom: this is real image-to-video / character
// animation.
//
//   !vid    zerogpu-aoti/wan2-2-fp8da-aoti-faster  /generate_video
//           (input image + motion prompt + duration)
//   !mimic  alexnasa/Wan2.2-Animate-ZEROGPU       /animate_scene
//           (reference image + driving video)
//
// Quota honesty: ZeroGPU free accounts get ~5 GPU-minutes/day (reset
// ~24h after first use), shared by private + public. One clip reserves
// roughly 1-2 GPU-minutes, so expect only a few clips a day total. Jobs
// run ONE at a time through a priority queue: private (DM) jobs jump
// ahead of queued public jobs; a running job is never preempted. Quota
// exhaustion is reported honestly, never retried in a hammer loop and
// never overflowed to a paid provider.
//
// Adult gating: COMMUNITY Spaces must never see adult prompts/images.
// When MT's own private Spaces are configured (WAN_PRIVATE_I2V_SPACE /
// WAN_PRIVATE_ANIMATE_SPACE = "<hf-user>/<space>"), adult jobs route
// ONLY there; without them adultMode fails before any network call.
// Standard jobs prefer the private Spaces too once configured.
// Public is standard-only by construction.
//
// Auth: HF_TOKEN (free HF account token) from the runtime env, synced
// from the GitHub Actions secret of the same name. Without it the lane
// reports "not sealed yet" instead of calling anonymously (anonymous
// ZeroGPU quota is effectively zero and unattributable).
//
// Space API defensiveness: connections are pinned to the two Space
// hosts below (no env/redirect wandering, token only ever sent there).
// The Gradio schema is read from /gradio_api/info when available and
// inputs are mapped by parameter name (aliases + schema defaults), so
// a Space reshuffling its form doesn't silently scramble arguments;
// without a schema we fall back to the known positional order. Both
// Gradio queue protocols are spoken: modern /gradio_api/call/<fn> +
// SSE, and legacy /gradio_api/queue/join + /queue/data SSE.
import { randomUUID } from "node:crypto";

export const WAN_I2V_SPACE = "zerogpu-aoti/wan2-2-fp8da-aoti-faster";
export const WAN_ANIMATE_SPACE = "alexnasa/Wan2.2-Animate-ZEROGPU";
const WAN_I2V_BASE = "https://zerogpu-aoti-wan2-2-fp8da-aoti-faster.hf.space";
const WAN_ANIMATE_BASE = "https://alexnasa-wan2-2-animate-zerogpu.hf.space";
/** Discord upload cap (20 MiB limit, multipart margin) — same as GIFs. */
export const WAN_MAX_VIDEO_BYTES = Math.floor(19.5 * 1024 * 1024);

export type WanPriority = "private" | "public";

export class WanVideoError extends Error {
  constructor(
    public readonly code: "not-configured" | "adult-blocked" | "quota" | "space-error" | "timeout" | "too-large",
    message: string,
  ) { super(message); this.name = "WanVideoError"; }
}

export interface WanMediaInput { bytes: Buffer; contentType: string; filename: string }
export interface WanGeneratedVideo {
  bytes: Buffer; contentType: string; provider: string; space: string;
}
export interface WanQueueStatus {
  /** Jobs ahead of this one in our local priority queue (0 = next). */
  localAhead?: number;
  /** Space-reported queue position / ETA when it sends one. */
  spacePosition?: number;
  spaceEtaSec?: number;
}
export interface WanOptions {
  adultMode?: boolean;
  priority?: WanPriority;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  /** Test seam: alternate Space base (still validated https). */
  spaceBaseUrl?: string;
  queue?: WanPriorityQueue;
  timeoutMs?: number;
  onStatus?: (status: WanQueueStatus) => void;
}

/**
 * One job at a time (shared 5 GPU-min/day quota — parallel jobs would
 * just burn it racing). Private jobs insert ahead of queued public
 * jobs, behind other private jobs; FIFO within each lane.
 */
export class WanPriorityQueue {
  private running = false;
  private readonly waiting: Array<{
    priority: WanPriority;
    run: () => void;
  }> = [];

  get depth(): number { return this.waiting.length + (this.running ? 1 : 0); }

  async run<T>(priority: WanPriority, job: () => Promise<T>,
    onQueued?: (ahead: number) => void): Promise<T> {
    if (this.running || this.waiting.length > 0) {
      await new Promise<void>((resolve) => {
        const entry = { priority, run: resolve };
        if (priority === "private") {
          const firstPublic = this.waiting.findIndex((item) => item.priority === "public");
          if (firstPublic === -1) this.waiting.push(entry);
          else this.waiting.splice(firstPublic, 0, entry);
        } else {
          this.waiting.push(entry);
        }
        onQueued?.(this.waiting.indexOf(entry) + (this.running ? 1 : 0));
      });
    }
    this.running = true;
    try { return await job(); }
    finally {
      this.running = false;
      this.waiting.shift()?.run();
    }
  }
}

/** Shared across private + public assistants in the gateway process. */
export const sharedWanQueue = new WanPriorityQueue();

/** `!mimic [note]` with image+video attachments = Wan Animate. */
export function parseMimicCommand(text: string): { prompt: string } | undefined {
  const match = /^!mimic(?:\s+([\s\S]*))?$/i.exec(text.trim());
  if (!match) return undefined;
  return { prompt: (match[1] ?? "").trim().slice(0, 500) };
}

function hfToken(env: NodeJS.ProcessEnv): string {
  return (env.HF_TOKEN ?? "").trim();
}

/** Honest quota line for ack embeds (shared by private + public). */
export function wanQuotaNote(priority: WanPriority): string {
  return "Free ZeroGPU quota is ~5 GPU-minutes/day shared across private + public, "
    + "so only a few clips a day total — "
    + (priority === "private"
      ? "yours jumps ahead of any queued public job."
      : "private DM jobs jump ahead of public ones in line.");
}

export type WanLane = "i2v" | "animate";

/** MT's own private Spaces (created 2026-12-22, ZeroGPU). These ids are
 *  not secrets; baking them in as defaults means the adult gate can
 *  never again claim "no own Space" just because a deploy/env-sync
 *  round-trip dropped WAN_PRIVATE_*_SPACE from the running process
 *  (MT hit exactly that after the Spaces existed). Env still overrides. */
export const DEFAULT_PRIVATE_WAN_SPACES: Record<WanLane, string> = {
  i2v: "mtman1212/spacemountain-wan-i2v",
  animate: "mtman1212/spacemountain-wan-animate",
};

/** MT's own private Space id for a lane (env override, else default). */
export function privateWanSpace(lane: WanLane, env: NodeJS.ProcessEnv): string {
  const raw = (lane === "i2v" ? env.WAN_PRIVATE_I2V_SPACE : env.WAN_PRIVATE_ANIMATE_SPACE) ?? "";
  const id = raw.trim();
  if (/^[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(id)) return id;
  return DEFAULT_PRIVATE_WAN_SPACES[lane];
}

/** hf.space subdomain for a Space id: owner-name, lowercased, [._] -> -. */
export function wanSpaceBase(spaceId: string): string {
  const host = spaceId.toLowerCase().replace(/\//g, "-").replace(/[._]/g, "-");
  return `https://${host}.hf.space`;
}

function guardAdultAndToken(options: WanOptions, lane: WanLane): string {
  const env = options.env ?? process.env;
  if (options.adultMode && !privateWanSpace(lane, env)) {
    throw new WanVideoError("adult-blocked",
      "Adult Mode video needs your own private Hugging Face Space (community Spaces must never see adult prompts), and it isn't wired yet — turn Adult Mode off for video, or use !img (adult images stay on AI Horde)");
  }
  const token = hfToken(env);
  if (!token) {
    throw new WanVideoError("not-configured",
      "the Wan video lane isn't sealed yet (HF_TOKEN missing on this node) — no clip was generated and no quota was spent");
  }
  return token;
}

const QUOTA_RE = /quota|gpu.{0,24}(limit|exhaust|exceed|unavailable)|exceeded|too many requests|rate.?limit|daily.{0,16}(limit|quota)/i;

/**
 * Surface the Space's REAL error detail. Gradio/HF failures arrive as
 * JSON bodies ({"detail": "..."} / {"error": "..."}), SSE error events
 * (string, object, or null when the Space hides errors), or plain
 * text. Dumping raw JSON — or the old generic "Space reported an
 * error" — told MT nothing about quota vs crash vs bad input.
 */
export function wanSpaceErrorDetail(raw: string): string {
  let detail = raw.trim();
  if (detail.startsWith("{") || detail.startsWith("[")) {
    try {
      const parsed = JSON.parse(detail) as unknown;
      const record = Array.isArray(parsed) ? parsed[0] : parsed;
      if (record && typeof record === "object") {
        const fields = record as Record<string, unknown>;
        const picked = fields.detail ?? fields.message ?? fields.error ?? fields.title;
        if (typeof picked === "string" && picked) detail = picked;
        else if (picked && typeof picked === "object") detail = JSON.stringify(picked);
      } else if (typeof record === "string") detail = record;
    } catch { /* plain text stands */ }
  }
  return detail.replace(/[\u0000-\u001f\u007f`<>]/g, " ")
    .replace(/\bhf_[A-Za-z0-9]{8,}\b/g, "[redacted]")
    .replace(/\s+/g, " ").trim().slice(0, 300);
}

export function wanSpaceError(space: string, detail: string, status?: number): WanVideoError {
  const clean = wanSpaceErrorDetail(detail);
  if (status === 402 || status === 429 || QUOTA_RE.test(clean)) {
    return new WanVideoError("quota",
      `the free ZeroGPU quota looks exhausted for today (${space}${clean ? `: ${clean}` : ""}) — it resets ~24h after first use`);
  }
  return new WanVideoError("space-error",
    `the Wan Space (${space}) didn't produce a clip${status ? ` (HTTP ${status})` : ""}${clean ? `: ${clean}` : " and gave no error detail (its logs hold the traceback)"}`);
}

function spaceError(space: string, detail: string, status?: number): WanVideoError {
  return wanSpaceError(space, detail, status);
}

interface GradioParam {
  name?: string;
  label?: string;
  parameter_name?: string;
  parameter_has_default?: boolean;
  parameter_default?: unknown;
  component?: string;
  type?: { type?: string } | string;
}
interface GradioEndpoint { parameters?: GradioParam[]; returns?: unknown[] }

function paramName(param: GradioParam): string {
  return String(param.parameter_name ?? param.name ?? param.label ?? "")
    .toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
}
function paramType(param: GradioParam): string {
  const raw = typeof param.type === "string" ? param.type : param.type?.type ?? "";
  return `${raw} ${param.component ?? ""}`.toLowerCase();
}

async function fetchEndpointSchema(
  base: string, apiName: string, headers: Record<string, string>, fetchImpl: typeof fetch,
): Promise<GradioParam[] | undefined> {
  for (const path of ["/gradio_api/info", "/info"]) {
    try {
      const response = await fetchImpl(`${base}${path}`, {
        headers, signal: AbortSignal.timeout(20_000),
      });
      if (!response.ok) continue;
      const body = await response.json() as {
        named_endpoints?: Record<string, GradioEndpoint>;
        unnamed_endpoints?: Record<string, GradioEndpoint>;
      } | null;
      if (!body || typeof body !== "object") continue;
      const endpoint = body.named_endpoints?.[`/${apiName}`]
        ?? body.named_endpoints?.[apiName];
      if (endpoint?.parameters?.length) return endpoint.parameters;
    } catch { /* schema is best-effort; positional fallback stands */ }
  }
  return undefined;
}

/** Upload one file to the Space; returns its server-side path. */
async function uploadToSpace(
  base: string, space: string, media: WanMediaInput,
  headers: Record<string, string>, fetchImpl: typeof fetch,
): Promise<string> {
  let lastStatus = 0;
  let lastDetail = "";
  for (const path of ["/gradio_api/upload", "/upload"]) {
    const form = new FormData();
    form.append("files", new Blob([Uint8Array.from(media.bytes)], { type: media.contentType }), media.filename);
    const response = await fetchImpl(`${base}${path}`, {
      method: "POST", headers, body: form, signal: AbortSignal.timeout(120_000),
    }).catch((error: unknown) => {
      throw spaceError(space, error instanceof Error ? error.message : "upload failed");
    });
    if (response.ok) {
      const body = await response.json().catch(() => undefined) as unknown;
      const first = Array.isArray(body) ? body[0] : body;
      const uploaded = typeof first === "string" ? first
        : first && typeof first === "object"
          ? String((first as Record<string, unknown>).path ?? "")
          : "";
      if (uploaded) return uploaded;
      lastDetail = "upload returned no file path";
      continue;
    }
    lastStatus = response.status;
    lastDetail = await response.text().catch(() => "");
    if (response.status !== 404 && response.status !== 405) break;
  }
  throw spaceError(space, lastDetail || "file upload failed", lastStatus || undefined);
}

function fileData(path: string, media: WanMediaInput): Record<string, unknown> {
  return {
    path,
    orig_name: media.filename,
    mime_type: media.contentType,
    size: media.bytes.length,
    meta: { _type: "gradio.FileData" },
  };
}

type FieldValue = (param: GradioParam) => unknown;

/**
 * Build the positional data array from the live schema: named fields
 * we know how to fill win, everything else takes its schema default
 * (or a type-appropriate empty), so extra Space controls (advanced
 * sliders, mode radios) keep their own defaults instead of breaking.
 */
function buildData(params: GradioParam[], fields: Record<string, FieldValue>): unknown[] {
  return params.map((param) => {
    const name = paramName(param);
    for (const [key, fill] of Object.entries(fields)) {
      if (name === key || name.includes(key)) return fill(param);
    }
    if (param.parameter_has_default || param.parameter_default !== undefined) {
      return param.parameter_default ?? null;
    }
    const type = paramType(param);
    if (/bool|checkbox/.test(type)) return false;
    if (/number|slider|int|float/.test(type)) return 0;
    if (/image|video|file|audio/.test(type)) return null;
    return "";
  });
}

interface SseOutcome { data?: unknown; error?: string; ended?: boolean }

async function readSse(
  response: Response, space: string,
  onStatus?: (status: WanQueueStatus) => void,
): Promise<SseOutcome> {
  const reader = response.body?.getReader();
  if (!reader) throw spaceError(space, "queue stream had no body");
  const decoder = new TextDecoder();
  let buffer = "";
  // Modern Gradio call API frames results as SSE *events*:
  //   event: complete\n data: [ ...outputs... ]
  //   event: error\n    data: "message"
  //   event: heartbeat\n data: null
  // The legacy queue API instead sends bare `data: {"msg": ...}` lines.
  // Ignoring the `event:` line (and skipping array payloads) discarded
  // every real completion/error, so the stream then "ended before the
  // clip finished" even when the Space had finished — MT's Animate
  // failures while the Space stayed RUNNING.
  let currentEvent = "";
  const handleLine = (rawLine: string): SseOutcome | undefined => {
    const line = rawLine.trim();
    if (!line) { currentEvent = ""; return undefined; }
    if (line.startsWith("event:")) {
      currentEvent = line.slice(6).trim().toLowerCase();
      return undefined;
    }
    if (!line.startsWith("data:")) return undefined;
    let parsed: unknown;
    try { parsed = JSON.parse(line.slice(5).trim()); }
    catch { return undefined; }
    if (currentEvent === "complete") {
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)
        && (parsed as Record<string, unknown>).error) {
        return { error: String((parsed as Record<string, unknown>).error) };
      }
      return { data: parsed };
    }
    if (currentEvent === "error") {
      if (typeof parsed === "string" && parsed) return { error: parsed };
      if (parsed && typeof parsed === "object") {
        const record = parsed as Record<string, unknown>;
        const detail = record.message ?? record.error ?? record.detail;
        if (detail) return { error: String(detail) };
      }
      return { error: "Space reported an error with no detail (show_error off on that Space; its logs hold the traceback)" };
    }
    if (currentEvent === "heartbeat" || currentEvent === "generating") {
      return undefined;
    }
    // Legacy queue protocol + keepalives: literal `data: null` and bare
    // scalars carry no result — dereferencing .msg on null was the live
    // crash MT hit ("Cannot read properties of null (reading 'msg')").
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const event = parsed as Record<string, unknown>;
    const kind = String(event.msg ?? event.event ?? "");
    if (kind === "estimation" || kind === "queue_full" || typeof event.rank === "number") {
      onStatus?.({
        ...(typeof event.rank === "number" ? { spacePosition: event.rank } : {}),
        ...(typeof event.rank_eta === "number" ? { spaceEtaSec: event.rank_eta } : {}),
      });
      if (kind === "queue_full") return { error: "the Space queue is full right now" };
    }
    if (kind === "process_completed" || kind === "complete") {
      const output = (event.output && typeof event.output === "object"
        ? event.output : {}) as Record<string, unknown>;
      if (output.error) return { error: String(output.error) };
      return { data: output.data ?? event.data };
    }
    if (kind === "error" || event.success === false) {
      return { error: String(event.message ?? event.error ?? "Space reported an error with no detail (its logs hold the traceback)") };
    }
    return undefined;
  };
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      buffer += decoder.decode(part.value, { stream: true });
      let newline = buffer.indexOf("\n");
      while (newline !== -1) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf("\n");
        const outcome = handleLine(line);
        if (outcome) return outcome;
      }
    }
    // A final data line may arrive without a trailing newline.
    buffer += decoder.decode();
    if (buffer.trim()) {
      const outcome = handleLine(buffer);
      if (outcome) return outcome;
    }
  } finally { await reader.cancel().catch(() => undefined); }
  return { ended: true };
}

/** Join the Space queue (modern call API, legacy queue fallback) and
 *  wait on its SSE stream for the result payload. */
/**
 * Read a queue SSE stream with resume: ZeroGPU/Gradio streams drop
 * mid-job (proxy idle timeouts, Space restarts — MT hit "queue stream
 * ended before the clip finished" on Animate while the Space stayed
 * RUNNING). A clean end or a transient fetch failure reconnects to the
 * SAME event/session until the deadline instead of failing the job;
 * only a Space-reported error, quota, or the deadline ends it.
 */
async function readSseResumable(
  openStream: () => Promise<Response>, space: string,
  deadlineMs: number, fetchImpl: typeof fetch,
  onStatus?: (status: WanQueueStatus) => void,
): Promise<unknown> {
  void fetchImpl;
  let reconnects = 0;
  for (;;) {
    let outcome: SseOutcome | undefined;
    try {
      const stream = await openStream();
      if (!stream.ok) {
        const detail = await stream.text().catch(() => "");
        // 404/410 on reconnect usually means the event already
        // completed and was reaped — but we never saw the result, so
        // surface it honestly after a couple of tries.
        if ((stream.status === 404 || stream.status === 410) && reconnects >= 2) {
          throw spaceError(space, detail || "queue event expired before the result was read", stream.status);
        }
        if (stream.status === 402 || stream.status === 429) throw spaceError(space, detail, stream.status);
        outcome = { ended: true };
      } else {
        outcome = await readSse(stream, space, onStatus);
      }
    } catch (error) {
      if (error instanceof WanVideoError) throw error;
      if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
        if (Date.now() >= deadlineMs) {
          throw new WanVideoError("timeout",
            `the Wan Space (${space}) didn't finish in time — the job may still be queued there, but no result came back; quota may have been spent`);
        }
        outcome = { ended: true };
      } else {
        outcome = { ended: true };
        console.info(`[dm-wan] stream drop space=${space} reconnect=${reconnects + 1}: ${
          error instanceof Error ? error.message.slice(0, 160) : "unknown"}`);
      }
    }
    if (outcome && !outcome.ended) {
      if (outcome.error) throw spaceError(space, outcome.error);
      return outcome.data;
    }
    reconnects += 1;
    if (Date.now() >= deadlineMs || reconnects > 40) {
      throw spaceError(space,
        "the Space queue stream ended before the clip finished and reconnecting didn't recover it — the Space may have restarted; try again");
    }
    console.info(`[dm-wan] stream ended space=${space}, resuming (reconnect ${reconnects})`);
    await new Promise((resolve) => setTimeout(resolve, Math.min(15_000, 2_000 * reconnects)));
  }
}

async function callSpace(
  base: string, space: string, apiName: string, data: unknown[],
  headers: Record<string, string>, fetchImpl: typeof fetch,
  timeoutMs: number, onStatus?: (status: WanQueueStatus) => void,
): Promise<unknown> {
  const deadlineMs = Date.now() + timeoutMs;
  const timedOut = (error: unknown): WanVideoError =>
    error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")
      ? new WanVideoError("timeout",
        `the Wan Space (${space}) didn't finish within ${Math.round(timeoutMs / 60_000)} min — the job may still be queued there, but no result came back; quota may have been spent`)
      : spaceError(space, error instanceof Error ? error.message : "queue call failed");

  // Modern protocol: POST /gradio_api/call/<fn> -> {event_id}, then
  // GET the same path + event_id as an SSE stream.
  const join = await fetchImpl(`${base}/gradio_api/call/${apiName}`, {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify({ data }),
    signal: AbortSignal.timeout(60_000),
  }).catch((error: unknown) => { throw timedOut(error); });
  if (join.ok) {
    const body = await join.json().catch(() => ({})) as { event_id?: string } | null;
    if (!body?.event_id) throw spaceError(space, "queue join returned no event id");
    return readSseResumable(
      () => fetchImpl(
        `${base}/gradio_api/call/${apiName}/${encodeURIComponent(body.event_id!)}`,
        { headers: { ...headers, accept: "text/event-stream" },
          signal: AbortSignal.timeout(Math.max(30_000, deadlineMs - Date.now())) }),
      space, deadlineMs, fetchImpl, onStatus);
  }
  if (join.status !== 404 && join.status !== 405) {
    throw spaceError(space, await join.text().catch(() => ""), join.status);
  }

  // Legacy protocol: queue/join with a session hash, queue/data SSE.
  const sessionHash = randomUUID().replace(/-/g, "").slice(0, 16);
  const legacy = await fetchImpl(`${base}/gradio_api/queue/join`, {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify({ data, api_name: apiName, session_hash: sessionHash }),
    signal: AbortSignal.timeout(60_000),
  }).catch((error: unknown) => { throw timedOut(error); });
  if (!legacy.ok) {
    throw spaceError(space, await legacy.text().catch(() => ""), legacy.status);
  }
  return readSseResumable(
    () => fetchImpl(
      `${base}/gradio_api/queue/data?session_hash=${sessionHash}`,
      { headers: { ...headers, accept: "text/event-stream" },
        signal: AbortSignal.timeout(Math.max(30_000, deadlineMs - Date.now())) }),
    space, deadlineMs, fetchImpl, onStatus);
}

/** First video file reference in a Gradio output payload (recursive:
 *  animate_scene returns final + pose/mask/face videos — first wins). */
export function extractWanVideoRef(data: unknown): { path?: string; url?: string } | undefined {
  const seen = new Set<unknown>();
  const visit = (value: unknown): { path?: string; url?: string } | undefined => {
    if (!value || typeof value !== "object" || seen.has(value)) return undefined;
    seen.add(value);
    if (Array.isArray(value)) {
      for (const item of value) {
        const found = visit(item);
        if (found) return found;
      }
      return undefined;
    }
    const record = value as Record<string, unknown>;
    const path = typeof record.path === "string" ? record.path : undefined;
    const url = typeof record.url === "string" ? record.url : undefined;
    const name = `${path ?? ""} ${url ?? ""} ${String(record.orig_name ?? "")}`;
    if ((path || url) && /\.(mp4|webm|mov)(\?|$|\s)/i.test(name)) {
      return { ...(path ? { path } : {}), ...(url ? { url } : {}) };
    }
    for (const item of Object.values(record)) {
      const found = visit(item);
      if (found) return found;
    }
    // A bare file object with no recognizable extension still counts
    // when it carries a path (some Spaces return extensionless tmp).
    if (path && (record.meta || record.mime_type)) return { path, ...(url ? { url } : {}) };
    return undefined;
  };
  if (typeof data === "string" && /\.(mp4|webm|mov)(\?|$)/i.test(data)) {
    return data.startsWith("https://") ? { url: data } : { path: data };
  }
  return visit(data);
}

async function downloadVideo(
  base: string, space: string, ref: { path?: string; url?: string },
  headers: Record<string, string>, fetchImpl: typeof fetch,
): Promise<{ bytes: Buffer; contentType: string }> {
  const candidates: string[] = [];
  if (ref.url) {
    // Pinned: only follow result URLs on HF Space / HF hosts, and the
    // token only ever travels to the pinned Space host itself.
    try {
      const parsed = new URL(ref.url);
      if (parsed.protocol === "https:"
        && (parsed.hostname.endsWith(".hf.space") || parsed.hostname === "huggingface.co")) {
        candidates.push(ref.url);
      }
    } catch { /* unparsable URL: path candidates below still apply */ }
  }
  if (ref.path) {
    const encoded = ref.path.split("/").map(encodeURIComponent).join("/");
    candidates.push(`${base}/gradio_api/file=${encoded}`, `${base}/file=${encoded}`);
  }
  let lastStatus = 0;
  for (const url of candidates) {
    const sameHost = new URL(url).host === new URL(base).host;
    const response = await fetchImpl(url, {
      headers: sameHost ? headers : {},
      signal: AbortSignal.timeout(180_000),
    }).catch(() => undefined);
    if (!response?.ok) { lastStatus = response?.status ?? 0; continue; }
    const reader = response.body?.getReader();
    if (!reader) continue;
    const chunks: Uint8Array[] = [];
    let size = 0;
    let overflow = false;
    try {
      for (;;) {
        const part = await reader.read();
        if (part.done) break;
        size += part.value.length;
        if (size > WAN_MAX_VIDEO_BYTES) { overflow = true; break; }
        chunks.push(part.value);
      }
    } finally { await reader.cancel().catch(() => undefined); }
    if (overflow) {
      throw new WanVideoError("too-large",
        "the generated clip came back larger than Discord's 20 MiB upload limit, so it couldn't be posted");
    }
    const bytes = Buffer.concat(chunks);
    const isMp4 = bytes.length > 12 && bytes.subarray(4, 8).toString("ascii") === "ftyp";
    const isWebm = bytes.length > 4 && bytes[0] === 0x1a && bytes[1] === 0x45
      && bytes[2] === 0xdf && bytes[3] === 0xa3;
    if (!isMp4 && !isWebm) {
      lastStatus = response.status;
      continue; // e.g. an HTML error page with HTTP 200 — try next route
    }
    return { bytes, contentType: isWebm ? "video/webm" : "video/mp4" };
  }
  throw spaceError(space, "the finished clip couldn't be downloaded from the Space",
    lastStatus || undefined);
}

function resolveBase(pinned: string, override?: string): string {
  if (!override) return pinned;
  const parsed = new URL(override);
  if (parsed.protocol !== "https:" && parsed.hostname !== "localhost") {
    throw new WanVideoError("space-error", "Wan Space base override must be https");
  }
  return override.replace(/\/$/, "");
}

async function runWanJob(
  lane: WanLane, communitySpace: string, communityBase: string, apiName: string,
  buildInputs: (upload: (media: WanMediaInput) => Promise<Record<string, unknown>>,
    schema: GradioParam[] | undefined) => Promise<unknown[]>,
  provider: string, options: WanOptions, defaultTimeoutMs: number,
): Promise<WanGeneratedVideo> {
  const token = guardAdultAndToken(options, lane);
  const priv = privateWanSpace(lane, options.env ?? process.env);
  const space = priv || communitySpace;
  const base = resolveBase(priv ? wanSpaceBase(priv) : communityBase, options.spaceBaseUrl);
  const fetchImpl = options.fetchImpl ?? fetch;
  const headers = { "x-hf-authorization": `Bearer ${token}` };
  const queue = options.queue ?? sharedWanQueue;
  return queue.run(options.priority ?? "private", async () => {
    const schema = await fetchEndpointSchema(base, apiName, headers, fetchImpl);
    const upload = async (media: WanMediaInput) =>
      fileData(await uploadToSpace(base, space, media, headers, fetchImpl), media);
    const data = await callSpace(base, space, apiName,
      await buildInputs(upload, schema), headers, fetchImpl,
      options.timeoutMs ?? defaultTimeoutMs, options.onStatus);
    const ref = extractWanVideoRef(data);
    if (!ref) throw spaceError(space, "the Space finished without returning a video file");
    const video = await downloadVideo(base, space, ref, headers, fetchImpl);
    console.info(`[dm-wan] done space=${space} bytes=${video.bytes.length} priority=${options.priority ?? "private"}`);
    return { ...video, provider, space };
  }, (ahead) => options.onStatus?.({ localAhead: ahead }));
}

/**
 * !vid: image-to-video on Wan 2.2 I2V. `image` is the still (generated
 * from the prompt upstream, or user-attached); `prompt` describes the
 * motion. ~4s at 6 steps keeps the ZeroGPU reservation lean.
 */
export async function generateWanVideo(
  image: WanMediaInput, prompt: string,
  options: WanOptions & { durationSec?: number } = {},
): Promise<WanGeneratedVideo> {
  const duration = Math.min(5, Math.max(1, options.durationSec ?? 4));
  const seed = Math.floor(Math.random() * 2_000_000_000);
  return runWanJob("i2v", WAN_I2V_SPACE, WAN_I2V_BASE, "generate_video",
    async (upload, schema) => {
      const imageData = await upload(image);
      if (!schema) {
        // Known positional order for this Space's /generate_video.
        return [imageData, prompt.slice(0, 1000), 6,
          "blurry, distorted, low quality, watermark", duration, 1, 1, seed, false];
      }
      return buildData(schema, {
        input_image: () => imageData,
        image: () => imageData,
        negative_prompt: () => "blurry, distorted, low quality, watermark",
        prompt: () => prompt.slice(0, 1000),
        duration_seconds: () => duration,
        duration: () => duration,
        steps: () => 6,
        guidance_scale_2: () => 1,
        guidance_scale: () => 1,
        randomize_seed: () => false,
        seed: () => seed,
      });
    },
    "wan2.2-i2v · hf-zerogpu", options, 12 * 60_000);
}

/**
 * !mimic: Wan 2.2 Animate — the reference image performs the driving
 * video's motion. Duration is capped lean (quota); the Space's own
 * mode/advanced defaults are preserved via its schema.
 */
export async function generateWanMimic(
  image: WanMediaInput, drivingVideo: WanMediaInput,
  options: WanOptions & { durationSec?: number } = {},
): Promise<WanGeneratedVideo> {
  const duration = Math.min(10, Math.max(1, options.durationSec ?? 5));
  return runWanJob("animate", WAN_ANIMATE_SPACE, WAN_ANIMATE_BASE, "animate_scene",
    async (upload, schema) => {
      const [videoData, imageData] = [await upload(drivingVideo), await upload(image)];
      if (!schema) {
        // Best-known positional order: driving video, duration cap,
        // reference frame. Schema path above is the norm; this only
        // runs if the Space stops serving /info.
        return [videoData, duration, imageData];
      }
      return buildData(schema, {
        input_video: () => videoData,
        driving_video: () => videoData,
        template_video: () => videoData,
        video: () => videoData,
        edited_frame: () => imageData,
        reference_image: () => imageData,
        character_image: () => imageData,
        input_image: () => imageData,
        image: () => imageData,
        max_duration: () => duration,
        duration: () => duration,
      });
    },
    "wan2.2-animate · hf-zerogpu", options, 20 * 60_000);
}

/** First image file reference in a Gradio output payload. */
export function extractSpaceImageRef(data: unknown): { path?: string; url?: string } | undefined {
  const seen = new Set<unknown>();
  const visit = (value: unknown): { path?: string; url?: string } | undefined => {
    if (!value || typeof value !== "object" || seen.has(value)) return undefined;
    seen.add(value);
    if (Array.isArray(value)) {
      for (const item of value) { const f = visit(item); if (f) return f; }
      return undefined;
    }
    const record = value as Record<string, unknown>;
    const path = typeof record.path === "string" ? record.path : undefined;
    const url = typeof record.url === "string" ? record.url : undefined;
    const name = `${path ?? ""} ${url ?? ""} ${String(record.orig_name ?? "")}`;
    if ((path || url) && /\.(png|jpe?g|webp)(\?|$|\s)/i.test(name)) {
      return { ...(path ? { path } : {}), ...(url ? { url } : {}) };
    }
    for (const item of Object.values(record)) { const f = visit(item); if (f) return f; }
    return undefined;
  };
  if (typeof data === "string" && /\.(png|jpe?g|webp)(\?|$)/i.test(data)) {
    return data.startsWith("https://") ? { url: data } : { path: data };
  }
  return visit(data);
}

/**
 * Adult stills on MT's OWN private Space (RealVisXL photoreal lane in
 * the Wan I2V Space app, /generate_image): the prompt only ever touches
 * MT's Space, never a community Space and never an SFW provider.
 * Shares the ~5 GPU-min/day ZeroGPU quota with !vid/!mimic (one image
 * reserves roughly half a GPU-minute), so callers fall back to the
 * AI Horde adult lane on quota/build errors. Set ADULT_IMG_HF_SPACE=0
 * to disable and stay Horde-only.
 */
export async function generatePrivateSpaceImage(
  prompt: string, negativePrompt: string,
  options: WanOptions & { width?: number; height?: number } = {},
): Promise<{ bytes: Buffer; contentType: string; provider: string; space: string }> {
  const env = options.env ?? process.env;
  if ((env.ADULT_IMG_HF_SPACE ?? "").trim() === "0") {
    throw new WanVideoError("not-configured", "private Space image lane disabled (ADULT_IMG_HF_SPACE=0)");
  }
  const token = guardAdultAndToken({ ...options, adultMode: true }, "i2v");
  const space = privateWanSpace("i2v", env);
  const base = resolveBase(wanSpaceBase(space), options.spaceBaseUrl);
  const fetchImpl = options.fetchImpl ?? fetch;
  const headers = { "x-hf-authorization": `Bearer ${token}` };
  const queue = options.queue ?? sharedWanQueue;
  const seed = Math.floor(Math.random() * 2_000_000_000);
  return queue.run(options.priority ?? "private", async () => {
    const schema = await fetchEndpointSchema(base, "generate_image", headers, fetchImpl);
    const fields: Record<string, FieldValue> = {
      negative_prompt: () => negativePrompt.slice(0, 1000),
      prompt: () => prompt.slice(0, 1000),
      width: () => options.width ?? 832,
      height: () => options.height ?? 1216,
      seed: () => seed,
    };
    const data = schema ? buildData(schema, fields)
      : [prompt.slice(0, 1000), negativePrompt.slice(0, 1000),
        options.width ?? 832, options.height ?? 1216, seed];
    const out = await callSpace(base, space, "generate_image", data, headers,
      fetchImpl, options.timeoutMs ?? 6 * 60_000, options.onStatus);
    const ref = extractSpaceImageRef(out);
    if (!ref) throw spaceError(space, "the private Space finished without returning an image file");
    const candidates: string[] = [];
    if (ref.url) {
      try {
        const parsed = new URL(ref.url);
        if (parsed.protocol === "https:"
          && (parsed.hostname.endsWith(".hf.space") || parsed.hostname === "huggingface.co")) {
          candidates.push(ref.url);
        }
      } catch { /* path candidates below */ }
    }
    if (ref.path) {
      const encoded = ref.path.split("/").map(encodeURIComponent).join("/");
      candidates.push(`${base}/gradio_api/file=${encoded}`, `${base}/file=${encoded}`);
    }
    let lastStatus = 0;
    for (const url of candidates) {
      const sameHost = new URL(url).host === new URL(base).host;
      const response = await fetchImpl(url, {
        headers: sameHost ? headers : {}, signal: AbortSignal.timeout(120_000),
      }).catch(() => undefined);
      if (!response?.ok) { lastStatus = response?.status ?? 0; continue; }
      const bytes = Buffer.from(await response.arrayBuffer());
      const isPng = bytes.length > 8 && bytes[0] === 0x89 && bytes[1] === 0x50;
      const isJpeg = bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8;
      const isWebp = bytes.length > 12 && bytes.subarray(8, 12).toString("ascii") === "WEBP";
      if (!isPng && !isJpeg && !isWebp) { lastStatus = response.status; continue; }
      if (bytes.length > 8 * 1024 * 1024) {
        throw new WanVideoError("too-large", "private Space image exceeded the 8 MiB image cap");
      }
      console.info(`[dm-img] private-space image done space=${space} bytes=${bytes.length}`);
      return { bytes, contentType: isPng ? "image/png" : isWebp ? "image/webp" : "image/jpeg",
        provider: "hf-private/realvisxl-v5", space };
    }
    throw spaceError(space, "the finished image couldn't be downloaded from the private Space",
      lastStatus || undefined);
  }, (ahead) => options.onStatus?.({ localAhead: ahead }));
}
