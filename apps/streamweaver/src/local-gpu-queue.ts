// Local-GPU DM queue (MT 2026-12-22): `!local <prompt>` in DM queues a
// Wan text-to-video job for MT's own PC browser worker page
// (/local-gpu). The page polls claim/complete with the EXISTING signed
// capability family (same secret as gallery/control links, scope-bound
// "local-gpu", channel-bound, expiring) — no new token, no new secret
// name (MT held off on SPMT_LOCAL_WORKER_TOKEN; this needs none).
// Generation runs on MT's GPU via Diffusers.js/WebGPU; the finished
// clip uploads here, posts back into the DM as the Athena embed, and
// archives into the private gallery like !vid. Private DM only:
// public channels never enqueue, and adult prompts stay on MT's own
// machine until the result posts to his private DM.
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  buildPersonaEmbed, loadPrivateDmDevStore, loadPrivateDmState,
  resolvePrivateDmControlSecret, savePrivateDmStatePatch,
  type DevStoreLike, type LocalGpuJob,
} from "./private-dm-controls.js";
import { archiveDmGalleryItem, dmGalleryUrl } from "./dm-image-gallery.js";

export const LOCAL_GPU_CLAIM_PATH = "/api/local-gpu/claim";
export const LOCAL_GPU_COMPLETE_PATH = "/api/local-gpu/complete";
export const LOCAL_GPU_FAIL_PATH = "/api/local-gpu/fail";
export const LOCAL_GPU_HEARTBEAT_PATH = "/api/local-gpu/heartbeat";
const TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_CLIP_BYTES = Math.floor(19.5 * 1024 * 1024);
const CLAIM_STALE_MS = 30 * 60_000;
/** Worker page polls claim every ~5s; seen within this window = online. */
export const LOCAL_WORKER_ONLINE_MS = 90_000;
/** Heartbeat writes are throttled so 5s polling doesn't hammer the
 *  dev-store (Discord messages) — one write per 30s is plenty. */
const HEARTBEAT_WRITE_MS = 30_000;

export function localWorkerOnline(
  state: { localWorkerSeenAt?: number } | undefined, nowMs: number = Date.now(),
): boolean {
  return Boolean(state?.localWorkerSeenAt)
    && nowMs - (state!.localWorkerSeenAt as number) <= LOCAL_WORKER_ONLINE_MS;
}

/**
 * !vid routing (MT 2026-12-22): private prompt-only !vid goes to MT's
 * PC browser worker FIRST while its heartbeat is fresh (no ZeroGPU
 * quota, adult prompts never leave his machine). Worker offline no
 * longer burns HF ZeroGPU — MT got one nightmare clip then ~24h of
 * cooldown and called it unworkable — it falls to the server GIF
 * lane on Node 2 (dm-gif-lane.ts), which phone users can actually
 * use. HF stays for !mimic (real motion transfer, explicit quota)
 * and public never touches MT's PC queue.
 */
export type VidRoute = "local-first" | "hf" | "local-queue" | "server-gif";
export function decideVidRoute(input: {
  scope: "private" | "public";
  kind: "vid" | "mimic";
  hasImage: boolean;
  hasPrompt: boolean;
  workerOnline: boolean;
  hfConfigured: boolean;
}): VidRoute {
  const localEligible = input.scope === "private" && input.kind === "vid"
    && !input.hasImage && input.hasPrompt;
  if (!localEligible) return "hf";
  if (input.workerOnline) return "local-first";
  return "server-gif";
}

/** `!local <prompt>` queues browser-GPU video; `!local` alone = link. */
export function parseLocalCommand(text: string): { prompt: string } | undefined {
  const match = /^!local(?:\s+([\s\S]*))?$/i.exec(text.trim());
  if (!match) return undefined;
  return { prompt: (match[1] ?? "").trim().slice(0, 2000) };
}

interface LocalGpuPayload { v: 1; c: string; e: number; s: "local-gpu" }

export function signLocalGpuToken(channelId: string, secret: string, nowMs: number = Date.now()): string {
  if (!secret) throw new Error("local GPU capability secret is not configured");
  const payload: LocalGpuPayload = { v: 1, c: channelId, e: nowMs + TOKEN_TTL_MS, s: "local-gpu" };
  const body = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  return `${body}.${createHmac("sha256", secret).update(body).digest("base64url")}`;
}

