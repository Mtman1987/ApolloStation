// DM !img + private gallery (legacy StreamWeaver parity, strict-free).
//
// `!img <description>` generates an image in the DM; `!img` alone replies
// with a signed gallery URL listing generated images + archived special
// GIFs, where any GIF can be set as the shown special GIF. Generated and
// archived media live as Discord attachment messages in MT's DM channel
// (same storage trick as the special-GIF slot); the dev-store state only
// carries the small gallery index, so nothing heavy hits the tiny node.
//
// Providers are strict-free only, tried in order, never paid overflow:
// Cloudflare Workers AI (free tier, existing CLOUDFLARE_* env) ->
// Pollinations Classic (keyless free lane) -> AI Horde (volunteer
// network, existing AI_HORDE_API_KEY or anonymous). Adult Mode images go
// ONLY to AI Horde with nsfw allowed — never downgraded to an SFW
// provider, mirroring the adult chat lane. SeaArt/Eden are deliberately
// absent here: they spend credits and are not strict-free.
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  cdnUrlFresh, deleteDiscordMessage, discordRest, fetchAttachmentUrlResult,
  loadPrivateDmDevStore, loadPrivateDmState,
  resolvePrivateDmControlSecret, savePrivateDmState, savePrivateDmStatePatch,
  type DevStoreLike, type DiscordEmbedScope, type PrivateDmState, type PrivateDmStatePatch,
} from "./private-dm-controls.js";
import { generatePrivateSpaceImage } from "./dm-wan-video.js";

export const PRIVATE_DM_GALLERY_PATH = "/api/private-chat/gallery";
/** Public gallery: separate path, separate signed scope, separate
 *  dev-store record — a public link can never open the private gallery. */
export const PUBLIC_DISCORD_GALLERY_PATH = "/api/public-chat/gallery";
const TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const DM_GALLERY_MAX_ITEMS = 60;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

export interface DmGalleryItem {
  id: string;
  kind: "image" | "gif" | "video";
  /** Discord message holding the attachment. */
  messageId: string;
  /** Discord attachment id (the CDN URL path segment — NOT the
   *  message id). Kept so a paste-restored item whose message was
   *  not found in the history scan can re-find its message later. */
  attachmentId?: string;
  /** Channel holding that message (public items span guild channels). */
  channelId?: string;
  /** Last known attachment URL; refreshed from Discord when serving. */
  url?: string;
  prompt?: string;
  provider?: string;
  createdAt: string;
}

/** `!vid <description>` = Wan 2.2 image-to-video (strict-free still +
 *  HF ZeroGPU Space; see dm-wan-video.ts). `!mimic` lives there too. */
export function parseVidCommand(text: string): { prompt: string } | undefined {
  const match = /^!vid(?:\s+([\s\S]*))?$/i.exec(text.trim());
  if (!match) return undefined;
  return { prompt: (match[1] ?? "").trim().slice(0, 2000) };
}

/** `!img` alone = gallery, `!img <description>` = generate. */
export function parseImgCommand(text: string): { prompt: string } | undefined {
  const match = /^!img(?:\s+([\s\S]*))?$/i.exec(text.trim());
  if (!match) return undefined;
  return { prompt: (match[1] ?? "").trim().slice(0, 2000) };
}

export function normalizeDmGallery(value: unknown): DmGalleryItem[] {
  if (!Array.isArray(value)) return [];
  const items: DmGalleryItem[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const record = raw as Record<string, unknown>;
    if (typeof record.id !== "string" || !/^[\w-]{1,80}$/.test(record.id)) continue;
    if (record.kind !== "image" && record.kind !== "gif" && record.kind !== "video") continue;
    if (typeof record.messageId !== "string" || !/^\d{5,30}$/.test(record.messageId)) continue;
    items.push({
      id: record.id,
      kind: record.kind,
      messageId: record.messageId,
      ...(typeof record.attachmentId === "string" && /^\d{5,30}$/.test(record.attachmentId) ? { attachmentId: record.attachmentId } : {}),
      ...(typeof record.channelId === "string" && /^\d{5,30}$/.test(record.channelId) ? { channelId: record.channelId } : {}),
      ...(typeof record.url === "string" && record.url.startsWith("https://") ? { url: record.url.slice(0, 2048) } : {}),
      ...(typeof record.prompt === "string" && record.prompt ? { prompt: record.prompt.slice(0, 500) } : {}),
      ...(typeof record.provider === "string" && record.provider ? { provider: record.provider.slice(0, 60) } : {}),
      createdAt: typeof record.createdAt === "string" ? record.createdAt : new Date(0).toISOString(),
    });
    if (items.length >= DM_GALLERY_MAX_ITEMS) break;
  }
  return items;
}

/** Newest first, deduped by Discord message, capped. Returns a new state. */
export function archiveDmGalleryItem(state: PrivateDmState, item: Omit<DmGalleryItem, "id" | "createdAt"> & Partial<Pick<DmGalleryItem, "id" | "createdAt">>): PrivateDmState {
  const entry: DmGalleryItem = {
    ...item,
    id: item.id ?? randomUUID(),
    createdAt: item.createdAt ?? new Date().toISOString(),
  };
  const gallery = [entry, ...(state.gallery ?? []).filter((existing) =>
    existing.messageId !== entry.messageId
    && !(entry.attachmentId && existing.attachmentId === entry.attachmentId))]
    .slice(0, DM_GALLERY_MAX_ITEMS);
  return {
    ...state, gallery,
    galleryDeleted: (state.galleryDeleted ?? []).filter((id) => id !== entry.messageId),
  };
}

// --- signed gallery link (same secret family as the control strip) ---

interface GalleryPayload { v: 1; c: string; e: number; s: "gallery" | "public-gallery" }

export function signDmGalleryToken(channelId: string, secret: string, nowMs: number = Date.now(), scope: DiscordEmbedScope = "private"): string {
  if (!secret) throw new Error("private DM gallery secret is not configured");
  const payload: GalleryPayload = { v: 1, c: channelId, e: nowMs + TOKEN_TTL_MS, s: scope === "public" ? "public-gallery" : "gallery" };
  const body = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  return `${body}.${createHmac("sha256", secret).update(body).digest("base64url")}`;
}

export function verifyDmGalleryToken(token: string, secret: string, nowMs: number = Date.now()): GalleryPayload | undefined {
  if (!secret || !token || token.length > 1024) return undefined;
  const dot = token.lastIndexOf(".");
  if (dot <= 0) return undefined;
  const body = token.slice(0, dot);
  const given = Buffer.from(token.slice(dot + 1));
  const wanted = Buffer.from(createHmac("sha256", secret).update(body).digest("base64url"));
  if (given.length !== wanted.length || !timingSafeEqual(given, wanted)) return undefined;
  let payload: GalleryPayload;
  try { payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as GalleryPayload; }
  catch { return undefined; }
  if (payload.v !== 1 || (payload.s !== "gallery" && payload.s !== "public-gallery")) return undefined;
  if (!/^\d{5,30}$/.test(payload.c ?? "")) return undefined;
  if (!Number.isFinite(payload.e) || payload.e <= nowMs) return undefined;
  return payload;
}

export function dmGalleryUrl(baseUrl: string, channelId: string, secret: string, scope: DiscordEmbedScope = "private"): string {
  const path = scope === "public" ? PUBLIC_DISCORD_GALLERY_PATH : PRIVATE_DM_GALLERY_PATH;
  return `${baseUrl.replace(/\/$/, "")}${path}?k=${encodeURIComponent(signDmGalleryToken(channelId, secret, Date.now(), scope))}`;
}

// --- strict-free image generation ---

export interface DmGeneratedImage { bytes: Buffer; contentType: string; provider: string }

async function boundedBytes(response: Response): Promise<Buffer> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("provider returned no image body");
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.length;
      if (size > MAX_IMAGE_BYTES) throw new Error("generated image exceeded 8 MiB");
      chunks.push(part.value);
    }
  } finally { await reader.cancel().catch(() => undefined); }
  const bytes = Buffer.concat(chunks);
  if (bytes.length < 100) throw new Error("generated image was empty");
  return bytes;
}

function sniffImageType(bytes: Buffer, declared?: string | null): string {
  const type = (declared ?? "").split(";")[0]!.trim().toLowerCase();
  if (["image/png", "image/jpeg", "image/webp", "image/gif"].includes(type)) return type;
  if (bytes[0] === 0x89 && bytes[1] === 0x50) return "image/png";
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return "image/jpeg";
  if (bytes.subarray(0, 4).toString("ascii") === "GIF8") return "image/gif";
  if (bytes.subarray(0, 4).toString("ascii") === "RIFF") return "image/webp";
  throw new Error("provider did not return a supported image");
}

