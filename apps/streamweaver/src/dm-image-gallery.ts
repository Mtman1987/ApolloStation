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
  fetchGifAttachmentUrl, loadPrivateDmDevStore, loadPrivateDmState,
  resolvePrivateDmControlSecret, savePrivateDmState,
  type DevStoreLike, type PrivateDmState,
} from "./private-dm-controls.js";

export const PRIVATE_DM_GALLERY_PATH = "/api/private-chat/gallery";
const TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const DM_GALLERY_MAX_ITEMS = 60;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

export interface DmGalleryItem {
  id: string;
  kind: "image" | "gif";
  /** Discord message holding the attachment in the DM channel. */
  messageId: string;
  /** Last known attachment URL; refreshed from Discord when serving. */
  url?: string;
  prompt?: string;
  provider?: string;
  createdAt: string;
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
    if (record.kind !== "image" && record.kind !== "gif") continue;
    if (typeof record.messageId !== "string" || !/^\d{5,30}$/.test(record.messageId)) continue;
    items.push({
      id: record.id,
      kind: record.kind,
      messageId: record.messageId,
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
  const gallery = [entry, ...(state.gallery ?? []).filter((existing) => existing.messageId !== entry.messageId)]
    .slice(0, DM_GALLERY_MAX_ITEMS);
  return { ...state, gallery };
}

// --- signed gallery link (same secret family as the control strip) ---

interface GalleryPayload { v: 1; c: string; e: number; s: "gallery" }

export function signDmGalleryToken(channelId: string, secret: string, nowMs: number = Date.now()): string {
  if (!secret) throw new Error("private DM gallery secret is not configured");
  const payload: GalleryPayload = { v: 1, c: channelId, e: nowMs + TOKEN_TTL_MS, s: "gallery" };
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
  if (payload.v !== 1 || payload.s !== "gallery") return undefined;
  if (!/^\d{5,30}$/.test(payload.c ?? "")) return undefined;
  if (!Number.isFinite(payload.e) || payload.e <= nowMs) return undefined;
  return payload;
}

export function dmGalleryUrl(baseUrl: string, channelId: string, secret: string): string {
  return `${baseUrl.replace(/\/$/, "")}${PRIVATE_DM_GALLERY_PATH}?k=${encodeURIComponent(signDmGalleryToken(channelId, secret))}`;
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

// NSFW-capable image models with live workers (checked 2026-12-21);
// adult requests naming them land on workers that actually accept nsfw.
const HORDE_ADULT_MODELS = [
  "WAI-NSFW-illustrious-SDXL", "AbsoluteReality", "Deliberate",
  "ICBINP - I Can't Believe It's Not Photography", "AbyssOrangeMix-AfterDark",
];

async function aiHordeImageAttempt(
  prompt: string, adultMode: boolean, headers: Record<string, string>,
  fetchImpl: typeof fetch,
  rung: { size: number; steps: number; models: string[]; budgetMs: number },
): Promise<DmGeneratedImage> {
  const submit = await fetchImpl("https://aihorde.net/api/v2/generate/async", {
    method: "POST",
    headers,
    body: JSON.stringify({
      prompt: prompt.slice(0, 1000),
      params: {
        width: rung.size, height: rung.size, steps: rung.steps, n: 1,
        cfg_scale: 7, sampler_name: "k_euler_a",
        seed: String(Math.floor(Math.random() * 2_000_000_000)),
      },
      ...(rung.models.length ? { models: rung.models } : {}),
      nsfw: adultMode,
      censor_nsfw: !adultMode,
      trusted_workers: false,
      slow_workers: true,
      allow_downgrade: true,
      replacement_filter: true,
      r2: true,
      shared: false,
    }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!submit.ok) {
    const detail = await submit.text().catch(() => "");
    let message = detail.slice(0, 200);
    try { message = String((JSON.parse(detail) as { message?: string }).message ?? message); } catch { /* keep raw */ }
    throw new Error(`ai-horde HTTP ${submit.status}${message ? `: ${message}` : ""}`);
  }
  const submitted = await submit.json() as { id?: string };
  if (!submitted.id) throw new Error("ai-horde returned no job id");
  const cancel = () => fetchImpl(`https://aihorde.net/api/v2/generate/status/${submitted.id}`, {
    method: "DELETE", headers, signal: AbortSignal.timeout(15_000),
  }).catch(() => undefined);
  const deadline = Date.now() + rung.budgetMs;
  try {
    let firstPoll = true;
    while (Date.now() < deadline) {
      if (!firstPoll) await new Promise((resolve) => setTimeout(resolve, 4_000));
      firstPoll = false;
      // Light /check poll; /status (full generations) only once done.
      const check = await fetchImpl(`https://aihorde.net/api/v2/generate/check/${submitted.id}`, {
        headers, signal: AbortSignal.timeout(30_000),
      });
      if (!check.ok) continue;
      const state = await check.json() as {
        done?: boolean; faulted?: boolean; is_possible?: boolean;
        wait_time?: number; processing?: number; queue_position?: number;
      };
      if (state.faulted) throw new Error("ai-horde job faulted");
      if (state.is_possible === false) throw new Error("ai-horde: no worker can fulfill this request");
      if (!state.done) {
        // Queue estimate beyond this rung's budget: bail to a cheaper rung
        // instead of burning the whole timeout in line.
        const remainingSec = (deadline - Date.now()) / 1000;
        if ((state.processing ?? 0) === 0 && (state.wait_time ?? 0) > remainingSec + 30) {
          throw new Error(`ai-horde queue too long (wait ~${state.wait_time}s, position ${state.queue_position ?? "?"})`);
        }
        continue;
      }
      const statusRes = await fetchImpl(`https://aihorde.net/api/v2/generate/status/${submitted.id}`, {
        headers, signal: AbortSignal.timeout(30_000),
      });
      if (!statusRes.ok) throw new Error(`ai-horde status HTTP ${statusRes.status}`);
      const status = await statusRes.json() as { generations?: Array<{ img?: string; model?: string; censored?: boolean }> };
      const generation = status.generations?.find((g) => g.img && !g.censored);
      if (!generation?.img) throw new Error("ai-horde returned no usable image (censored or empty)");
      const provider = `ai-horde${generation.model ? `/${generation.model}` : ""}`;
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
    throw new Error("ai-horde timed out (volunteer queue)");
  } catch (error) {
    await cancel();
    throw error;
  }
}

async function aiHordeImage(prompt: string, adultMode: boolean, env: NodeJS.ProcessEnv, fetchImpl: typeof fetch): Promise<DmGeneratedImage> {
  const apiKey = (env.AI_HORDE_API_KEY ?? "").trim() || "0000000000";
  const headers = { "content-type": "application/json", apikey: apiKey, "Client-Agent": "SpaceMountain:1.0:spacemountain.live" };
  // Adult lane retries cheaper/smaller rungs instead of failing once at
  // 768px/25 steps in a long NSFW queue (MT 2026-12-21). Still Horde-only.
  const rungs = adultMode
    ? [
        { size: 768, steps: 24, models: HORDE_ADULT_MODELS, budgetMs: 150_000 },
        { size: 640, steps: 18, models: HORDE_ADULT_MODELS, budgetMs: 120_000 },
        { size: 512, steps: 14, models: [] as string[], budgetMs: 120_000 },
      ]
    : [{ size: 768, steps: 25, models: [] as string[], budgetMs: 300_000 }];
  const failures: string[] = [];
  for (const rung of rungs) {
    try { return await aiHordeImageAttempt(prompt, adultMode, headers, fetchImpl, rung); }
    catch (error) { failures.push(error instanceof Error ? error.message : "unknown error"); }
  }
  throw new Error(`ai-horde failed after ${rungs.length} attempt${rungs.length === 1 ? "" : "s"}: ${failures.join("; ").slice(0, 500)}`);
}

/**
 * Generate one image on the strict-free chain. Adult Mode is Horde-only
 * (no silent downgrade to SFW providers); standard mode rotates
 * Cloudflare -> Pollinations -> Horde and only fails when all do.
 */
export async function generateDmImage(
  prompt: string,
  options: { adultMode?: boolean; env?: NodeJS.ProcessEnv; fetchImpl?: typeof fetch } = {},
): Promise<DmGeneratedImage> {
  const clean = prompt.trim();
  if (!clean) throw new Error("image prompt is empty");
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? fetch;
  if (options.adultMode) return aiHordeImage(clean, true, env, fetchImpl);
  const attempts: Array<() => Promise<DmGeneratedImage>> = [
    () => cloudflareImage(clean, env, fetchImpl),
    () => pollinationsImage(clean, fetchImpl),
    () => aiHordeImage(clean, false, env, fetchImpl),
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
export class DmImageGalleryWeb {
  constructor(private readonly options: DmImageGalleryWebOptions = {}) {}

  async handle(request: IncomingMessage, response: ServerResponse, url: URL): Promise<boolean> {
    if (url.pathname !== PRIVATE_DM_GALLERY_PATH &&
        url.pathname !== "/api/streamweaver/private-chat/gallery") return false;
    const env = this.options.env ?? process.env;
    const secret = resolvePrivateDmControlSecret(env);
    const token = url.searchParams.get("k") ?? "";
    const payload = verifyDmGalleryToken(token, secret);
    if (!payload) {
      return sendHtml(response, 403, this.page("Link expired", "<p>That gallery link is no longer valid. Send <code>!img</code> in your DMs for a fresh one.</p>"));
    }
    const expectedChannel = env.DEV_STORE_CHANNEL_ID?.trim();
    if (expectedChannel && payload.c !== expectedChannel) {
      return sendHtml(response, 403, this.page("Wrong channel", "<p>That gallery link does not belong to this DM.</p>"));
    }
    const store = this.options.devStore ?? await loadPrivateDmDevStore();
    if (!store) {
      return sendHtml(response, 503, this.page("Gallery unavailable", "<p>The dev-store is not reachable right now; nothing was changed.</p>"));
    }
    const fetchImpl = this.options.fetchImpl ?? fetch;
    const botToken = env.DISCORD_BOT_TOKEN?.trim() ?? "";
    try {
      const state = await loadPrivateDmState(store);
      if (request.method === "POST") {
        let body = "";
        for await (const chunk of request) {
          body += chunk;
          if (body.length > 4096) break;
        }
        const itemId = new URLSearchParams(body).get("item") ?? "";
        const item = (state.gallery ?? []).find((entry) => entry.id === itemId && entry.kind === "gif");
        if (!item) {
          return sendHtml(response, 404, this.page("GIF not found", "<p>That GIF is no longer in your gallery.</p>"));
        }
        const freshUrl = botToken
          ? await fetchGifAttachmentUrl(botToken, payload.c, item.messageId, fetchImpl).catch(() => undefined)
          : undefined;
        await savePrivateDmState(store, {
          ...state,
          gifMessageId: item.messageId,
          gifEnabled: true,
          ...(freshUrl ?? item.url ? { gifUrl: freshUrl ?? item.url } : {}),
        });
        return sendHtml(response, 200, this.page("Special GIF set 🎞️",
          `<p>That GIF is now your shown special GIF — it appears on Athena's next reply. Tap 🚫 on a reply to hide it.</p><p><a href="${PRIVATE_DM_GALLERY_PATH}?k=${encodeURIComponent(token)}">Back to gallery</a></p>`));
      }
      if (request.method !== "GET") {
        return sendHtml(response, 405, this.page("Method not allowed", "<p>Open the link normally from Discord.</p>"));
      }
      const items = state.gallery ?? [];
      const cards: string[] = [];
      for (const item of items) {
        const fresh = botToken
          ? await fetchGifAttachmentUrl(botToken, payload.c, item.messageId, fetchImpl).catch(() => undefined)
          : undefined;
        const src = fresh ?? item.url;
        if (!src) continue;
        const isShown = item.kind === "gif" && state.gifMessageId === item.messageId && state.gifEnabled;
        const caption = item.kind === "gif"
          ? (isShown ? "🎞️ Shown special GIF" : "Archived GIF")
          : esc(item.prompt ?? "Generated image");
        const setForm = item.kind === "gif" && !isShown
          ? `<form method="post" action="${PRIVATE_DM_GALLERY_PATH}?k=${encodeURIComponent(token)}"><input type="hidden" name="item" value="${esc(item.id)}"><button type="submit">Set as shown GIF</button></form>`
          : "";
        cards.push(`<figure><img src="${esc(src)}" alt="${caption}" loading="lazy"><figcaption>${caption}${item.provider ? ` · ${esc(item.provider)}` : ""}</figcaption>${setForm}</figure>`);
      }
      const body = cards.length
        ? `<div class="slideshow"><img id="slide" alt="Gallery slideshow"><div><button type="button" id="prev">‹ Prev</button><span id="pos"></span><button type="button" id="next">Next ›</button></div></div><div class="grid">${cards.join("")}</div><script>const imgs=[...document.querySelectorAll('.grid img')].map(i=>i.src);let at=0,timer;const slide=document.getElementById('slide'),pos=document.getElementById('pos');function show(n){at=(n+imgs.length)%imgs.length;slide.src=imgs[at];pos.textContent=(at+1)+' / '+imgs.length}function auto(){clearInterval(timer);timer=setInterval(()=>show(at+1),60000)}document.getElementById('prev').onclick=()=>{show(at-1);auto()};document.getElementById('next').onclick=()=>{show(at+1);auto()};show(0);auto();</script>`
        : "<p>Nothing here yet. Send <code>!img a red heeler chasing a frisbee</code> in your DMs to generate your first image, or send Athena a video/GIF and it will be archived here.</p>";
      return sendHtml(response, 200, this.page("Your !img gallery", body));
    } catch (error) {
      console.error("[dm-gallery] request failed:", error instanceof Error ? error.message : "unknown error");
      return sendHtml(response, 502, this.page("Something went wrong", "<p>Nothing was changed. Try again in a moment.</p>"));
    }
  }

  private page(title: string, inner: string): string {
    return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><meta name="referrer" content="no-referrer"><title>${esc(title)}</title><style>body{margin:0;background:#070b16;color:#eef2ff;font-family:system-ui,sans-serif}main{width:min(960px,94vw);margin:0 auto;padding:24px 0 48px}h1{font-size:28px}p{color:#cbd5e1;line-height:1.5}code{background:#1e293b;padding:2px 6px;border-radius:6px}a{color:#a5b4fc}.slideshow{text-align:center;margin-bottom:20px}.slideshow img{max-width:100%;max-height:60vh;object-fit:contain;border-radius:16px}.slideshow div{display:flex;gap:12px;justify-content:center;align-items:center;margin-top:8px}.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(200px,1fr));gap:14px}figure{margin:0;padding:10px;border:1px solid #334155;border-radius:16px;background:#111827}figure img{width:100%;height:180px;object-fit:contain;border-radius:10px}figcaption{color:#cbd5e1;font-size:13px;margin:8px 0;overflow-wrap:anywhere}button{min-height:44px;padding:8px 16px;border:1px solid #64748b;border-radius:12px;background:#1e293b;color:#fff;font:inherit;font-weight:700;cursor:pointer}</style></head><body><main><h1>${esc(title)}</h1>${inner}</main></body></html>`;
  }
}