export function verifyLocalGpuToken(token: string, secret: string, nowMs: number = Date.now()): LocalGpuPayload | undefined {
  if (!secret || !token || token.length > 1024) return undefined;
  const dot = token.lastIndexOf(".");
  if (dot <= 0) return undefined;
  const body = token.slice(0, dot);
  const given = Buffer.from(token.slice(dot + 1));
  const wanted = Buffer.from(createHmac("sha256", secret).update(body).digest("base64url"));
  if (given.length !== wanted.length || !timingSafeEqual(given, wanted)) return undefined;
  let payload: LocalGpuPayload;
  try { payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as LocalGpuPayload; }
  catch { return undefined; }
  if (payload.v !== 1 || payload.s !== "local-gpu") return undefined;
  if (!/^\d{5,30}$/.test(payload.c ?? "")) return undefined;
  if (!Number.isFinite(payload.e) || payload.e <= nowMs) return undefined;
  return payload;
}

export function localGpuWorkerUrl(baseUrl: string, channelId: string, secret: string): string {
  return `${baseUrl.replace(/\/$/, "")}/local-gpu?auto=1&k=${encodeURIComponent(signLocalGpuToken(channelId, secret))}`;
}

export function enqueueLocalGpuJob(
  jobs: LocalGpuJob[] | undefined,
  input: { prompt: string; channelId: string; adultMode?: boolean;
    source?: LocalGpuJob["source"] },
  nowMs: number = Date.now(),
): { jobs: LocalGpuJob[]; job: LocalGpuJob } {
  const job: LocalGpuJob = {
    id: randomUUID(), prompt: input.prompt.slice(0, 2000), status: "queued",
    createdAt: nowMs, channelId: input.channelId,
    ...(input.adultMode ? { adultMode: true } : {}),
    ...(input.source ? { source: input.source } : {}),
  };
  // Keep queued/claimed plus the newest finished for status honesty.
  const kept = [...(jobs ?? []), job]
    .sort((a, b) => b.createdAt - a.createdAt).slice(0, 20);
  return { jobs: kept, job };
}

function sendJson(response: ServerResponse, status: number, body: unknown): boolean {
  response.statusCode = status;
  response.setHeader("content-type", "application/json");
  response.setHeader("cache-control", "no-store, max-age=0");
  response.setHeader("referrer-policy", "no-referrer");
  response.setHeader("x-content-type-options", "nosniff");
  response.end(JSON.stringify(body));
  return true;
}

export interface LocalGpuQueueWebOptions {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  devStore?: DevStoreLike;
}

/**
 * Worker endpoints for the /local-gpu page. Every call carries the
 * signed capability (`?k=`); the token's channel is the only DM ever
 * posted to, and it must match the configured DM channel when set.
 */
export class LocalGpuQueueWeb {
  constructor(private readonly options: LocalGpuQueueWebOptions = {}) {}