async function cloudflareImage(prompt: string, env: NodeJS.ProcessEnv, fetchImpl: typeof fetch): Promise<DmGeneratedImage> {
  const accountId = (env.CLOUDFLARE_ACCOUNT_ID ?? env.STREAMWEAVER_CLOUDFLARE_ACCOUNT_ID ?? "").trim();
  const token = (env.CLOUDFLARE_API_TOKEN ?? env.STREAMWEAVER_CLOUDFLARE_API_TOKEN ?? "").trim();
  if (!/^[a-f0-9]{32}$/i.test(accountId) || !token) throw new Error("cloudflare not configured");
  const model = "@cf/black-forest-labs/flux-1-schnell";
  const response = await fetchImpl(`https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${model}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ prompt: prompt.slice(0, 2048), steps: 4 }),
    redirect: "error",
    signal: AbortSignal.timeout(120_000),
  });
  if (!response.ok) throw new Error(`cloudflare HTTP ${response.status}`);
  const declared = response.headers.get("content-type");
  const bytes = await boundedBytes(response);
  if ((declared ?? "").includes("application/json")) {
    const parsed = JSON.parse(bytes.toString("utf8")) as { success?: boolean; result?: { image?: string } };
    if (parsed.success === false || typeof parsed.result?.image !== "string") throw new Error("cloudflare returned no image");
    const decoded = Buffer.from(parsed.result.image, "base64");
    if (decoded.length < 100 || decoded.length > MAX_IMAGE_BYTES) throw new Error("cloudflare image size invalid");
    return { bytes: decoded, contentType: sniffImageType(decoded), provider: "cloudflare/flux-1-schnell" };
  }
  return { bytes, contentType: sniffImageType(bytes, declared), provider: "cloudflare/flux-1-schnell" };
}

async function pollinationsImage(prompt: string, fetchImpl: typeof fetch): Promise<DmGeneratedImage> {
  // Pollinations Classic keyless lane (free, rate-limited by the provider).
  const url = `https://image.pollinations.ai/prompt/${encodeURIComponent(prompt.slice(0, 1500))}?width=1024&height=1024&nologo=true&enhance=false&seed=${Math.floor(Math.random() * 2_000_000_000)}`;
  const response = await fetchImpl(url, {
    headers: { accept: "image/png,image/jpeg,image/webp" },
    redirect: "follow",
    signal: AbortSignal.timeout(180_000),
  });
  if (!response.ok) throw new Error(`pollinations HTTP ${response.status}`);
  const bytes = await boundedBytes(response);
  return { bytes, contentType: sniffImageType(bytes, response.headers.get("content-type")), provider: "pollinations/flux" };
}

/** Sanitized one-line Horde reason (rc/message/warning): no prompt,
 *  no key, no markup, capped — safe for logs and the failure embed. */
export function sanitizeHordeReason(value: unknown): string {
  return String(value ?? "")
    .replace(/[\u0000-\u001f\u007f`<>]/g, " ")
    .replace(/\b[0-9a-f]{32,}\b/gi, "[redacted]")
    .replace(/\s+/g, " ").trim().slice(0, 200);
}

interface HordeWarning { code?: string; message?: string }
function hordeWarnings(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, 5).map((w) => {
    const warning = (w ?? {}) as HordeWarning;
    return sanitizeHordeReason([warning.code, warning.message].filter(Boolean).join(": "));
  }).filter(Boolean);
}
async function hordeErrorReason(response: Response): Promise<string> {
  const detail = await response.text().catch(() => "");
  try {
    const parsed = JSON.parse(detail) as { message?: string; rc?: string; errors?: Record<string, string> };
    const parts = [parsed.rc ? `rc=${sanitizeHordeReason(parsed.rc)}` : "",
      sanitizeHordeReason(parsed.message),
      ...Object.values(parsed.errors ?? {}).slice(0, 3).map(sanitizeHordeReason)].filter(Boolean);
    if (parts.length) return parts.join(" — ").slice(0, 300);
  } catch { /* fall through to raw */ }
  return sanitizeHordeReason(detail);
}

export interface DmHordeQueueInfo {
  jobId: string;
  waitTimeSec?: number;
  queuePosition?: number;
  processing?: number;
  kudos?: number;
  warnings?: string[];
}

export interface DmImageOptions {
  adultMode?: boolean;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  /** Fired once, on the first not-done Horde check (ack embed data). */
  onHordeQueued?: (info: DmHordeQueueInfo) => void;
  /** Fixed Horde poll interval override (tests); default is adaptive. */
  hordePollMs?: number;
  /** Total Horde poll budget override (tests). */
  hordeBudgetMs?: number;
  /** Sustained is_possible=false span before failing (tests). */
  hordeImpossibleMs?: number;
}

async function aiHordeImageAttempt(
  prompt: string, adultMode: boolean, headers: Record<string, string>,
  fetchImpl: typeof fetch,
  rung: { size: number; width?: number; height?: number; steps: number; budgetMs: number;
    models?: string[]; cfgScale?: number; sampler?: string; clipSkip?: number },
  options: DmImageOptions,
): Promise<DmGeneratedImage> {
  const submit = await fetchImpl("https://aihorde.net/api/v2/generate/async", {
    method: "POST",
    headers,
    body: JSON.stringify({
      prompt: prompt.slice(0, 1000),
      params: {
        width: rung.width ?? rung.size, height: rung.height ?? rung.size,
        steps: rung.steps, n: 1,
        cfg_scale: rung.cfgScale ?? 7,
        sampler_name: rung.sampler ?? "k_euler_a",
        ...(rung.clipSkip ? { clip_skip: rung.clipSkip } : {}),
        seed: String(Math.floor(Math.random() * 2_000_000_000)),
      },
      // Adult jobs name curated quality models (see adultImageDial):
      // the old model-less widest-pool job landed on random SD1.5/anime
      // workers and produced the pale "creepy doll" look MT rejected.
      // Standard fallback stays model-less (widest pool). Either way:
      // untrusted + slow + extra-slow workers, validated_backends=false
      // (Horde defaults it true).
      ...(rung.models?.length ? { models: rung.models } : {}),
      nsfw: adultMode,
      censor_nsfw: !adultMode,
      trusted_workers: false,
      validated_backends: false,
      slow_workers: true,
      extra_slow_workers: true,
      allow_downgrade: true,
      replacement_filter: true,
      r2: true,
      shared: false,
    }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!submit.ok) {
    const reason = await hordeErrorReason(submit);
    throw new Error(`ai-horde submit HTTP ${submit.status}${reason ? `: ${reason}` : ""}`);
  }
  const submitted = await submit.json() as { id?: string; kudos?: number; warnings?: unknown };
  if (!submitted.id) throw new Error("ai-horde returned no job id");
  const jobId = submitted.id;
  const submitKudos = typeof submitted.kudos === "number" ? submitted.kudos : undefined;
  const warnings = hordeWarnings(submitted.warnings);
  const startedAt = Date.now();
  const deadline = startedAt + rung.budgetMs;
  // No prompt/key in logs — job id + rung + queue state only.
  console.info(`[dm-img] horde submitted job=${jobId} rung=${rung.size}x${rung.size}/${rung.steps} adult=${adultMode} budgetMin=${Math.round(rung.budgetMs / 60_000)} kudos=${submitKudos ?? "?"}${warnings.length ? ` warnings=${JSON.stringify(warnings)}` : ""}`);
  let acked = false;
  let lastLogAt = 0;
  let impossibleSince = 0;
  let impossibleCount = 0;
  let pollErrors = 0;
  let lastPollErrorLogAt = 0;
  const logPollError = (where: string, reason: string) => {
    pollErrors += 1;
    if (pollErrors === 1 || Date.now() - lastPollErrorLogAt >= 60_000) {
      lastPollErrorLogAt = Date.now();
      console.error(`[dm-img] horde ${where} poll error job=${jobId} count=${pollErrors}: ${sanitizeHordeReason(reason)}`);
    }
  };
  for (;;) {
    // Light /check poll; /status (full generations) only once done.
    // A wait_time estimate NEVER cancels/fails the job (MT 2026-12-21:
    // ~26min queue vs 120-150s fail-fast budgets killed all 3 rungs in
    // 15s). Only faulted / is_possible=false / censored / the total
    // budget expiring end the job.
    let state: {
      done?: boolean; faulted?: boolean; is_possible?: boolean;
      wait_time?: number; processing?: number; queue_position?: number; kudos?: number;
    } | undefined;
    try {
      const check = await fetchImpl(`https://aihorde.net/api/v2/generate/check/${jobId}`, {
        headers, signal: AbortSignal.timeout(30_000),
      });
      if (check.ok) {
        state = await check.json().catch(() => undefined) as typeof state;
        if (!state) logPollError("check", "unparseable check response");
      } else {
        // Poll HTTP errors are logged with rc/message, never silent;
        // a sustained 404 means the job expired/was purged — fail with
        // that reason instead of polling a ghost for 45min.
        const reason = await hordeErrorReason(check);
        logPollError("check", `HTTP ${check.status}${reason ? `: ${reason}` : ""}`);
        if (check.status === 404 && pollErrors >= 5) {
          throw new Error(`ai-horde job not found (check HTTP 404${reason ? `: ${reason}` : ""})`);
        }
      }
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("ai-horde job not found")) throw error;
      logPollError("check", error instanceof Error ? error.message : "network error");
    }
    if (state?.faulted) throw new Error("ai-horde job faulted on the worker side");
    if (state && state.is_possible === false && !state.done && !(state.processing ?? 0)) {
      // One is_possible=false blip (worker churn) must not kill the
      // job: fail only when it is sustained across checks and time.
      if (!impossibleSince) impossibleSince = Date.now();
      impossibleCount += 1;
      const sustainedMs = options.hordeImpossibleMs ?? 60_000;
      console.info(`[dm-img] horde is_possible=false job=${jobId} count=${impossibleCount} sustainedSec=${Math.round((Date.now() - impossibleSince) / 1000)}`);
      if (impossibleCount >= 3 && Date.now() - impossibleSince >= sustainedMs) {
        throw new Error("ai-horde: no worker can fulfill this request (is_possible=false sustained)");
      }
    } else if (state) {
      impossibleSince = 0;
      impossibleCount = 0;
    }
    if (state?.done) {
      const statusRes = await fetchImpl(`https://aihorde.net/api/v2/generate/status/${jobId}`, {
        headers, signal: AbortSignal.timeout(30_000),
      }).catch((error: unknown) => {
        logPollError("status", error instanceof Error ? error.message : "network error");
        return undefined;
      });
      if (statusRes && !statusRes.ok) {
        logPollError("status", `HTTP ${statusRes.status}: ${await hordeErrorReason(statusRes)}`);
      }
      if (statusRes?.ok) {
        const status = await statusRes.json() as {
          kudos?: number;
          generations?: Array<{ img?: string; model?: string; censored?: boolean;
            gen_metadata?: Array<{ type?: string; value?: string }> }>;
        };
        const generation = status.generations?.find((g) => g.img && !g.censored);
        if (!generation?.img) {
          const meta = (status.generations ?? []).flatMap((g) => g.gen_metadata ?? [])
            .map((m) => sanitizeHordeReason([m.type, m.value].filter(Boolean).join("=")))
            .filter(Boolean).slice(0, 3).join("; ");
          throw new Error(`ai-horde returned no usable image (censored or empty${meta ? `: ${meta}` : ""})`);
        }
        const provider = `ai-horde${generation.model ? `/${generation.model}` : ""}`;
        console.info(`[dm-img] horde done job=${jobId} provider=${provider} kudos=${status.kudos ?? state.kudos ?? submitKudos ?? "?"} elapsedSec=${Math.round((Date.now() - startedAt) / 1000)}`);
        if (generation.img.startsWith("https://")) {
          const response = await fetchImpl(generation.img, { signal: AbortSignal.timeout(60_000) });
          if (!response.ok) throw new Error(`ai-horde image fetch HTTP ${response.status}`);
          const bytes = await boundedBytes(response);
          return { bytes, contentType: sniffImageType(bytes, response.headers.get("content-type")), provider };
        }
        const bytes = Buffer.from(generation.img, "base64");
        if (bytes.length < 100 || bytes.length > MAX_IMAGE_BYTES) throw new Error("ai-horde image size invalid");
        return { bytes, contentType: sniffImageType(bytes), provider };
      }
      // Transient /status failure after done: keep polling, don't lose
      // a finished job to one blip.
    } else if (state) {
      if (!acked) {
        acked = true;
        const ackKudos = state.kudos ?? submitKudos;
        options.onHordeQueued?.({
          jobId,
          ...(typeof state.wait_time === "number" ? { waitTimeSec: state.wait_time } : {}),
          ...(typeof state.queue_position === "number" ? { queuePosition: state.queue_position } : {}),
          ...(typeof state.processing === "number" ? { processing: state.processing } : {}),
          ...(ackKudos !== undefined ? { kudos: ackKudos } : {}),
          ...(warnings.length ? { warnings } : {}),
        });
      }
      if (Date.now() - lastLogAt >= 60_000) {
        lastLogAt = Date.now();
        console.info(`[dm-img] horde waiting job=${jobId} rung=${rung.size}x${rung.size}/${rung.steps} waitSec=${state.wait_time ?? "?"} position=${state.queue_position ?? "?"} processing=${state.processing ?? 0} kudos=${state.kudos ?? submitKudos ?? "?"} elapsedSec=${Math.round((Date.now() - startedAt) / 1000)}`);
      }
    }
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      // Budget truly expired: cancel so the queue slot frees, then fail
      // honestly. This is the ONLY cancel path.
      await fetchImpl(`https://aihorde.net/api/v2/generate/status/${jobId}`, {
        method: "DELETE", headers, signal: AbortSignal.timeout(15_000),
      }).catch(() => undefined);
      throw new Error(`ai-horde timed out after ${Math.round(rung.budgetMs / 60_000)}min in the volunteer queue`);
    }
    // Adaptive poll: brisk while a worker is on it, lazy in a long line
    // (30s cap -> ~90 checks over a 45min wait, nothing on the node).
    const delayMs = options.hordePollMs
      ?? ((state?.processing ?? 0) > 0 ? 5_000
        : Math.min(30_000, Math.max(5_000, (state?.wait_time ?? 30) * 100)));
    await new Promise((resolve) => setTimeout(resolve, Math.min(delayMs, remainingMs)));
  }
}

/** Photoreal adult checkpoints with live Horde workers (checked
 *  2026-12-22: ICBINP/AbsoluteReality/Realistic Vision/majicMIX/
 *  Deliberate all online). Anime/illustrious checkpoints are what made
 *  the pale doll look, so they are only used when MT asks for anime. */
export const ADULT_PHOTOREAL_MODELS = [
  "ICBINP - I Can't Believe It's Not Photography",
  "AbsoluteReality",
  "Realistic Vision",
  "majicMIX realistic",
  "Deliberate",
];
export const ADULT_ANIME_MODELS = [
  "WAI-NSFW-illustrious-SDXL",
  "AbyssOrangeMix-AfterDark",
];

export interface AdultImageDial {
  prompt: string; negative: string; models: string[];
  width: number; height: number; steps: number;
  cfgScale: number; sampler: string; clipSkip?: number;
}

/** Dial an adult prompt for quality: photoreal by default, portrait
 *  framing, more steps, DPM++ sampler, quality tags + a real negative
 *  prompt (Horde syntax: "prompt ### negative"). Anime only on request. */
export function adultImageDial(rawPrompt: string): AdultImageDial {
  const clean = rawPrompt.trim().replace(/\s+/g, " ");
  const anime = /\b(anime|illustration|cartoon|hentai|waifu|manga|2d)\b/i.test(clean);
  const negative = "deformed, distorted, disfigured, bad anatomy, extra fingers, "
    + "missing fingers, extra limbs, doll, plastic skin, uncanny, creepy, "
    + "childlike, young-looking, blurry, low quality, watermark, text, logo, "
    + "oversaturated, cartoon, CGI render";
  if (anime) {
    return {
      prompt: `${clean}, masterpiece, best quality, detailed skin, soft lighting, `
        + `adult woman, mature, curvy, alluring expression ### ${negative}`,
      negative, models: [...ADULT_ANIME_MODELS],
      width: 832, height: 1216, steps: 28, cfgScale: 6, sampler: "k_dpmpp_2m", clipSkip: 2,
    };
  }
  return {
    prompt: `${clean}, photorealistic, raw photo, shot on 85mm lens, natural skin texture, `
      + `detailed skin, soft studio lighting, adult woman in her late 20s, mature, `
      + `confident alluring expression, sharp focus, high detail ### ${negative}`,
    negative, models: [...ADULT_PHOTOREAL_MODELS],
    width: 640, height: 832, steps: 30, cfgScale: 6, sampler: "k_dpmpp_2m",
  };
}

/** Keep only curated models with live workers; fall back to the full
 *  curated list when the status call fails (queue honesty beats a
 *  model-less job landing on a random creepy checkpoint). */