  async handle(request: IncomingMessage, response: ServerResponse, url: URL): Promise<boolean> {
    if (![LOCAL_GPU_CLAIM_PATH, LOCAL_GPU_COMPLETE_PATH, LOCAL_GPU_FAIL_PATH, LOCAL_GPU_HEARTBEAT_PATH].includes(url.pathname)) {
      return false;
    }
    const env = this.options.env ?? process.env;
    const secret = resolvePrivateDmControlSecret(env);
    const payload = verifyLocalGpuToken(url.searchParams.get("k") ?? "", secret);
    if (!payload) return sendJson(response, 403, { error: "link expired — send !local in DM for a fresh worker link" });
    const expectedChannel = env.DEV_STORE_CHANNEL_ID?.trim();
    if (expectedChannel && payload.c !== expectedChannel) {
      return sendJson(response, 403, { error: "wrong channel" });
    }
    if (request.method !== "POST") return sendJson(response, 405, { error: "POST only" });
    const store = this.options.devStore ?? await loadPrivateDmDevStore();
    if (!store) return sendJson(response, 503, { error: "dev-store unavailable" });
    const fetchImpl = this.options.fetchImpl ?? fetch;
    try {
      if (url.pathname === LOCAL_GPU_HEARTBEAT_PATH) {
        // Render-time heartbeat (MT 2026-12-22): a long render must not
        // look offline to !vid routing. Never claims a job.
        for await (const chunk of request) { void chunk; }
        const state = await loadPrivateDmState(store, "private");
        const nowMs = Date.now();
        if (nowMs - (state.localWorkerSeenAt ?? 0) >= HEARTBEAT_WRITE_MS) {
          await savePrivateDmStatePatch(store, { localWorkerSeenAt: nowMs }, "private")
            .catch(() => undefined);
        }
        const queued = (state.localJobs ?? [])
          .filter((entry) => entry.channelId === payload.c && entry.status === "queued").length;
        return sendJson(response, 200, { ok: true, queued });
      }
      if (url.pathname === LOCAL_GPU_CLAIM_PATH) {
        for await (const chunk of request) { void chunk; }
        const state = await loadPrivateDmState(store, "private");
        const nowMs = Date.now();
        // Oldest queued first; a claim older than 30min is presumed
        // abandoned (tab closed mid-render) and requeues.
        const job = [...(state.localJobs ?? [])]
          .filter((entry) => entry.channelId === payload.c)
          .filter((entry) => entry.status === "queued"
            || (entry.status === "claimed" && nowMs - (entry.claimedAt ?? 0) > CLAIM_STALE_MS))
          .sort((a, b) => a.createdAt - b.createdAt)[0];
        if (!job) {
          // Heartbeat: this poll IS the worker-online signal !vid
          // routing reads. Throttled write, never per-poll.
          if (nowMs - (state.localWorkerSeenAt ?? 0) >= HEARTBEAT_WRITE_MS) {
            await savePrivateDmStatePatch(store, { localWorkerSeenAt: nowMs }, "private")
              .catch(() => undefined);
          }
          const queued = (state.localJobs ?? [])
            .filter((entry) => entry.channelId === payload.c && entry.status === "queued").length;
          return sendJson(response, 200, { job: null, queued });
        }
        const jobs = (state.localJobs ?? []).map((entry) =>
          entry.id === job.id ? { ...entry, status: "claimed" as const, claimedAt: nowMs } : entry);
        await savePrivateDmStatePatch(store,
          { localJobs: jobs, localWorkerSeenAt: nowMs }, "private");
        console.info(`[local-gpu] job claimed id=${job.id}`);
        const botToken = env.DISCORD_BOT_TOKEN?.trim() ?? "";
        if (botToken) {
          await this.postEmbed(fetchImpl, botToken, payload.c,
            `🎬 Rendering on your PC GPU now: ${job.prompt.slice(0, 300)}\n`
            + "The worker window shows progress and closes itself when the queue is done. "
            + "I'll post the clip here + gallery when it lands.");
        }
        return sendJson(response, 200, {
          job: { id: job.id, prompt: job.prompt, adultMode: Boolean(job.adultMode) },
        });
      }
      const jobId = url.searchParams.get("job") ?? "";
      const state = await loadPrivateDmState(store, "private");
      const job = (state.localJobs ?? []).find((entry) => entry.id === jobId && entry.channelId === payload.c);
      if (!job || job.status === "done") {
        for await (const chunk of request) { void chunk; }
        return sendJson(response, 404, { error: "job not found or already done" });
      }
      const botToken = env.DISCORD_BOT_TOKEN?.trim() ?? "";
      if (url.pathname === LOCAL_GPU_FAIL_PATH) {
        let body = "";
        for await (const chunk of request) { body += chunk; if (body.length > 4096) break; }
        let reason = "the browser worker reported a failure";
        try {
          const parsed = JSON.parse(body) as { reason?: unknown };
          if (typeof parsed.reason === "string" && parsed.reason) {
            reason = parsed.reason.replace(/[\u0000-\u001f`<>]/g, " ").slice(0, 200);
          }
        } catch { /* keep default */ }
        const jobs = (state.localJobs ?? []).map((entry) =>
          entry.id === job.id ? { ...entry, status: "failed" as const } : entry);
        await savePrivateDmStatePatch(store, { localJobs: jobs }, "private");
        if (botToken) {
          await this.postEmbed(fetchImpl, botToken, payload.c,
            `🎬 Local GPU job failed on your PC: ${reason}. Prompt was: ${job.prompt.slice(0, 300)}`);
        }
        return sendJson(response, 200, { ok: true });
      }
      // Complete: raw MP4/WebM bytes from the browser worker.
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of request) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
        size += buf.length;
        if (size > MAX_CLIP_BYTES) return sendJson(response, 413, { error: "clip over 19.5 MiB" });
        chunks.push(buf);
      }
      const bytes = Buffer.concat(chunks);
      if (bytes.length < 1000) return sendJson(response, 400, { error: "clip too small to be a video" });
      if (!botToken) return sendJson(response, 503, { error: "bot token not provisioned" });
      const contentType = (request.headers["content-type"] ?? "video/mp4").split(";")[0]!.trim();
      const extension = contentType === "video/webm" ? "webm" : "mp4";
      const galleryLink = dmGalleryUrl(
        env.DISCORD_DM_CONTROL_BASE_URL?.trim() || "https://apollo-node-2.hostless.app",
        payload.c, secret, "private");
      const embedText = [
        `🎬 ${job.prompt.slice(0, 500)}`,
        "Generated on your PC GPU (local Wan 2.1, no quota).",
        `Gallery: ${galleryLink}`,
      ].join("\n\n");
      const posted = await this.postClip(fetchImpl, botToken, payload.c, bytes,
        contentType, `generated.${extension}`, embedText);
      if (!posted) return sendJson(response, 502, { error: "Discord refused the clip upload" });
      const fresh = await loadPrivateDmState(store, "private");
      const archived = archiveDmGalleryItem(fresh, {
        kind: "video", messageId: posted.id, channelId: payload.c,
        prompt: job.prompt.slice(0, 500), provider: "local-gpu/wan2.1-browser",
        ...(posted.url ? { url: posted.url } : {}),
      });
      const jobs = (archived.localJobs ?? []).map((entry) =>
        entry.id === job.id ? { ...entry, status: "done" as const } : entry);
      await savePrivateDmStatePatch(store, {
        ...(archived.gallery ? { gallery: archived.gallery } : {}), localJobs: jobs,
      }, "private");
      console.info(`[local-gpu] job done id=${job.id} bytes=${bytes.length} message=${posted.id}`);
      return sendJson(response, 200, { ok: true, messageId: posted.id });
    } catch (error) {
      console.error("[local-gpu] request failed:", error instanceof Error ? error.message : "unknown error");
      return sendJson(response, 502, { error: "local GPU queue request failed" });
    }
  }

  private async postEmbed(
    fetchImpl: typeof fetch, botToken: string, channelId: string, text: string,
  ): Promise<void> {
    await fetchImpl(`https://discord.com/api/v10/channels/${channelId}/messages`, {
      method: "POST",
      headers: {
        authorization: `Bot ${botToken}`, "content-type": "application/json",
        "user-agent": "DiscordBot (https://spacemountain.live, 1.0)",
      },
      body: JSON.stringify({
        embeds: [buildPersonaEmbed(text, "local-gpu/wan2.1-browser")],
        allowed_mentions: { parse: [] },
      }),
      signal: AbortSignal.timeout(30_000),
    }).catch(() => undefined);
  }

  private async postClip(
    fetchImpl: typeof fetch, botToken: string, channelId: string,
    bytes: Buffer, contentType: string, filename: string, embedText: string,
  ): Promise<{ id: string; url?: string } | undefined> {
    const form = new FormData();
    form.append("payload_json", JSON.stringify({
      embeds: [buildPersonaEmbed(embedText, "local-gpu/wan2.1-browser")],
      attachments: [{ id: 0, filename }],
      allowed_mentions: { parse: [] },
    }));
    form.append("files[0]", new Blob([Uint8Array.from(bytes)], { type: contentType }), filename);
    const response = await fetchImpl(`https://discord.com/api/v10/channels/${channelId}/messages`, {
      method: "POST",
      headers: {
        authorization: `Bot ${botToken}`,
        "user-agent": "DiscordBot (https://spacemountain.live, 1.0)",
      },
      body: form, signal: AbortSignal.timeout(60_000),
    }).catch(() => undefined);
    if (!response?.ok) return undefined;
    const body = await response.json().catch(() => null) as
      { id?: unknown; attachments?: Array<{ url?: unknown }> } | null;
    if (typeof body?.id !== "string") return undefined;
    const url = body.attachments?.[0]?.url;
    return { id: body.id, ...(typeof url === "string" ? { url } : {}) };
  }
}