async function liveAdultModels(
  dial: AdultImageDial, headers: Record<string, string>, fetchImpl: typeof fetch,
): Promise<string[]> {
  try {
    const res = await fetchImpl("https://aihorde.net/api/v2/status/models?type=image", {
      headers, signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) return dial.models;
    const rows = await res.json() as Array<{ name?: string; count?: number }>;
    if (!Array.isArray(rows)) return dial.models;
    const online = new Set(rows.filter((r) => (r.count ?? 0) > 0).map((r) => r.name));
    const live = dial.models.filter((m) => online.has(m));
    return live.length ? live : dial.models;
  } catch { return dial.models; }
}

async function aiHordeImage(prompt: string, adultMode: boolean, env: NodeJS.ProcessEnv, fetchImpl: typeof fetch, options: DmImageOptions): Promise<DmGeneratedImage> {
  const apiKey = (env.AI_HORDE_API_KEY ?? "").trim() || "0000000000";
  const headers = { "content-type": "application/json", apikey: apiKey, "Client-Agent": "SpaceMountain:1.0:spacemountain.live" };
  if (adultMode) {
    // ONE dialed job (photoreal models, portrait, 30 steps, negative
    // prompt), polled in the background up to 45min. Still Horde-only
    // when the private Space lane is unavailable; never downgraded.
    const dial = adultImageDial(prompt);
    const models = await liveAdultModels(dial, headers, fetchImpl);
    console.info(`[dm-img] adult dial models=${models.join("|")} ${dial.width}x${dial.height}/${dial.steps}`);
    return aiHordeImageAttempt(dial.prompt, true, headers, fetchImpl, {
      size: dial.width, width: dial.width, height: dial.height,
      steps: dial.steps, budgetMs: options.hordeBudgetMs ?? 45 * 60_000,
      models, cfgScale: dial.cfgScale, sampler: dial.sampler,
      ...(dial.clipSkip ? { clipSkip: dial.clipSkip } : {}),
    }, options);
  }
  return aiHordeImageAttempt(prompt, false, headers, fetchImpl, {
    size: 768, steps: 25, budgetMs: options.hordeBudgetMs ?? 300_000,
  }, options);
}

/**
 * Generate one image on the strict-free chain. Adult Mode is Horde-only
 * (no silent downgrade to SFW providers); standard mode rotates
 * Cloudflare -> Pollinations -> Horde and only fails when all do.
 */
export async function generateDmImage(
  prompt: string,
  options: DmImageOptions = {},
): Promise<DmGeneratedImage> {
  const clean = prompt.trim();
  if (!clean) throw new Error("image prompt is empty");
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? fetch;
  if (options.adultMode) {
    // MT's own private HF Space first (RealVisXL photoreal, prompt
    // never leaves his Space); AI Horde dialed lane is the fallback on
    // quota/build errors. Neither is an SFW downgrade.
    if ((env.HF_TOKEN ?? "").trim() && (env.ADULT_IMG_HF_SPACE ?? "").trim() !== "0") {
      try {
        const dial = adultImageDial(clean);
        const image = await generatePrivateSpaceImage(
          dial.prompt.split(" ### ")[0] ?? clean, dial.negative,
          { env, fetchImpl, adultMode: true, priority: "private" });
        return { bytes: image.bytes, contentType: image.contentType, provider: image.provider };
      } catch (error) {
        console.info(`[dm-img] private Space image lane unavailable, Horde fallback: ${
          sanitizeHordeReason(error instanceof Error ? error.message : "unknown")}`);
      }
    }
    return aiHordeImage(clean, true, env, fetchImpl, options);
  }
  const attempts: Array<() => Promise<DmGeneratedImage>> = [
    () => cloudflareImage(clean, env, fetchImpl),
    () => pollinationsImage(clean, fetchImpl),
    () => aiHordeImage(clean, false, env, fetchImpl, options),
  ];
  const failures: string[] = [];
  for (const attempt of attempts) {
    try { return await attempt(); }
    catch (error) { failures.push(error instanceof Error ? error.message : "unknown error"); }
  }
  throw new Error(`all strict-free image providers failed: ${failures.join("; ").slice(0, 500)}`);
}

// --- signed gallery page + Set GIF ---

function esc(value: unknown): string {
  return String(value ?? "").replace(/[&<>"']/g, (char) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char]!));
}

function sendHtml(response: ServerResponse, status: number, body: string): boolean {
  response.statusCode = status;
  response.setHeader("content-type", "text/html; charset=utf-8");
  response.setHeader("cache-control", "no-store, max-age=0");
  response.setHeader("referrer-policy", "no-referrer");
  response.setHeader("x-content-type-options", "nosniff");
  response.end(body);
  return true;
}


/** Sentinel channel for public tokens minted from the private page:
 *  the DM channel id must NEVER ride in a public token, or the public
 *  recovery scan would archive private DM media into the public index
 *  (the 2026-12-22 leak MT caught). */
export const PUBLIC_GALLERY_SENTINEL_CHANNEL = "00000";

/**
 * Purge private media that leaked into the public index: any public
 * item living in the private DM channel, or whose message is in the
 * private gallery / private shown-GIF slot, is removed + tombstoned
 * so recovery/union merges can never resurrect it publicly. The
 * private record itself is untouched. Returns purged count.
 */
export function purgePrivateLeaksFromPublic(
  publicState: PrivateDmState,
  privateState: PrivateDmState,
  privateChannelId?: string,
): { state: PrivateDmState; purged: number } {
  const privateMessageIds = new Set((privateState.gallery ?? []).map((i) => i.messageId));
  if (privateState.gifMessageId) privateMessageIds.add(privateState.gifMessageId);
  const leaked = (publicState.gallery ?? []).filter((item) =>
    (privateChannelId && item.channelId === privateChannelId) ||
    // Guild-channel media is public by location: if it also got
    // indexed privately, that copy is the stray, not this one.
    // Purging+tombstoning it here deleted MT's legit public image
    // from the public gallery with no way back (2026-12-22).
    (!item.channelId && privateMessageIds.has(item.messageId)));
  const gifLeaked = Boolean(publicState.gifMessageId) &&
    (privateMessageIds.has(publicState.gifMessageId!) ||
      (privateChannelId && publicState.gifChannelId === privateChannelId));
  if (!leaked.length && !gifLeaked) return { state: publicState, purged: 0 };
  const leakedIds = new Set(leaked.map((i) => i.messageId));
  if (gifLeaked && publicState.gifMessageId) leakedIds.add(publicState.gifMessageId);
  const next: PrivateDmState = {
    ...publicState,
    gallery: (publicState.gallery ?? []).filter((i) => !leakedIds.has(i.messageId)),
    galleryDeleted: [...new Set([...(publicState.galleryDeleted ?? []), ...leakedIds])].slice(-200),
  };
  if (gifLeaked) {
    delete next.gifMessageId; delete next.gifUrl; delete next.gifChannelId;
    next.gifEnabled = false;
  }
  console.warn(`[dm-gallery] purged ${leakedIds.size} private item(s) from public gallery`);
  return { state: next, purged: leakedIds.size };
}

/**
 * Recovery scan (MT 2026-12-21: 1 GIF + 2 images never showed in the
 * gallery). Discord itself is the media storage — every generated
 * image/video and captured GIF was posted as an attachment message
 * (`generated.*` / `special.gif`) in the channel, so scan recent
 * channel history and re-archive anything the index lost. Tombstoned
 * (deleted) items are never resurrected. Returns recovered count.
 */
export async function recoverGalleryFromChannel(
  state: PrivateDmState, botToken: string, channelId: string,
  fetchImpl: typeof fetch = fetch,
  maxPages = 5,
  options: { tombstoneExempt?: (messageId: string) => boolean } = {},
): Promise<{ state: PrivateDmState; recovered: number }> {
  if (!botToken || !/^\d{5,30}$/.test(channelId)) return { state, recovered: 0 };
  let next = state;
  let recovered = 0;
  const known = () => new Set((next.gallery ?? []).map((item) => item.messageId));
  // Seed from the shown-GIF slot even if it fell out of the index.
  if (next.gifMessageId && !known().has(next.gifMessageId)
      && !(next.galleryDeleted ?? []).includes(next.gifMessageId)) {
    next = archiveDmGalleryItem(next, {
      kind: "gif", messageId: next.gifMessageId,
      channelId: next.gifChannelId ?? channelId,
      ...(next.gifUrl ? { url: next.gifUrl } : {}),
    });
    recovered += 1;
  }
  // Page back up to 500 messages: an active DM night pushes the
  // generated.* uploads past the first 100 quickly.
  const history: unknown[] = [];
  let before = "";
  for (let page = 0; page < maxPages; page++) {
    const result = await discordRest(botToken, "GET",
      `/channels/${channelId}/messages?limit=100${before ? `&before=${before}` : ""}`,
      undefined, fetchImpl).catch(() => undefined);
    if (result?.status !== 200 || !Array.isArray(result.body) || !result.body.length) break;
    history.push(...result.body);
    const oldest = result.body.at(-1) as Record<string, unknown> | undefined;
    if (typeof oldest?.id !== "string" || result.body.length < 100) break;
    before = oldest.id;
  }
  if (history.length) {
    // Oldest first so archive order ends newest-first like live posts.
    for (const raw of [...history].reverse()) {
      const message = raw as Record<string, unknown>;
      const messageId = typeof message.id === "string" ? message.id : "";
      if (!/^\d{5,30}$/.test(messageId)) continue;
      if ((next.galleryDeleted ?? []).includes(messageId)
          && !options.tombstoneExempt?.(messageId)) continue;
      const attachments = Array.isArray(message.attachments) ? message.attachments : [];
      for (const rawAtt of attachments) {
        const att = rawAtt as Record<string, unknown>;
        const filename = typeof att.filename === "string" ? att.filename.toLowerCase() : "";
        const url = typeof att.url === "string" && att.url.startsWith("https://") ? att.url : undefined;
        if (!url) continue;
        const isSpecialGif = filename === "special.gif";
        const isGenerated = /^generated\.(png|jpe?g|webp|gif|mp4|webm)$/.test(filename);
        if (!isSpecialGif && !isGenerated) continue;
        const contentType = typeof att.content_type === "string" ? att.content_type : "";
        const kind: DmGalleryItem["kind"] = isSpecialGif || filename.endsWith(".gif")
          ? "gif"
          : contentType.startsWith("video/") || /\.(mp4|webm)$/.test(filename) ? "video" : "image";
        // Prompt/provider ride in the embed the upload carried.
        const embeds = Array.isArray(message.embeds) ? message.embeds : [];
        const embed = (embeds[0] ?? {}) as Record<string, unknown>;
        const description = typeof embed.description === "string" ? embed.description : "";
        const prompt = description.split("\n")[0]?.replace(/^[🖼️🎬🎞️\s]+/u, "").trim();
        const footer = (embed.footer ?? {}) as Record<string, unknown>;
        const provider = typeof footer.text === "string"
          ? footer.text.split("·").slice(1).join("·").trim() : "";
        const attachmentId = typeof att.id === "string" && /^\d{5,30}$/.test(att.id) ? att.id : undefined;
        const existing = (next.gallery ?? []).find((item) => item.messageId === messageId
          || (attachmentId && item.attachmentId === attachmentId));
        if (existing) {
          // Known index entry whose CDN URL was lost (invisible item):
          // backfill url/channel from history instead of skipping it.
          // A paste-restore placeholder (messageId = attachment id)
          // heals to the real message id here.
          if (!cdnUrlFresh(existing.url) || existing.channelId !== channelId
              || existing.messageId !== messageId || !existing.attachmentId) {
            existing.url = url;
            existing.channelId = channelId;
            existing.messageId = messageId;
            if (attachmentId) existing.attachmentId = attachmentId;
            recovered += 1;
          }
          break;
        }
        next = archiveDmGalleryItem(next, {
          kind, messageId, channelId, url,
          ...(attachmentId ? { attachmentId } : {}),
          ...(kind !== "gif" && prompt && !prompt.startsWith("Saved as") ? { prompt: prompt.slice(0, 500) } : {}),
          ...(provider ? { provider: provider.slice(0, 60) } : {}),
          ...(typeof message.timestamp === "string" ? { createdAt: message.timestamp } : {}),
        });
        recovered += 1;
        break; // one gallery item per message
      }
    }
  }
  if (recovered) console.info(`[dm-gallery] recovered ${recovered} item(s) from channel history`);
  return { state: next, recovered };
}

export interface DmImageGalleryWebOptions {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  devStore?: DevStoreLike;
}

/**
 * Signed private gallery: generated images + archived GIFs from the
 * dev-store index, images served from their Discord attachment messages
 * (fresh signed URLs fetched per view). Each GIF carries a Set GIF form
 * that updates the private-dm-controls state slot (gifMessageId +
 * gifEnabled), so the next Athena reply shows it. A simple slideshow
 * (legacy carousel) cycles the grid images in-page.
 */
/**
 * Paste fallback (MT 2026-12-22): accept a Discord CDN attachment URL,
 * a Discord message link, or a bare ID and restore that item into the
 * gallery. CRITICAL Discord fact the first version got wrong: the CDN
 * path is /attachments/{channelId}/{attachmentId}/{filename} — the
 * second segment is the ATTACHMENT id, not the message id, so fetching
 * /channels/{c}/messages/{that} 404s and a live GIF read as "deleted"
 * (MT right-click-copied it and it existed). Only Discord hosts are
 * accepted, and the caller validates channel/scope so a private DM
 * attachment can never be pasted into the public gallery.
 */
export interface GalleryPaste {
  channelId?: string;
  /** Real message id: from a message link, or a bare ID (ambiguous —
   *  a bare ID may be a message id or an attachment id; the caller
   *  tries message fetch first, then attachment scan). */
  messageId?: string;
  attachmentId?: string;
  url?: string;
  filename?: string;
}

export function parseGalleryPaste(raw: string): GalleryPaste | undefined {
  const text = raw.trim().slice(0, 2048);
  if (/^\d{5,30}$/.test(text)) return { messageId: text };
  let parsed: URL;
  try { parsed = new URL(text); } catch { return undefined; }
  if (parsed.protocol !== "https:") return undefined;
  const host = parsed.hostname.toLowerCase();
  // Message link: discord.com/channels/@me/{channel}/{message} (DM)
  // or /channels/{guild}/{channel}/{message}.
  if (["discord.com", "canary.discord.com", "ptb.discord.com", "discordapp.com"].includes(host)) {
    const link = /^\/channels\/(?:@me|\d{5,30})\/(\d{5,30})\/(\d{5,30})\/?$/.exec(parsed.pathname);
    if (link) return { channelId: link[1]!, messageId: link[2]! };
    return undefined;
  }
  // Embed-image proxy: images-ext-N.discordapp.net/external/{hash}/
  // https/cdn.discordapp.com/attachments/{channel}/{attachment}/{file}
  let pathname = parsed.pathname;
  if (/^images-ext-\d+\.discordapp\.net$/.test(host)) {
    const embedded = /\/https\/(?:cdn\.discordapp\.com|media\.discordapp\.net)(\/attachments\/\d{5,30}\/\d{5,30}\/[^/]+)$/.exec(pathname);
    if (!embedded) return undefined;
    pathname = embedded[1]!;
  } else if (!["cdn.discordapp.com", "media.discordapp.net"].includes(host)) {
    return undefined;
  }
  const match = /^\/attachments\/(\d{5,30})\/(\d{5,30})\/([^/]+)$/.exec(pathname);
  if (!match) return undefined;
  let filename = "";
  try { filename = decodeURIComponent(match[3] ?? "").toLowerCase(); } catch { filename = (match[3] ?? "").toLowerCase(); }
  return {
    channelId: match[1]!, attachmentId: match[2]!,
    url: text, filename,
  };
}

/**
 * Find the message holding an attachment id by scanning recent channel
 * history (newest first). This is how a pasted CDN URL — which names
 * the attachment, never the message — resolves back to a real message
 * id for future URL refresh / Set-GIF / delete. Bounded pages; a
 * manual paste-restore is rare, unlike gallery loads.
 */
export async function findMessageByAttachmentId(
  botToken: string, channelId: string, attachmentId: string,
  fetchImpl: typeof fetch = fetch, maxPages = 10,
): Promise<{ messageId: string; url?: string; filename?: string } | undefined> {
  if (!botToken || !/^\d{5,30}$/.test(channelId) || !/^\d{5,30}$/.test(attachmentId)) return undefined;
  let before = "";
  for (let page = 0; page < maxPages; page++) {
    const result = await discordRest(botToken, "GET",
      `/channels/${channelId}/messages?limit=100${before ? `&before=${before}` : ""}`,
      undefined, fetchImpl).catch(() => undefined);
    if (result?.status !== 200 || !Array.isArray(result.body) || !result.body.length) return undefined;
    for (const raw of result.body) {
      const message = raw as Record<string, unknown>;
      const attachments = Array.isArray(message.attachments) ? message.attachments : [];
      for (const rawAtt of attachments) {
        const att = rawAtt as Record<string, unknown>;
        const attUrl = typeof att.url === "string" ? att.url : "";
        const urlAttachmentId = /\/attachments\/\d{5,30}\/(\d{5,30})\//.exec(attUrl)?.[1];
        if (att.id === attachmentId || urlAttachmentId === attachmentId) {
          return {
            messageId: typeof message.id === "string" ? message.id : "",
            ...(attUrl.startsWith("https://") ? { url: attUrl } : {}),
            ...(typeof att.filename === "string" ? { filename: att.filename.toLowerCase() } : {}),
          };
        }
      }
    }
    const oldest = result.body.at(-1) as Record<string, unknown> | undefined;
    if (typeof oldest?.id !== "string" || result.body.length < 100) return undefined;
    before = oldest.id;
  }
  return undefined;
}

export class DmImageGalleryWeb {
  /** Negative fetch cache: a 429/transient failure per message is
   *  remembered until Discord's retry_after (min 60s) so refresh-spam
   *  cannot re-hammer Discord and re-drain the bucket. */
  private readonly fetchFailures = new Map<string, number>(); // messageId -> retry-at ms
  constructor(private readonly options: DmImageGalleryWebOptions = {}) {}

  async handle(request: IncomingMessage, response: ServerResponse, url: URL): Promise<boolean> {
    const publicPath = url.pathname === PUBLIC_DISCORD_GALLERY_PATH ||
      url.pathname === "/api/streamweaver/public-chat/gallery";
    if (!publicPath && url.pathname !== PRIVATE_DM_GALLERY_PATH &&
        url.pathname !== "/api/streamweaver/private-chat/gallery") return false;
    const env = this.options.env ?? process.env;
    const secret = resolvePrivateDmControlSecret(env);
    const token = url.searchParams.get("k") ?? "";
    const payload = verifyDmGalleryToken(token, secret);
    if (!payload) {
      return sendHtml(response, 403, this.page("Link expired", "<p>That gallery link is no longer valid. Send <code>!img</code> for a fresh one.</p>"));
    }
    // Path and signed scope must agree: a private token on the public
    // path (or vice versa) opens nothing.
    const scope: DiscordEmbedScope = payload.s === "public-gallery" ? "public" : "private";
    if (publicPath !== (scope === "public")) {
      return sendHtml(response, 403, this.page("Wrong gallery", "<p>That link does not belong to this gallery.</p>"));
    }
    const galleryPath = scope === "public" ? PUBLIC_DISCORD_GALLERY_PATH : PRIVATE_DM_GALLERY_PATH;
    const expectedChannel = env.DEV_STORE_CHANNEL_ID?.trim();
    if (scope === "private" && expectedChannel && payload.c !== expectedChannel) {
      return sendHtml(response, 403, this.page("Wrong channel", "<p>That gallery link does not belong to this DM.</p>"));
    }
    const store = this.options.devStore ?? await loadPrivateDmDevStore();
    if (!store) {
      return sendHtml(response, 503, this.page("Gallery unavailable", "<p>The dev-store is not reachable right now; nothing was changed.</p>"));
    }
    const fetchImpl = this.options.fetchImpl ?? fetch;
    const botToken = env.DISCORD_BOT_TOKEN?.trim() ?? "";
    try {
      let state = await loadPrivateDmState(store, scope);
      // Isolation audit on every load: private media must never sit in
      // the public index (recovery-scan leak, 2026-12-22). Purge +
      // tombstone before rendering or acting, whichever page loaded.
      {
        const privateState = scope === "private" ? state : await loadPrivateDmState(store, "private");
        const publicState = scope === "public" ? state : await loadPrivateDmState(store, "public");
        const { state: purgedPublic, purged } = purgePrivateLeaksFromPublic(publicState, privateState, expectedChannel);
        if (purged > 0) {
          await savePrivateDmState(store, purgedPublic, "public").catch(() => undefined);
          if (scope === "public") state = purgedPublic;
        }
      }
      if (request.method === "POST") {
        let body = "";
        for await (const chunk of request) {
          body += chunk;
          if (body.length > 4096) break;
        }
        const form = new URLSearchParams(body);
        const itemId = form.get("item") ?? "";
        // Stable identity is the Discord messageId: gallery entry ids
        // are re-minted when recovery re-archives an item, so a form
        // rendered before that carried a dead id and Set-GIF 404'd —
        // selection silently didn't stick (MT 2026-12-22).
        const itemMsg = form.get("msg") ?? "";
        const findItem = (entries: NonNullable<PrivateDmState["gallery"]>) =>
          entries.find((entry) => entry.messageId === itemMsg)
          ?? entries.find((entry) => entry.id === itemId);
        if (form.get("action") === "restore") {
          const paste = parseGalleryPaste(form.get("paste") ?? "")
            ?? (/^\d{5,30}$/.test(itemMsg) ? { messageId: itemMsg } : undefined);
          if (!paste) {
            return sendHtml(response, 400, this.page("Couldn't read that paste",
              `<p>Paste a Discord CDN attachment URL or a message ID.</p><p><a href="${galleryPath}?k=${encodeURIComponent(token)}">Back to gallery</a></p>`));
          }
          // Scope/channel validation: private restores only from the
          // DM channel; public restores never from the private DM
          // channel and never a known private item (leak guard).
          const privateState = scope === "private" ? state
            : await loadPrivateDmState(store, "private").catch(() => undefined);
          const pasteIds = [paste.messageId, paste.attachmentId].filter(Boolean);
          const isPrivateItem = Boolean(privateState) && (
            (privateState!.gallery ?? []).some((entry) =>
              pasteIds.includes(entry.messageId)
              || (entry.attachmentId && pasteIds.includes(entry.attachmentId)))
            || (privateState!.gifMessageId && pasteIds.includes(privateState!.gifMessageId)));
          let channelId = paste.channelId;
          if (scope === "private") {
            if (channelId && channelId !== payload.c) {
              return sendHtml(response, 403, this.page("Wrong channel",
                `<p>That attachment isn't from this DM, so it can't enter the private gallery.</p><p><a href="${galleryPath}?k=${encodeURIComponent(token)}">Back to gallery</a></p>`));
            }
            channelId = payload.c;
          } else {
            if ((expectedChannel && channelId === expectedChannel) || isPrivateItem) {
              return sendHtml(response, 403, this.page("Private item",
                `<p>That attachment belongs to the private gallery and can't be restored into public.</p><p><a href="${galleryPath}?k=${encodeURIComponent(token)}">Back to gallery</a></p>`));
            }
            if (!channelId) {
              // Bare message ID publicly: only channels already
              // holding public items are searched, never the DM.
              const known = [...new Set([
                ...(state.gallery ?? []).map((entry) => entry.channelId),
                state.gifChannelId,
              ].filter((c): c is string => Boolean(c) && c !== expectedChannel
                && c !== PUBLIC_GALLERY_SENTINEL_CHANNEL))];
              for (const candidate of known) {
                if (!botToken || !paste.messageId) break;
                const probe = await fetchAttachmentUrlResult(botToken, candidate, paste.messageId, fetchImpl)
                  .catch((): { url?: string; status: number } => ({ status: 0 }));
                if (probe.url) { channelId = candidate; break; }
                // Bare ID may be an attachment id, not a message id.
                const scanned = await findMessageByAttachmentId(
                  botToken, candidate, paste.messageId, fetchImpl, 2).catch(() => undefined);
                if (scanned?.messageId) { channelId = candidate; break; }
              }
              if (!channelId) {
                return sendHtml(response, 400, this.page("Need the full URL",
                  `<p>A bare message ID doesn't say which public channel holds it — paste the full Discord CDN URL instead.</p><p><a href="${galleryPath}?k=${encodeURIComponent(token)}">Back to gallery</a></p>`));
              }
            }
          }
          // Resolve to a REAL message id. A pasted CDN URL names the
          // attachment, not the message (fetching it as a message id
          // 404s — the false "That message is gone" MT hit), so scan
          // channel history for the attachment. A bare ID is tried as
          // a message first, then as an attachment. A pasted CDN URL
          // is itself proof the media exists, so it restores even if
          // the scan can't reach the message (older than the scan
          // window): the item keeps its attachmentId and heals to the
          // real message on a later recovery/render pass.
          let url = paste.url;
          let filename = paste.filename ?? "";
          let messageId = paste.messageId;
          let attachmentId = paste.attachmentId;
          let resolvedVia = url ? "url-only" : "none";
          if (botToken && messageId) {
            const result = await discordRest(botToken, "GET",
              `/channels/${channelId}/messages/${messageId}`, undefined, fetchImpl)
              .catch(() => undefined);
            const attachments = (result?.body as { attachments?: unknown } | null)?.attachments;
            if (result?.status === 200 && Array.isArray(attachments) && attachments.length) {
              const att = attachments.find((a) =>
                !attachmentId || (a as Record<string, unknown>).id === attachmentId)
                ?? attachments[0];
              const record = att as Record<string, unknown>;
              if (typeof record.url === "string" && record.url.startsWith("https://")) url = record.url;
              if (typeof record.filename === "string") filename = record.filename.toLowerCase();
              if (typeof record.id === "string") attachmentId = record.id;
              resolvedVia = "message-fetch";
            } else if (result?.status === 200 && !url) {
              return sendHtml(response, 200, this.page("No attachment there",
                `<p>That message has no attachment to restore. If you copied the image, paste its CDN URL instead.</p><p><a href="${galleryPath}?k=${encodeURIComponent(token)}">Back to gallery</a></p>`));
            } else if (result?.status === 404 && !attachmentId) {
              // Bare ID wasn't a message — maybe it's an attachment id.
              attachmentId = messageId;
              messageId = undefined;
            }
          }
          if (botToken && !messageId && attachmentId) {
            const found = await findMessageByAttachmentId(
              botToken, channelId!, attachmentId, fetchImpl).catch(() => undefined);
            if (found?.messageId) {
              messageId = found.messageId;
              if (found.url) url = found.url;
              if (found.filename) filename = found.filename;
              resolvedVia = "attachment-scan";
            }
          }
          if (!messageId) {
            if (!url || !attachmentId) {
              return sendHtml(response, 200, this.page("Couldn't find that one",
                `<p>Discord has no message or attachment with that ID in this ${scope === "public" ? "channel" : "DM"}'s recent history. If the media is still visible, right-click / long-press it and paste the full CDN image URL — that always restores.</p><p><a href="${galleryPath}?k=${encodeURIComponent(token)}">Back to gallery</a></p>`));
            }
            // URL-only restore: placeholder key = attachment id until
            // a recovery/render pass heals it to the real message id.
            messageId = attachmentId;
          }
          console.info(`[dm-gallery] paste-restore scope=${scope} via=${resolvedVia} message=${messageId} attachment=${attachmentId ?? "-"}`);
          const kind: DmGalleryItem["kind"] = filename.endsWith(".gif") || filename === "special.gif"
            ? "gif" : /\.(mp4|webm|mov)$/.test(filename) ? "video" : "image";
          const archived = archiveDmGalleryItem(state, {
            kind, messageId, channelId,
            ...(attachmentId ? { attachmentId } : {}),
            ...(url ? { url } : {}),
            provider: "paste-restore",
          });
          const setShown = kind === "gif" && form.get("set") === "1";
          const patch: PrivateDmStatePatch = {
            gallery: archived.gallery,
            galleryDeleted: archived.galleryDeleted,
            ...(setShown ? {
              gifMessageId: messageId, gifChannelId: channelId,
              gifEnabled: true, ...(url ? { gifUrl: url } : {}),
            } : {}),
          };
          let saved = await savePrivateDmStatePatch(store, patch, scope);
          if (!(saved.gallery ?? []).some((entry) => entry.messageId === messageId)
            || (setShown && saved.gifMessageId !== messageId)) {
            saved = await savePrivateDmStatePatch(store, patch, scope);
          }
          const restored = (saved.gallery ?? []).some((entry) => entry.messageId === messageId);
          return sendHtml(response, restored ? 200 : 502, this.page(
            restored ? "Restored 📋" : "Restore didn't save",
            restored
              ? `<p>That ${kind} is back in the ${scope} gallery${setShown ? " and set as the shown GIF" : ""}.</p><p><a href="${galleryPath}?k=${encodeURIComponent(token)}">Back to gallery</a></p>`
              : `<p>Storage didn't confirm the restore. Try once more.</p><p><a href="${galleryPath}?k=${encodeURIComponent(token)}">Back to gallery</a></p>`));
        }
        if (form.get("action") === "delete") {
          const target = findItem(state.gallery ?? []);
          if (!target) {
            return sendHtml(response, 404, this.page("Not found", "<p>That item is no longer in the gallery.</p>"));
          }
          const patch: PrivateDmStatePatch = {
            gallery: (state.gallery ?? []).filter((entry) => entry.messageId !== target.messageId),
            // Tombstone so union merges + the recovery scan can never
            // resurrect a deleted item.
            galleryDeleted: [...new Set([...(state.galleryDeleted ?? []), target.messageId])].slice(-200),
          };
          // Deleting the shown GIF clears the slot so replies stop
          // pointing at a deleted attachment.
          if (state.gifMessageId === target.messageId) {
            patch.gifMessageId = undefined; patch.gifUrl = undefined;
            patch.gifChannelId = undefined; patch.gifEnabled = false;
          }
          await savePrivateDmStatePatch(store, patch, scope);
          // Best-effort Discord cleanup (bot or persona-webhook delete);
          // the index entry is already gone either way.
          if (botToken) {
            await deleteDiscordMessage(botToken, target.channelId ?? payload.c, target.messageId, fetchImpl)
              .catch(() => false);
          }
          return sendHtml(response, 200, this.page("Deleted 🗑️",
            `<p>That ${target.kind} is out of the ${scope === "public" ? "public" : "private"} gallery.</p><p><a href="${galleryPath}?k=${encodeURIComponent(token)}">Back to gallery</a></p>`));
        }
        const item = findItem((state.gallery ?? []).filter((entry) => entry.kind === "gif"));
        if (!item) {
          return sendHtml(response, 404, this.page("GIF not found", "<p>That GIF is no longer in your gallery.</p>"));
        }
        // Stored fresh URL first (no Discord call); fetch only when
        // missing/expired, and never point the slot at a dead message.
        let gifUrl = cdnUrlFresh(item.url) ? item.url : undefined;
        if (!gifUrl && botToken) {
          let result = await fetchAttachmentUrlResult(
            botToken, item.channelId ?? payload.c, item.messageId, fetchImpl)
            .catch((): { url?: string; status: number } => ({ status: 0 }));
          if (!result.url && result.status === 404 && item.attachmentId) {
            // Paste-restore placeholder (messageId was the attachment
            // id): re-find the real message and heal the index entry
            // instead of rendering a false "deleted" card forever.
            const found = await findMessageByAttachmentId(
              botToken, item.channelId ?? payload.c, item.attachmentId, fetchImpl, 5)
              .catch(() => undefined);
            if (found?.messageId && found.url) {
              item.messageId = found.messageId;
              item.url = found.url;
              result = { url: found.url, status: 200 };
            } else {
              this.fetchFailures.set(item.messageId, Date.now());
            }
          }
          if (result.status === 404) {
            return sendHtml(response, 200, this.page("That GIF is gone",
              `<p>Its Discord message was deleted, so it can't be the shown GIF. Delete the card to clear it, or send Athena a new video/GIF.</p><p><a href="${galleryPath}?k=${encodeURIComponent(token)}">Back to gallery</a></p>`));
          }
          gifUrl = result.url ?? item.url;
        }
        const patch: PrivateDmStatePatch = {
          gifMessageId: item.messageId,
          gifEnabled: true,
          ...((item.channelId ?? (payload.c === PUBLIC_GALLERY_SENTINEL_CHANNEL ? undefined : payload.c))
            ? { gifChannelId: item.channelId ?? payload.c } : {}),
          ...(gifUrl ? { gifUrl } : {}),
          // Backfill the item's CDN URL in the index too, so the card
          // itself stops rendering as couldn't-load.
          ...(gifUrl
            ? { gallery: (state.gallery ?? []).map((entry) =>
                entry.id === item.id
                  ? { ...entry, messageId: item.messageId, url: gifUrl }
                  : entry) }
            : {}),
        };
        // Patch-save + read-back verify, retry once: the selection is
        // only reported set when the persisted record actually says so.
        let saved = await savePrivateDmStatePatch(store, patch, scope);
        if (saved.gifMessageId !== item.messageId || !saved.gifEnabled) {
          saved = await savePrivateDmStatePatch(store, patch, scope);
        }
        if (saved.gifMessageId !== item.messageId) {
          return sendHtml(response, 502, this.page("Selection didn't save",
            `<p>Discord storage didn't confirm that pick. Tap Set as shown GIF once more.</p><p><a href="${galleryPath}?k=${encodeURIComponent(token)}">Back to gallery</a></p>`));
        }
        return sendHtml(response, 200, this.page("Special GIF set 🎞️",
          `<p>That GIF is now the shown special GIF — it appears on the next ${scope === "public" ? "public" : "Athena"} reply. Tap 🚫 on a reply to hide it.</p><p><a href="${galleryPath}?k=${encodeURIComponent(token)}">Back to gallery</a></p>`));
      }
      if (request.method !== "GET") {
        return sendHtml(response, 405, this.page("Method not allowed", "<p>Open the link normally from Discord.</p>"));
      }
      // Recovery: Discord CDN is the storage; re-archive any
      // generated.*/special.gif attachment the index lost, then
      // persist so it stays recovered.
      // Recovery is scope-bound: private scans the DM channel; public
      // scans ONLY channels already holding public items (never the
      // token channel blindly — a public token minted from the private
      // page used to carry the DM channel and leak private media in).
      let recoveredState = state;
      let recovered = 0;
      // Throttle the scan (MT 2026-12-22): paging 500 DM messages +
      // fetching every item on EVERY gallery load burned Discord
      // rate-limit buckets until cards 429'd into couldn't-load
      // placeholders and recovery only fired "randomly" when the
      // bucket refilled. Live captures archive immediately, so the
      // scan is only a safety net: at most every 10 minutes, first
      // page (newest 100) normally, deep 5-page scan hourly. Live
      // capture archives with its CDN URL immediately, so a scan on
      // every gallery visit only spends the channel bucket.
      const nowMs = Date.now();
      const lastScanAt = state.galleryScanAt ?? 0;
      // An empty gallery always scans: with no indexed items there
      // are no known channels, so the throttle + channel list below
      // used to make an emptied public gallery stay empty forever
      // even though the generated image was sitting in the channel
      // the signed link was minted in (MT 2026-12-22).
      const scanDue = nowMs - lastScanAt >= 600_000
        || !(state.gallery ?? []).length;
      const recoveryChannels = !scanDue ? []
        : scope === "private"
          ? [payload.c]
          : [...new Set([
              // The public link minted in a guild channel carries
              // that channel (sentinel only from the private page):
              // scanning it is how a lost public archive recovers.
              // Never the DM channel — that was the leak.
              payload.c,
              ...(state.gallery ?? []).map((i) => i.channelId),
              state.gifChannelId,
            ].filter((c): c is string => Boolean(c) && c !== expectedChannel && c !== PUBLIC_GALLERY_SENTINEL_CHANNEL))];
      const maxPages = nowMs - lastScanAt >= 3_600_000 ? 5 : 1;
      const privateForRecovery = scope === "public"
        ? await loadPrivateDmState(store, "private").catch(() => undefined)
        : undefined;
      const privateDmIds = new Set((privateForRecovery?.gallery ?? [])
        .filter((i) => !i.channelId || i.channelId === expectedChannel)
        .map((i) => i.messageId));
      for (const channelId of recoveryChannels) {
        const result = await recoverGalleryFromChannel(
          recoveredState, botToken, channelId, fetchImpl, maxPages,
          scope === "public"
            ? { tombstoneExempt: (id: string) => !privateDmIds.has(id) }
            : {})
          .catch(() => ({ state: recoveredState, recovered: 0 }));
        recoveredState = result.state;
        recovered += result.recovered;
      }
      if (scanDue && recoveryChannels.length) {
        recoveredState = { ...recoveredState, galleryScanAt: nowMs };
      }
      // Belt-and-braces: re-purge after recovery before render/save.
      if (scope === "public") {
        const privateState = await loadPrivateDmState(store, "private").catch(() => undefined);
        if (privateState) {
          recoveredState = purgePrivateLeaksFromPublic(recoveredState, privateState, expectedChannel).state;
        }
      }
      let viewState = recoveredState;
      // Newest first on the page regardless of index order in storage.
      const items = [...(viewState.gallery ?? [])].sort((a, b) =>
        (Date.parse(b.createdAt) - Date.parse(a.createdAt))
        || (BigInt(b.messageId) > BigInt(a.messageId) ? 1 : -1));
      const cards: string[] = [];
      let urlsRefreshed = false;
      // Stored fresh CDN URL renders with ZERO Discord calls. Only
      // missing/expired URLs fetch, bounded to 4 at a time — the old
      // sequential fetch-every-item load was the rate-limit storm.
      const resolved = new Map<string, { src?: string | undefined; status: number; retryAfterMs?: number }>();
      // Missing or expired stored URLs need Discord to render:
      // expired signed CDN URLs do not reliably serve (Commander
      // 2026-12-23, eight GIF cards broke at once). Fetches are
      // sequential (never 4-parallel into one channel bucket) and
      // capped per load; the rest heal on later visits.
      const MAX_FETCH_PER_LOAD = 8;
      const fetchCandidates = items.filter((item) =>
        !cdnUrlFresh(item.url, nowMs)
        && nowMs >= (this.fetchFailures.get(item.messageId) ?? 0));
      // The shown GIF fetches first: it is the one rendered on every
      // reply, so it heals before newer archive cards.
      const needsFetch = [
        ...fetchCandidates.filter((item) =>
          item.kind === "gif" && item.messageId === viewState.gifMessageId),
        ...fetchCandidates.filter((item) =>
          !(item.kind === "gif" && item.messageId === viewState.gifMessageId)),
      ].slice(0, MAX_FETCH_PER_LOAD);
      // Candidates past the cap are deferred, not broken: they render
      // an honest placeholder below and heal on a later visit.
      const fetchedIds = new Set(needsFetch.map((item) => item.messageId));
      const deferred = new Set(fetchCandidates
        .filter((item) => !fetchedIds.has(item.messageId))
        .map((item) => item.messageId));
      for (const item of needsFetch) {
        if (!botToken) { resolved.set(item.messageId, { src: item.url, status: 0 }); continue; }
        let result = await fetchAttachmentUrlResult(
          botToken, item.channelId ?? payload.c, item.messageId, fetchImpl)
          .catch((): { url?: string; status: number; retryAfterMs?: number } => ({ status: 0 }));
        if (!result.url && result.status === 404 && item.attachmentId) {
          const found = await findMessageByAttachmentId(
            botToken, item.channelId ?? payload.c, item.attachmentId, fetchImpl, 5)
            .catch(() => undefined);
          if (found?.messageId && found.url) {
            item.messageId = found.messageId;
            item.url = found.url;
            urlsRefreshed = true;
            result = { url: found.url, status: 200 };
          }
        }
        if (!result.url && result.status !== 404) {
          this.fetchFailures.set(item.messageId,
            Date.now() + Math.max(60_000, result.retryAfterMs ?? 0));
          console.warn(`[dm-gallery] item fetch status=${result.status}`
            + `${result.retryAfterMs ? ` retry_after=${(result.retryAfterMs / 1000).toFixed(2)}s` : ""}`
            + ` message=${item.messageId} scope=${scope}`);
        } else {
          this.fetchFailures.delete(item.messageId);
        }
        if (result.url && result.url !== item.url) {
          item.url = result.url; // persist refreshed signed CDN URL below
          urlsRefreshed = true;
        }
        resolved.set(item.messageId, {
          // No fresh URL obtained: placeholder, never the dead stored
          // URL as a broken <img>. A 200 with no attachment URL means
          // the message exists but the attachment is gone, so it reads
          // as deleted (404), not rate-limited.
          src: result.url ?? (cdnUrlFresh(item.url, nowMs) ? item.url : undefined),
          status: result.url ? 200
            : result.status === 200 ? 404 : result.status,
          ...(result.retryAfterMs ? { retryAfterMs: result.retryAfterMs } : {}),
        });
      }
      for (const item of items) {
        const { src, status: fetchStatus, retryAfterMs } = resolved.get(item.messageId)
          ?? (cdnUrlFresh(item.url, nowMs)
            ? { src: item.url, status: 200, retryAfterMs: undefined }
            : { src: undefined, status: 429, retryAfterMs: undefined });
        const isDeferred = deferred.has(item.messageId);
        const isShown = item.kind === "gif" && viewState.gifMessageId === item.messageId && viewState.gifEnabled;
        const caption = item.kind === "gif"
          ? (isShown ? "🎞️ Shown special GIF" : "Archived GIF")
          : esc(item.prompt ?? (item.kind === "video" ? "Generated video" : "Generated image"));
        const setForm = item.kind === "gif" && !isShown
          ? `<form method="post" action="${galleryPath}?k=${encodeURIComponent(token)}"><input type="hidden" name="item" value="${esc(item.id)}"><input type="hidden" name="msg" value="${esc(item.messageId)}"><button type="submit">Set as shown GIF</button></form>`
          : "";
        const deleteForm = `<form method="post" action="${galleryPath}?k=${encodeURIComponent(token)}" onsubmit="return confirm('Delete this ${item.kind} from the gallery?')"><input type="hidden" name="item" value="${esc(item.id)}"><input type="hidden" name="msg" value="${esc(item.messageId)}"><input type="hidden" name="action" value="delete"><button type="submit">🗑️ Delete</button></form>`;
        // No silent skips, and honest about WHY: 404 = deleted in
        // Discord (delete the card); anything else = Discord busy /
        // rate-limited (refresh in a bit, the item is still saved).
        const media = isDeferred && !src
          ? `<div class="missing">⏳ This ${item.kind} is saved — its link expired and refreshes on the next visit.</div>`
          : !src
          ? fetchStatus === 404
            ? `<div class="missing">⚠️ This ${item.kind} was deleted from Discord — delete this card to clear it.</div>`
            : `<div class="missing">⏳ Discord is rate-limiting this channel right now — this ${item.kind} is saved${retryAfterMs ? `, retry in ~${Math.max(1, Math.ceil(retryAfterMs / 1000))}s` : ", refresh in a minute"}. No paste needed; it heals itself.</div>`
          : item.kind === "video"
            ? `<video src="${esc(src)}" controls preload="metadata" playsinline></video>`
            : `<img src="${esc(src)}" alt="${caption}" loading="lazy">`;
        // Paste fallback on broken cards: 📋 + text field accepting a
        // Discord CDN URL or message ID to restore this item (and,
        // for GIFs, optionally re-select it as shown).
        const pasteForm = !src && !isDeferred
          ? `<form method="post" action="${galleryPath}?k=${encodeURIComponent(token)}"><input type="hidden" name="action" value="restore"><input type="hidden" name="msg" value="${esc(item.messageId)}"><input type="text" name="paste" placeholder="📋 Paste CDN URL / message link / ID" style="width:100%;box-sizing:border-box;margin:6px 0;padding:10px;border-radius:10px;border:1px solid #475569;background:#0f172a;color:#fff">${item.kind === "gif" ? `<label style="display:block;margin:4px 0"><input type="checkbox" name="set" value="1" checked> Set as shown GIF</label>` : ""}<button type="submit">📋 Restore</button></form>`
          : "";
        cards.push(`<figure>${media}<figcaption>${caption}${item.provider ? ` · ${esc(item.provider)}` : ""}</figcaption>${setForm}${deleteForm}${pasteForm}</figure>`);
      }
      if (recovered > 0 || urlsRefreshed || (scanDue && recoveryChannels.length > 0)) {
        // Patch-save only what this load changed (gallery index +
        // scan stamp): a whole-record save here could overwrite a
        // Set-GIF selection made while the page was rendering.
        await savePrivateDmStatePatch(store, {
          gallery: items,
          // Explicit tombstone list: recovery un-tombstones the
          // items it re-archived, and that must survive the union
          // merge in patch-save or they vanish again on save.
          galleryDeleted: viewState.galleryDeleted ?? [],
          ...(viewState.galleryScanAt ? { galleryScanAt: viewState.galleryScanAt } : {}),
        }, scope).catch(() => undefined);
      }
      // Slideshow (existing auto-advance + Prev/Next; MT 2026-12-22
      // added fullscreen + settable interval, default 5 minutes so
      // it does not fly through a small gallery). Cycles EVERY
      // gallery item in grid order, videos included (muted, looping
      // until the interval moves on). Interval choice persists in
      // localStorage on that device. Fullscreen uses the real
      // Fullscreen API where available and falls back to a fixed
      // full-viewport overlay (iPhone Safari has no element
      // fullscreen), so the button always does something visible.
      const body = cards.length
        ? `<div class="slideshow" id="slideshow"><img id="slide" alt="Gallery slideshow"><video id="slideVideo" controls muted loop playsinline style="display:none"></video><div class="slide-controls"><button type="button" id="prev">‹ Prev</button><span id="pos"></span><button type="button" id="next">Next ›</button><button type="button" id="playpause">⏸ Pause</button><button type="button" id="fullscreen">⛶ Fullscreen</button><label>Every <select id="interval"><option value="10">10 seconds</option><option value="30">30 seconds</option><option value="60">1 minute</option><option value="120">2 minutes</option><option value="300" selected>5 minutes</option><option value="600">10 minutes</option><option value="900">15 minutes</option></select></label></div></div><div class="grid">${cards.join("")}</div><script>(function(){var media=[].slice.call(document.querySelectorAll('.grid img,.grid video')).map(function(el){return{src:el.src,video:el.tagName==='VIDEO'}});var at=0,timer=null,playing=true;var box=document.getElementById('slideshow'),slide=document.getElementById('slide'),vid=document.getElementById('slideVideo'),pos=document.getElementById('pos'),sel=document.getElementById('interval'),pp=document.getElementById('playpause');var saved=0;try{saved=parseInt(localStorage.getItem('spmt-gallery-slideshow-seconds')||'',10)}catch(e){}if([10,30,60,120,300,600,900].indexOf(saved)>=0)sel.value=String(saved);function seconds(){return parseInt(sel.value,10)||300}function show(n){if(!media.length)return;at=(n+media.length)%media.length;var m=media[at];if(m.video){slide.style.display='none';vid.style.display='';if(vid.getAttribute('src')!==m.src)vid.src=m.src;if(playing){var pr=vid.play();if(pr&&pr.catch)pr.catch(function(){})}}else{vid.pause();vid.style.display='none';slide.style.display='';slide.src=m.src}pos.textContent=(at+1)+' / '+media.length}function auto(){clearInterval(timer);timer=null;if(playing&&media.length>1)timer=setInterval(function(){show(at+1)},seconds()*1000)}document.getElementById('prev').onclick=function(){show(at-1);auto()};document.getElementById('next').onclick=function(){show(at+1);auto()};pp.onclick=function(){playing=!playing;pp.textContent=playing?'⏸ Pause':'▶ Play';if(!playing)vid.pause();else show(at);auto()};sel.onchange=function(){try{localStorage.setItem('spmt-gallery-slideshow-seconds',sel.value)}catch(e){}auto()};document.getElementById('fullscreen').onclick=function(){if(!playing){playing=true;pp.textContent='⏸ Pause';show(at);auto()}if(document.fullscreenElement){document.exitFullscreen()}else if(box.requestFullscreen){var r=box.requestFullscreen();if(r&&r.catch)r.catch(function(){box.classList.add('slideshow-fs')})}else{box.classList.toggle('slideshow-fs')}try{if(navigator.wakeLock)navigator.wakeLock.request('screen').catch(function(){})}catch(e){}};document.addEventListener('keydown',function(e){if(e.key==='ArrowRight'){show(at+1);auto()}else if(e.key==='ArrowLeft'){show(at-1);auto()}else if(e.key==='Escape')box.classList.remove('slideshow-fs')});show(0);auto()})();</script>`
        : `<p>Nothing here yet. Send <code>!img a red heeler chasing a frisbee</code>${scope === "public" ? " in a public channel" : " in your DMs"} to generate the first image${scope === "public" ? "" : ", or send Athena a video/GIF and it will be archived here"}</p>`;
      const recoveredNote = recovered > 0
        ? `<p>♻️ Recovered ${recovered} item${recovered === 1 ? "" : "s"} from Discord history that ${recovered === 1 ? "was" : "were"} missing from the gallery index.</p>`
        : "";
      const pasteRestore = `<form method="post" action="${galleryPath}?k=${encodeURIComponent(token)}" style="margin:0 0 20px;padding:14px;border:1px dashed #475569;border-radius:16px"><input type="hidden" name="action" value="restore"><label style="display:block;margin-bottom:8px">📋 Restore a lost item — paste its Discord CDN URL, message link, or message ID</label><input type="text" name="paste" placeholder="https://cdn.discordapp.com/attachments/… or message ID" style="width:100%;box-sizing:border-box;margin-bottom:8px;padding:12px;border-radius:10px;border:1px solid #475569;background:#0f172a;color:#fff"><label style="display:block;margin-bottom:8px"><input type="checkbox" name="set" value="1" checked> If it's a GIF, set as shown GIF</label><button type="submit">📋 Restore item</button></form>`;
      return sendHtml(response, 200, this.page(
        scope === "public" ? "Public !img gallery" : "Your !img gallery",
        recoveredNote + pasteRestore + body,
        this.galleryNav(scope, payload.c, secret, token)));
    } catch (error) {
      console.error("[dm-gallery] request failed:", error instanceof Error ? error.message : "unknown error");
      return sendHtml(response, 502, this.page("Something went wrong", "<p>Nothing was changed. Try again in a moment.</p>"));
    }
  }

  /** Public/private toggle at the top (MT 2026-12-21). Private ->
   *  public is safe to mint; public -> private is LOCKED, because the
   *  public link is posted in-channel and anyone seeing it could open
   *  the private gallery. */
  private galleryNav(scope: DiscordEmbedScope, channelId: string, secret: string, token: string): string {
    const privateBtn = scope === "private"
      ? `<span class="nav-on">🔒 Private gallery</span>`
      : `<span class="nav-locked" title="Send !img in your DMs for your private link">🔒 Private gallery (locked — send <code>!img</code> in DM)</span>`;
    const publicBtn = scope === "public"
      ? `<span class="nav-on">🌐 Public gallery</span>`
      : `<a class="nav-btn" href="${PUBLIC_DISCORD_GALLERY_PATH}?k=${encodeURIComponent(signDmGalleryToken(PUBLIC_GALLERY_SENTINEL_CHANNEL, secret, Date.now(), "public"))}">🌐 Public gallery</a>`;
    void token; void channelId;
    return `<nav class="gallery-nav">${privateBtn}${publicBtn}</nav>`;
  }

  private page(title: string, inner: string, nav = ""): string {
    return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><meta name="referrer" content="no-referrer"><title>${esc(title)}</title><style>body{margin:0;background:#070b16;color:#eef2ff;font-family:system-ui,sans-serif}main{width:min(960px,94vw);margin:0 auto;padding:24px 0 48px}h1{font-size:28px}p{color:#cbd5e1;line-height:1.5}code{background:#1e293b;padding:2px 6px;border-radius:6px}a{color:#a5b4fc}.gallery-nav{display:flex;gap:10px;flex-wrap:wrap;margin:0 0 20px}.gallery-nav .nav-btn,.gallery-nav .nav-on,.gallery-nav .nav-locked{display:inline-flex;align-items:center;min-height:44px;padding:8px 16px;border:1px solid #64748b;border-radius:12px;font-weight:700;text-decoration:none}.gallery-nav .nav-on{background:#312e81;color:#fff}.gallery-nav .nav-locked{color:#94a3b8;border-style:dashed}.slideshow{text-align:center;margin-bottom:20px}.slideshow img,.slideshow video{max-width:100%;max-height:60vh;object-fit:contain;border-radius:16px;background:#000}.slideshow .slide-controls{display:flex;gap:12px;justify-content:center;align-items:center;margin-top:8px;flex-wrap:wrap}.slideshow select{min-height:44px;padding:8px;border:1px solid #64748b;border-radius:12px;background:#1e293b;color:#fff;font:inherit;font-weight:700}.slideshow:fullscreen{background:#000;display:flex;flex-direction:column;justify-content:center;padding:12px;box-sizing:border-box}.slideshow:fullscreen img,.slideshow:fullscreen video{width:100%;max-height:calc(100vh - 100px);border-radius:0}.slideshow-fs{position:fixed;inset:0;z-index:9999;background:#000;display:flex;flex-direction:column;justify-content:center;padding:12px;box-sizing:border-box;margin:0}.slideshow-fs img,.slideshow-fs video{width:100%;max-height:calc(100vh - 100px);border-radius:0}.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(200px,1fr));gap:14px}figure{margin:0;padding:10px;border:1px solid #334155;border-radius:16px;background:#111827}figure img,figure video{width:100%;height:180px;object-fit:contain;border-radius:10px;background:#000}figure .missing{display:grid;place-items:center;height:180px;border-radius:10px;background:#000;color:#94a3b8;text-align:center;padding:12px;box-sizing:border-box}figure form{display:inline-block;margin:4px 6px 0 0}figcaption{color:#cbd5e1;font-size:13px;margin:8px 0;overflow-wrap:anywhere}button{min-height:44px;padding:8px 16px;border:1px solid #64748b;border-radius:12px;background:#1e293b;color:#fff;font:inherit;font-weight:700;cursor:pointer}</style></head><body><main><h1>${esc(title)}</h1>${nav}${inner}</main></body></html>`;
  }
}
