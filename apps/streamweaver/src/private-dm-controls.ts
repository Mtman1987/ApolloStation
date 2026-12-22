// Private Discord DM embed controls (restored donor design, no buttons).
//
// MT's DM replies from Athena are embeds whose last field is a control
// strip of emoji masked links: [🎞️/🚫](…/api/private-chat/control?k=…&a=g)
// [🗑️](…&a=d). Discord renders masked links inside embed fields, so the
// strip looks like buttons without any message components. Each link
// carries an HMAC-SHA256 token bound to one channel, one message, and one
// action; the footer stays plain text (footers cannot hold links).
//
// The signing secret reuses existing names only, in donor order:
// PRIVATE_DM_CONTROL_SECRET → BOT_SECRET_KEY → STREAMWEAVER_API_KEY →
// DISCORD_BOT_TOKEN. On Node 2 both chat-gateway (signs) and the
// StreamWeaver web process (verifies) inherit the same environment from
// scripts/hostless/start-node.mjs, so they resolve the same secret; in
// practice today that is DISCORD_BOT_TOKEN. No new secret is created.
//
// State (sweep cursor + special-GIF slot) lives in the Discord dev-store
// under one key, shared by chat-gateway and this web handler.
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

export const PRIVATE_DM_STATE_KEY = "discord-dm-assistant:spacemountainlive";
/** Public guild surface state: a DIFFERENT dev-store record from the
 *  private DM one, so public/private galleries, GIF slots and toggles
 *  can never read or overwrite each other (MT 2026-12-21). */
export const PUBLIC_DISCORD_STATE_KEY = "discord-public-assistant:spacemountainlive";
export type DiscordEmbedScope = "private" | "public";
export function discordEmbedStateKey(scope: DiscordEmbedScope): string {
  return scope === "public" ? PUBLIC_DISCORD_STATE_KEY : PRIVATE_DM_STATE_KEY;
}
export const PRIVATE_DM_CONTROL_PATH = "/api/private-chat/control";
export const PRIVATE_DM_DEFAULT_BASE_URL = "https://apollo-node-2.hostless.app";
const DISCORD_API = "https://discord.com/api/v10";
const TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const CONTROL_FIELD_NAME = "\u200B";

export type PrivateDmControlAction = "g" | "d" | "a" | "v" | "s";

export interface PrivateDmControlPayload {
  v: 1;
  /** Surface scope; absent = private (tokens minted before public existed). */
  /** "p" = public (slim form); "public"/"private" = legacy tokens. */
  s?: DiscordEmbedScope | "p";
  c: string; // channel id
  m: string; // bot message id
  a: PrivateDmControlAction;
  e: number; // expiry, epoch seconds (legacy tokens: epoch ms)
  g?: string; // special-GIF message id, when known
  /** Hash of trigger user's Discord username (public trash/settings
   *  confirm: only trigger user / bot owner / server admin may use
   *  them). Hashed + slim: a full username in every public token
   *  pushed the 4-link strip past Discord's 1024-char field cap and
   *  the strip PATCH 400'd — GIF toggle gone (MT 2026-12-22).
   *  Legacy tokens carry the plain username; both verify. */
  un?: string;
}

/** One !local job: DM prompt queued for MT's browser GPU worker page.
 *  The page polls with the existing signed capability link (same secret
 *  family as gallery/control tokens) — no new token or secret name. */
export interface LocalGpuJob {
  id: string;
  prompt: string;
  status: "queued" | "claimed" | "done" | "failed";
  createdAt: number;
  claimedAt?: number;
  channelId: string;
  adultMode?: boolean;
  /** How the job entered the queue: explicit !local, or !vid routed
   *  local-first / fell back after HF quota or a Space error. */
  source?: "local" | "vid-local-first" | "vid-hf-fallback";
}

export interface PrivateDmState {
  lastKnownId?: string;
  /** Last gallery recovery-scan time (epoch ms): throttles the scan so
   *  every gallery refresh does not re-page 500 DM messages and burn
   *  Discord rate-limit buckets (MT 2026-12-22 couldn't-load cards). */
  galleryScanAt?: number;
  localJobs?: LocalGpuJob[];
  /** Last claim-poll from MT's /local-gpu worker page (epoch ms).
   *  !vid routes local-first only while this heartbeat is fresh, so
   *  a closed tab never silently swallows a job HF could have run. */
  localWorkerSeenAt?: number;
  /** !img gallery index (generated images + archived GIFs); see dm-image-gallery.ts. */
  gallery?: import("./dm-image-gallery.js").DmGalleryItem[];
  /** Tombstones: messageIds deleted from the gallery. Union merges
   *  (gateway + web process save concurrently) must never resurrect
   *  a deleted item, and the recovery scan must never re-archive it. */
  galleryDeleted?: string[];
  gifEnabled: boolean;
  adultMode?: boolean;
  /** Speaker toggle (MT 2026-12-21): every bot reply also spoken as a
   *  voice note until toggled off. Separate per scope record. */
  voiceEnabled?: boolean;
  /** Public self-cleaning queue: chat embeds + voice notes delete
   *  themselves ~10min after posting; persisted so a redeploy/restart
   *  inside the window still cleans up. Archived gallery media is
   *  never queued (deleting it would break the gallery). */
  pendingDeletes?: Array<{ channelId: string; messageId: string; deleteAt: number }>;
  gifMessageId?: string;
  /** Channel holding the GIF message (public GIFs may live in another channel). */
  gifChannelId?: string;
  gifUrl?: string;
  gifSourceMessageId?: string;
  updatedAt?: string;
  /** Embed branding/settings (MT 2026-12-22 settings cog): owner +
   *  logo shown in the author line, AI idle avatar thumbnail, embed
   *  color, extra persona aliases, admin usernames for trash/settings. */
  embedSettings?: EmbedSettings;
}
export interface EmbedSettings {
  color?: number | undefined;
  ownerName?: string | undefined;
  ownerAvatarUrl?: string | undefined;
  idleAvatarUrl?: string | undefined;
  aliases?: string[] | undefined;
  adminUsernames?: string[] | undefined;
  /** Sister interests (MT 2026-12-22): topics Athena/Stella each
   *  love; a clear match hands the reply to that sister. */
  athenaInterests?: string[] | undefined;
  stellaInterests?: string[] | undefined;
  /** Avatar swap variants (MT 2026-12-22): per-sister idle avatar
   *  shown as embed thumbnail when she answers, plus an optional
   *  handoff variant shown on the puck-pass embed / handoff reply.
   *  Fallback chain: handoff variant -> sister variant ->
   *  idleAvatarUrl -> owner logo -> SPMT avatar. */
  athenaAvatarUrl?: string | undefined;
  stellaAvatarUrl?: string | undefined;
  athenaHandoffAvatarUrl?: string | undefined;
  stellaHandoffAvatarUrl?: string | undefined;
}

export interface DiscordEmbedField { name: string; value: string; inline?: boolean }
export interface DiscordEmbed {
  title?: string;
  description?: string;
  color?: number;
  author?: { name: string; icon_url?: string };
  thumbnail?: { url: string };
  footer?: { text: string; icon_url?: string };
  image?: { url: string };
  fields?: DiscordEmbedField[];
  timestamp?: string;
  [key: string]: unknown;
}

export interface DevStoreLike {
  enabled: boolean;
  load(key: string): Promise<unknown>;
  save(key: string, value: unknown): void;
  saveNow?(key: string, value: unknown): Promise<unknown>;
}

export function resolvePrivateDmControlSecret(env: NodeJS.ProcessEnv = process.env): string {
  for (const name of ["PRIVATE_DM_CONTROL_SECRET", "BOT_SECRET_KEY", "STREAMWEAVER_API_KEY", "DISCORD_BOT_TOKEN"]) {
    const value = env[name]?.trim();
    if (value) return value;
  }
  return "";
}

export function privateDmControlBaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.DISCORD_DM_CONTROL_BASE_URL?.trim();
  if (raw) {
    try {
      const url = new URL(raw);
      if (url.protocol === "https:" && !url.username && !url.password) return url.origin;
    } catch { /* fall through to default */ }
  }
  return PRIVATE_DM_DEFAULT_BASE_URL;
}

/** Normalize a typed Discord username for the cog/trash confirm:
 *  leading @, legacy #discriminator, and stray spaces never reject
 *  the owner (MT 2026-12-22: cog rejected him). */
export function normalizeConfirmUsername(value: string): string {
  return value.trim().toLowerCase().replace(/^@+/, "").replace(/#\d{1,6}$/, "").replace(/\s+/g, "");
}
/** Owner identities that may always use the cog/trash confirm. The
 *  embed ownerName is a display/Twitch name (spacemountainlive), not
 *  necessarily the Discord username MT types, so both count. This
 *  confirm is a speed bump behind a signed capability link, not auth. */
export const OWNER_CONFIRM_USERNAMES = ["spacemountainlive", "mtman1987", "mtman"] as const;
export function isOwnerAdminConfirm(
  typedRaw: string,
  settings: { ownerName?: string | undefined; adminUsernames?: string[] | undefined } | undefined,
  triggerHashOrName?: string,
): boolean {
  const typed = normalizeConfirmUsername(typedRaw);
  if (!typed) return false;
  const allowed = [...OWNER_CONFIRM_USERNAMES, settings?.ownerName ?? "spacemountainlive",
    ...(settings?.adminUsernames ?? [])].map(normalizeConfirmUsername).filter(Boolean);
  if (allowed.includes(typed)) return true;
  if (triggerHashOrName !== undefined) {
    if (normalizeConfirmUsername(triggerHashOrName) === typed) return true;
    if (triggerHashOrName === triggerUsernameHash(typed)) return true;
    // Trigger name may carry spaces (display name) while the typed
    // username does not, and vice versa.
    if (triggerHashOrName === triggerUsernameHash(typedRaw.trim().toLowerCase())) return true;
  }
  return false;
}
export function triggerUsernameHash(username: string): string {
  return createHash("sha256").update(username.trim().toLowerCase()).digest("base64url").slice(0, 12);
}

export function signPrivateDmControlToken(
  input: { channelId: string; messageId: string; action: PrivateDmControlAction; gifMessageId?: string; scope?: DiscordEmbedScope; triggerUsername?: string; triggerUsernameHash?: string },
  secret: string,
  nowMs: number = Date.now(),
): string {
  if (!secret) throw new Error("private DM control secret is not configured");
  const payload: PrivateDmControlPayload = {
    v: 1, ...(input.scope === "public" ? { s: "p" as const } : {}),
    c: input.channelId, m: input.messageId, a: input.action,
    e: Math.floor((nowMs + TOKEN_TTL_MS) / 1000),
    ...(input.gifMessageId ? { g: input.gifMessageId } : {}),
    ...(input.triggerUsernameHash ? { un: input.triggerUsernameHash }
      : input.triggerUsername ? { un: triggerUsernameHash(input.triggerUsername) } : {}),
  };
  const body = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  // 27 chars = 162 bits of HMAC: plenty, and 16 chars/token shorter
  // than the full digest — the strip has four tokens to fit in 1024.
  const signature = createHmac("sha256", secret).update(body).digest("base64url").slice(0, 27);
  return `${body}.${signature}`;
}

export function verifyPrivateDmControlToken(
  token: string,
  expectedAction: string,
  secret: string,
  nowMs: number = Date.now(),
): PrivateDmControlPayload | undefined {
  if (!secret || !token || token.length > 1024) return undefined;
  const dot = token.lastIndexOf(".");
  if (dot <= 0) return undefined;
  const body = token.slice(0, dot);
  const signature = token.slice(dot + 1);
  const expected = createHmac("sha256", secret).update(body).digest("base64url");
  const given = Buffer.from(signature);
  const wanted = Buffer.from(expected.slice(0, signature.length));
  if (signature.length < 22 || given.length !== wanted.length || !timingSafeEqual(given, wanted)) return undefined;
  let payload: PrivateDmControlPayload;
  try {
    payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as PrivateDmControlPayload;
  } catch { return undefined; }
  if (payload.v !== 1) return undefined;
  if (!/^\d{5,30}$/.test(payload.c ?? "") || !/^\d{5,30}$/.test(payload.m ?? "")) return undefined;
  if (payload.a !== "g" && payload.a !== "d" && payload.a !== "a" && payload.a !== "v" && payload.a !== "s") return undefined;
  if (payload.a !== expectedAction) return undefined; // action-bound
  if (payload.s !== undefined && payload.s !== "private" && payload.s !== "public" && payload.s !== "p") return undefined;
  // Adult Mode does not exist on the public surface: a public-scoped
  // token can never carry the adult toggle, even if forged by hand
  // (the HMAC would fail anyway; this is belt and braces).
  if ((payload.s === "public" || payload.s === "p") && payload.a === "a") return undefined;
  if (payload.un !== undefined && (typeof payload.un !== "string" || payload.un.length > 40)) return undefined;
  const expiryMs = payload.e < 1e12 ? payload.e * 1000 : payload.e;
  if (!Number.isFinite(payload.e) || expiryMs <= nowMs) return undefined;
  if (payload.g !== undefined && !/^\d{5,30}$/.test(payload.g)) return undefined;
  return payload;
}

export function buildControlField(input: {
  baseUrl: string;
  channelId: string;
  messageId: string;
  gifEnabled: boolean;
  adultMode?: boolean;
  /** Speaker toggle (MT 2026-12-21): every bot reply also spoken as a
   *  voice note until toggled off. Separate per scope record. */
  voiceEnabled?: boolean;
  /** Public self-cleaning queue: chat embeds + voice notes delete
   *  themselves ~10min after posting; persisted so a redeploy/restart
   *  inside the window still cleans up. Archived gallery media is
   *  never queued (deleting it would break the gallery). */
  pendingDeletes?: Array<{ channelId: string; messageId: string; deleteAt: number }>;
  gifMessageId?: string;
  triggerUsername?: string;
  triggerUsernameHash?: string;
  secret: string;
  nowMs?: number;
  /** Public strips carry GIF + trash only — never the adult toggle. */
  scope?: DiscordEmbedScope;
}): DiscordEmbedField {
  const base = input.baseUrl.replace(/\/$/, "");
  const link = (action: PrivateDmControlAction) => {
    // Keep tokens slim: Discord caps an embed field value at 1024
    // chars, and the 4-link private strip with the GIF message id +
    // "private" scope baked into every token measured ~1136 — the
    // control-strip PATCH then 400s and the reply lands with no
    // speaker/trash strip at all (MT 2026-12-21). Only the GIF action
    // reads payload.g (fallback when state lost it), and an absent
    // scope already means private on verify, so only public carries it.
    // Public GIF handler resolves the slot from state, so only the
    // private GIF token carries the GIF id. Every public token
    // carries the trigger-user hash so a strip rebuilt by any toggle
    // (voice/GIF) keeps the trash rule intact.
    const token = signPrivateDmControlToken(
      { channelId: input.channelId, messageId: input.messageId, action,
        ...(action === "g" && input.scope !== "public" && input.gifMessageId ? { gifMessageId: input.gifMessageId } : {}),
        ...(input.scope === "public" && input.triggerUsernameHash ? { triggerUsernameHash: input.triggerUsernameHash } : {}),
        ...(input.scope === "public" && !input.triggerUsernameHash && input.triggerUsername ? { triggerUsername: input.triggerUsername } : {}),
        ...(input.scope === "public" ? { scope: input.scope } : {}) },
      input.secret, input.nowMs,
    );
    return `${base}${PRIVATE_DM_CONTROL_PATH}?k=${encodeURIComponent(token)}&a=${action}`;
  };
  const gifIcon = input.gifEnabled ? "🚫" : "🎞️";
  const voiceIcon = input.voiceEnabled ? "🔊" : "🔇";
  if (input.scope === "public") {
    // Public strip: GIF (anyone, auto-recloses) + voice (anyone) +
    // settings cog (owner/admin) + trash (owner/admin/trigger) —
    // never the adult toggle (MT 2026-12-22).
    return {
      name: CONTROL_FIELD_NAME,
      value: `[${gifIcon}](${link("g")}) [${voiceIcon}](${link("v")}) [⚙️](${link("s")}) [🗑️](${link("d")})`,
    };
  }
  const adultIcon = input.adultMode ? "🔞" : "🔒";
  return {
    name: CONTROL_FIELD_NAME,
    value: `[${gifIcon}](${link("g")}) [${adultIcon}](${link("a")}) [${voiceIcon}](${link("v")}) [🗑️](${link("d")})`,
  };
}

function isControlField(field: DiscordEmbedField): boolean {
  return field.name === CONTROL_FIELD_NAME && field.value.includes(PRIVATE_DM_CONTROL_PATH);
}

/** Idempotently replace the control strip; other fields are preserved. */
export function attachControls(embed: DiscordEmbed, field: DiscordEmbedField): DiscordEmbed {
  const fields = (embed.fields ?? []).filter((item) => !isControlField(item));
  fields.push(field);
  return { ...embed, fields };
}

function urlPath(value: string | undefined): string {
  if (!value) return "";
  try { return new URL(value).pathname; } catch { return value; }
}

/**
 * Show/hide the special GIF in the embed image slot without clobbering
 * generated art: showing only fills an empty slot (or the GIF slot
 * itself); hiding only clears the image when it is the GIF slot
 * (identified by the GIF message id in the attachment URL path, or by
 * matching the previously stored GIF URL path — Discord re-signs query
 * strings, so paths are compared, never full URLs).
 */
export function applyGifToEmbed(
  embed: DiscordEmbed,
  gifUrl: string | null,
  options: { gifMessageId?: string; previousGifUrl?: string; gifAttachmentId?: string } = {},
): DiscordEmbed {
  const current = embed.image?.url;
  // Discord CDN paths are /attachments/{channel}/{attachmentId}/file:
  // the GIF *message* id is NOT in the path (attachment id is), so
  // message-id matching alone never recognised the slot and close /
  // reclose silently did nothing. special.gif is our slot filename.
  const isGifSlot = Boolean(current) && (
    urlPath(current).endsWith("/special.gif") ||
    (options.gifAttachmentId !== undefined && urlPath(current).includes(`/${options.gifAttachmentId}/`)) ||
    (options.gifMessageId !== undefined && urlPath(current).includes(`/${options.gifMessageId}/`)) ||
    (options.previousGifUrl !== undefined && urlPath(current) === urlPath(options.previousGifUrl))
  );
  if (gifUrl) {
    if (current && !isGifSlot) return embed; // generated art wins
    return { ...embed, image: { url: gifUrl } };
  }
  if (!current || !isGifSlot) return embed;
  const next = { ...embed };
  delete next.image;
  return next;
}

/** Split reply text into embed descriptions of at most 4000 chars. */
export function chunkEmbedText(text: string, limit = 4000): string[] {
  const chunks: string[] = [];
  let rest = text.trim();
  while (rest.length > limit) {
    let cut = rest.lastIndexOf("\n", limit);
    if (cut < limit / 2) cut = rest.lastIndexOf(" ", limit);
    if (cut < limit / 2) cut = limit;
    chunks.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) chunks.push(rest);
  return chunks.length ? chunks : [""];
}

export interface PersonaEmbedOptions {
  settings?: EmbedSettings;
  /** Bot/SPMT avatar: last-resort logo + thumbnail fallback. */
  fallbackAvatarUrl?: string;
  prompterName?: string;
  prompterAvatarUrl?: string;
  prompt?: string;
  /** Public self-clean time; footer shows Posted/Deletes in UTC
   *  (Discord's timestamp field renders viewer-local, MT wants UTC). */
  deleteAtMs?: number;
  nowMs?: number;
  /** Sister handoff (puck pass): thumbnail uses the answering
   *  sister's handoff avatar variant when configured. */
  handoff?: boolean;
}
export function utcHm(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")} UTC`;
}
/** Embed shape (MT 2026-12-22): author = PERSONA · bot owner + owner
 *  logo; thumbnail = AI idle avatar (fallback owner logo, then
 *  SPMT/bot avatar); footer = original prompt + prompter + their
 *  logo + Posted/Deletes UTC. No AI/provider name in the footer. */
export function buildPersonaEmbed(description: string, provider?: string, displayName = "Athena", options: PersonaEmbedOptions = {}): DiscordEmbed {
  void provider;
  const settings = options.settings ?? {};
  const ownerName = settings.ownerName?.trim() || "spacemountainlive";
  const ownerLogo = settings.ownerAvatarUrl || options.fallbackAvatarUrl;
  const sisterVariant = displayName === "Athena"
    ? (options.handoff ? settings.athenaHandoffAvatarUrl : undefined) || settings.athenaAvatarUrl
    : displayName === "Stella"
      ? (options.handoff ? settings.stellaHandoffAvatarUrl : undefined) || settings.stellaAvatarUrl
      : undefined;
  const thumbnail = sisterVariant || settings.idleAvatarUrl || ownerLogo;
  const nowMs = options.nowMs ?? Date.now();
  const prompt = (options.prompt ?? "").replace(/\s+/g, " ").trim().slice(0, 160);
  const who = (options.prompterName ?? "").slice(0, 40);
  const footerParts = [
    ...(who ? [`💬 ${who}${prompt ? `: ${prompt}` : ""}`] : []),
    `Posted ${utcHm(nowMs)}`,
    ...(options.deleteAtMs ? [`Deletes ${utcHm(options.deleteAtMs)}`] : []),
  ];
  return {
    description: description.slice(0, 4000),
    color: settings.color ?? 0x7c5cff,
    author: { name: `${displayName} · ${ownerName}`.slice(0, 256), ...(ownerLogo ? { icon_url: ownerLogo } : {}) },
    ...(thumbnail ? { thumbnail: { url: thumbnail } } : {}),
    footer: { text: footerParts.join(" · ").slice(0, 2048),
      ...(options.prompterAvatarUrl ? { icon_url: options.prompterAvatarUrl } : {}) },
  };
}

export function buildAthenaEmbed(description: string, provider?: string): DiscordEmbed {
  return buildPersonaEmbed(description, provider, "Athena");
}

export function normalizePrivateDmState(value: unknown): PrivateDmState {
  const record = value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : {};
  const id = (item: unknown) => typeof item === "string" && /^\d{5,30}$/.test(item) ? item : undefined;
  const state: PrivateDmState = { gifEnabled: record.gifEnabled === true, adultMode: record.adultMode === true, voiceEnabled: record.voiceEnabled === true };
  const lastKnownId = id(record.lastKnownId); if (lastKnownId) state.lastKnownId = lastKnownId;
  if (typeof record.galleryScanAt === "number" && Number.isFinite(record.galleryScanAt)) {
    state.galleryScanAt = record.galleryScanAt;
  }
  if (Array.isArray(record.localJobs)) {
    const jobs: LocalGpuJob[] = [];
    for (const raw of record.localJobs) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      const job = raw as Record<string, unknown>;
      if (typeof job.id !== "string" || !/^[\w-]{1,80}$/.test(job.id)) continue;
      if (typeof job.prompt !== "string" || !job.prompt) continue;
      if (job.status !== "queued" && job.status !== "claimed" && job.status !== "done" && job.status !== "failed") continue;
      if (typeof job.channelId !== "string" || !/^\d{5,30}$/.test(job.channelId)) continue;
      jobs.push({
        id: job.id, prompt: job.prompt.slice(0, 2000), status: job.status,
        createdAt: typeof job.createdAt === "number" ? job.createdAt : 0,
        ...(typeof job.claimedAt === "number" ? { claimedAt: job.claimedAt } : {}),
        channelId: job.channelId,
        ...(job.adultMode === true ? { adultMode: true } : {}),
        ...(job.source === "local" || job.source === "vid-local-first" || job.source === "vid-hf-fallback"
          ? { source: job.source } : {}),
      });
      if (jobs.length >= 20) break;
    }
    if (jobs.length) state.localJobs = jobs;
  }
  if (typeof record.localWorkerSeenAt === "number" && Number.isFinite(record.localWorkerSeenAt)) {
    state.localWorkerSeenAt = record.localWorkerSeenAt;
  }
  const gifMessageId = id(record.gifMessageId); if (gifMessageId) state.gifMessageId = gifMessageId;
  const gifChannelId = id(record.gifChannelId);
  // "00000" is the public-gallery sentinel, never a real channel: a
  // slot stamped with it 404s every GIF fetch (toggle-on failure).
  if (gifChannelId && gifChannelId !== "00000") state.gifChannelId = gifChannelId;
  if (typeof record.gifUrl === "string" && record.gifUrl.startsWith("https://")) state.gifUrl = record.gifUrl.slice(0, 2048);
  const gifSourceMessageId = id(record.gifSourceMessageId); if (gifSourceMessageId) state.gifSourceMessageId = gifSourceMessageId;
  if (typeof record.updatedAt === "string") state.updatedAt = record.updatedAt;
  if (record.embedSettings && typeof record.embedSettings === "object" && !Array.isArray(record.embedSettings)) {
    const raw = record.embedSettings as Record<string, unknown>;
    const https = (v: unknown) => typeof v === "string" && v.startsWith("https://") && v.length <= 2048 ? v : undefined;
    const list = (v: unknown, max: number) => Array.isArray(v)
      ? [...new Set(v.filter((x): x is string => typeof x === "string" && x.trim().length > 0 && x.length <= 40).map((x) => x.trim()))].slice(0, max)
      : undefined;
    const settings: EmbedSettings = {
      ...(typeof raw.color === "number" && Number.isInteger(raw.color) && raw.color >= 0 && raw.color <= 0xffffff ? { color: raw.color } : {}),
      ...(typeof raw.ownerName === "string" && raw.ownerName.trim() ? { ownerName: raw.ownerName.trim().slice(0, 80) } : {}),
      ...(https(raw.ownerAvatarUrl) ? { ownerAvatarUrl: https(raw.ownerAvatarUrl) } : {}),
      ...(https(raw.idleAvatarUrl) ? { idleAvatarUrl: https(raw.idleAvatarUrl) } : {}),
      ...(list(raw.aliases, 3)?.length ? { aliases: list(raw.aliases, 3) } : {}), // max 3 aliases (MT 2026-12-22)
      ...(list(raw.adminUsernames, 20)?.length ? { adminUsernames: list(raw.adminUsernames, 20) } : {}),
      ...(list(raw.athenaInterests, 20)?.length ? { athenaInterests: list(raw.athenaInterests, 20) } : {}),
      ...(list(raw.stellaInterests, 20)?.length ? { stellaInterests: list(raw.stellaInterests, 20) } : {}),
      ...(https(raw.athenaAvatarUrl) ? { athenaAvatarUrl: https(raw.athenaAvatarUrl) } : {}),
      ...(https(raw.stellaAvatarUrl) ? { stellaAvatarUrl: https(raw.stellaAvatarUrl) } : {}),
      ...(https(raw.athenaHandoffAvatarUrl) ? { athenaHandoffAvatarUrl: https(raw.athenaHandoffAvatarUrl) } : {}),
      ...(https(raw.stellaHandoffAvatarUrl) ? { stellaHandoffAvatarUrl: https(raw.stellaHandoffAvatarUrl) } : {}),
    };
    if (Object.keys(settings).length) state.embedSettings = settings;
  }
  if (Array.isArray(record.pendingDeletes)) {
    const pending = record.pendingDeletes.filter((item): item is { channelId: string; messageId: string; deleteAt: number } => {
      const entry = item as Record<string, unknown> | null;
      return Boolean(entry && typeof entry === "object"
        && typeof entry.channelId === "string" && /^\d{5,30}$/.test(entry.channelId)
        && typeof entry.messageId === "string" && /^\d{5,30}$/.test(entry.messageId)
        && typeof entry.deleteAt === "number" && Number.isFinite(entry.deleteAt));
    }).sort((a, b) => a.deleteAt - b.deleteAt).slice(0, 500);
    if (pending.length) state.pendingDeletes = pending;
  }
  // Gallery index is normalized inline (no import cycle with dm-image-gallery).
  if (Array.isArray(record.gallery)) {
    const gallery: NonNullable<PrivateDmState["gallery"]> = [];
    for (const raw of record.gallery) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      const item = raw as Record<string, unknown>;
      if (typeof item.id !== "string" || !/^[\w-]{1,80}$/.test(item.id)) continue;
      if (item.kind !== "image" && item.kind !== "gif" && item.kind !== "video") continue;
      if (typeof item.messageId !== "string" || !/^\d{5,30}$/.test(item.messageId)) continue;
      gallery.push({
        id: item.id, kind: item.kind, messageId: item.messageId,
        ...(typeof item.attachmentId === "string" && /^\d{5,30}$/.test(item.attachmentId) ? { attachmentId: item.attachmentId } : {}),
        ...(typeof item.channelId === "string" && /^\d{5,30}$/.test(item.channelId) ? { channelId: item.channelId } : {}),
        ...(typeof item.url === "string" && item.url.startsWith("https://") ? { url: item.url.slice(0, 2048) } : {}),
        ...(typeof item.prompt === "string" && item.prompt ? { prompt: item.prompt.slice(0, 500) } : {}),
        ...(typeof item.provider === "string" && item.provider ? { provider: item.provider.slice(0, 60) } : {}),
        createdAt: typeof item.createdAt === "string" ? item.createdAt : new Date(0).toISOString(),
      });
      if (gallery.length >= 60) break;
    }
    if (gallery.length) state.gallery = gallery;
  }
  if (Array.isArray(record.galleryDeleted)) {
    const deleted = [...new Set(record.galleryDeleted
      .filter((item): item is string => typeof item === "string" && /^\d{5,30}$/.test(item)))].slice(-200);
    if (deleted.length) state.galleryDeleted = deleted;
  }
  return state;
}

/**
 * Gallery union merge (MT 2026-12-21: items vanished from the index).
 * The chat-gateway archives while the web process toggles/deletes in
 * the same dev-store record; whole-array overwrite by either side
 * clobbered just-archived entries. Union by Discord messageId,
 * `primary` order first, minus tombstones from either side.
 */
export function mergeGalleryInto(primary: PrivateDmState, other: PrivateDmState): PrivateDmState {
  const deleted = [...new Set([...(primary.galleryDeleted ?? []), ...(other.galleryDeleted ?? [])])].slice(-200);
  const seen = new Set<string>();
  const gallery: NonNullable<PrivateDmState["gallery"]> = [];
  for (const item of [...(primary.gallery ?? []), ...(other.gallery ?? [])]) {
    if (deleted.includes(item.messageId)) continue;
    const at = gallery.findIndex((entry) => entry.messageId === item.messageId
      || (item.attachmentId && entry.attachmentId === item.attachmentId));
    if (at >= 0) {
      // Same item both sides: keep whichever carries the CDN url /
      // channel / prompt — a stale urlless copy must never shadow
      // the recovered one (that made recovery repeat every load).
      const kept = gallery[at]!;
      gallery[at] = {
        ...item, ...kept,
        ...(kept.url ?? item.url ? { url: kept.url ?? item.url } : {}),
        ...(kept.channelId ?? item.channelId ? { channelId: kept.channelId ?? item.channelId } : {}),
        ...(kept.prompt ?? item.prompt ? { prompt: kept.prompt ?? item.prompt } : {}),
        ...(kept.provider ?? item.provider ? { provider: kept.provider ?? item.provider } : {}),
        ...(kept.attachmentId ?? item.attachmentId ? { attachmentId: kept.attachmentId ?? item.attachmentId } : {}),
        // A healed real message id beats a paste-restore placeholder
        // (placeholder messageId === attachmentId).
        messageId: kept.messageId !== kept.attachmentId ? kept.messageId : item.messageId,
      };
      continue;
    }
    if (seen.has(item.messageId)) continue;
    seen.add(item.messageId);
    gallery.push(item);
    if (gallery.length >= 60) break;
  }
  // Newest first, always: union order alone put a just-archived item
  // AFTER every stale-primary entry, so new GIFs sank below a page of
  // old cards and looked lost (MT 2026-12-22). createdAt desc, then
  // Discord message id desc (snowflakes are time-ordered).
  gallery.sort((a, b) => {
    const byTime = Date.parse(b.createdAt) - Date.parse(a.createdAt);
    if (byTime) return byTime;
    return BigInt(b.messageId) > BigInt(a.messageId) ? 1 : -1;
  });
  // Local-GPU jobs union by id, furthest-along status wins, so a web
  // claim/complete and a gateway enqueue can never clobber each other.
  const jobRank = { queued: 0, claimed: 1, done: 2, failed: 2 } as const;
  const jobsById = new Map<string, LocalGpuJob>();
  for (const job of [...(primary.localJobs ?? []), ...(other.localJobs ?? [])]) {
    const kept = jobsById.get(job.id);
    if (!kept || jobRank[job.status] > jobRank[kept.status]
      || (jobRank[job.status] === jobRank[kept.status] && (job.claimedAt ?? 0) > (kept.claimedAt ?? 0))) {
      jobsById.set(job.id, job);
    }
  }
  const localJobs = [...jobsById.values()]
    .sort((a, b) => b.createdAt - a.createdAt).slice(0, 20);
  const pendingSeen = new Set<string>();
  const pendingDeletes = [...(primary.pendingDeletes ?? []), ...(other.pendingDeletes ?? [])]
    .filter((entry) => {
      const key = `${entry.channelId}:${entry.messageId}`;
      if (pendingSeen.has(key)) return false;
      pendingSeen.add(key);
      return true;
    }).slice(-100);
  const merged: PrivateDmState = {
    ...primary,
    ...(deleted.length ? { galleryDeleted: deleted } : {}),
    ...(pendingDeletes.length ? { pendingDeletes } : {}),
  };
  if (gallery.length) merged.gallery = gallery;
  else delete merged.gallery;
  if (localJobs.length) merged.localJobs = localJobs;
  else delete merged.localJobs;
  return merged;
}

let cachedDevStore: DevStoreLike | undefined;

/**
 * Load the shared dev-store client the same way chat-gateway service.ts
 * does: dynamic import of scripts/hostless/dev-store.mjs (which re-exports
 * packages/async-json-store). Returns undefined when unavailable so
 * callers degrade instead of dying.
 */
export async function loadPrivateDmDevStore(): Promise<DevStoreLike | undefined> {
  if (cachedDevStore) return cachedDevStore.enabled ? cachedDevStore : undefined;
  try {
    const mod = await import(new URL("../../../scripts/hostless/dev-store.mjs", import.meta.url).href) as {
      devStoreEnabled: boolean;
      devStoreLoad(key: string): Promise<unknown>;
      devStoreSave(key: string, value: unknown): void;
      devStoreSaveNow(key: string, value: unknown): Promise<unknown>;
    };
    cachedDevStore = {
      enabled: mod.devStoreEnabled,
      load: (key) => mod.devStoreLoad(key),
      save: (key, value) => mod.devStoreSave(key, value),
      saveNow: (key, value) => mod.devStoreSaveNow(key, value),
    };
  } catch {
    cachedDevStore = { enabled: false, load: async () => null, save: () => undefined };
  }
  return cachedDevStore.enabled ? cachedDevStore : undefined;
}

export async function loadPrivateDmState(store: DevStoreLike, scope: DiscordEmbedScope = "private"): Promise<PrivateDmState> {
  return normalizePrivateDmState(await store.load(discordEmbedStateKey(scope)));
}

export async function savePrivateDmState(
  store: DevStoreLike, state: PrivateDmState, scope: DiscordEmbedScope = "private",
  options: { freshAlreadyMerged?: boolean } = {},
): Promise<void> {
  // Merge gallery/tombstones/pending-deletes over the fresh record so
  // a web-process toggle save can never clobber a gallery item the
  // gateway archived a moment earlier (and vice versa). Callers that
  // JUST merged over a fresh load (gateway persistState) skip the
  // second load: every dev-store load is a Discord REST call in MT's
  // DM channel, and redundant loads are what kept the channel's
  // rate-limit bucket drained (MT 2026-12-22).
  let merged = state;
  if (!options.freshAlreadyMerged) {
    try {
      const fresh = await loadPrivateDmState(store, scope);
      merged = mergeGalleryInto(state, fresh);
    } catch { /* fresh read failed: save what we have */ }
  }
  const value = { ...merged, updatedAt: new Date().toISOString() };
  const key = discordEmbedStateKey(scope);
  if (store.saveNow) await store.saveNow(key, value);
  else store.save(key, value);
}

/**
 * Patch-save: apply ONLY the named fields onto the freshest record,
 * then read back and return what actually persisted. Whole-record
 * saves from a stale snapshot are how a gallery Set-GIF selection got
 * overwritten by a concurrent gateway persist (MT 2026-12-22:
 * "selections don't stick"). Explicit `undefined` deletes the field.
 */
export type PrivateDmStatePatch = { [K in keyof PrivateDmState]?: PrivateDmState[K] | undefined };

export async function savePrivateDmStatePatch(
  store: DevStoreLike,
  patch: PrivateDmStatePatch,
  scope: DiscordEmbedScope = "private",
): Promise<PrivateDmState> {
  const fresh = await loadPrivateDmState(store, scope);
  const next: PrivateDmState = { ...fresh };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) delete (next as unknown as Record<string, unknown>)[key];
    else (next as unknown as Record<string, unknown>)[key] = value;
  }
  // An explicit galleryDeleted patch is authoritative for the
  // items in the patched gallery: recovery re-archives an item and
  // un-tombstones it, but the tombstone union in mergeGalleryInto
  // used to re-drop it on save, so a purged-then-recovered public
  // image could never come back (MT 2026-12-22). Delete patches
  // carry the tombstone and exclude the item, so they still stick;
  // patches without galleryDeleted keep the union (no resurrection
  // from a stale page load).
  const freshForMerge = patch.galleryDeleted && patch.gallery
    ? { ...fresh, galleryDeleted: (fresh.galleryDeleted ?? []).filter(
        (id) => !(patch.gallery ?? []).some((item) => item.messageId === id)) }
    : fresh;
  const merged = mergeGalleryInto(next, freshForMerge);
  if (patch.galleryDeleted && patch.gallery) {
    merged.galleryDeleted = [...new Set([
      ...patch.galleryDeleted,
      ...(fresh.galleryDeleted ?? []).filter(
        (id) => !(patch.gallery ?? []).some((item) => item.messageId === id)),
    ])].slice(-200);
  }
  // mergeGalleryInto keeps primary scalars, but a patch that cleared
  // the GIF slot must stay cleared even though fresh still has it.
  for (const key of ["gifMessageId", "gifUrl", "gifChannelId"] as const) {
    if (key in patch && patch[key] === undefined) delete merged[key];
  }
  const value = { ...merged, updatedAt: new Date().toISOString() };
  const key = discordEmbedStateKey(scope);
  if (store.saveNow) await store.saveNow(key, value);
  else store.save(key, value);
  return loadPrivateDmState(store, scope).catch(() => merged);
}

/** Discord CDN URLs are signed with an `ex` hex expiry. A stored URL
 *  with time left is served as-is — re-fetching every gallery item on
 *  every page load burned Discord rate-limit buckets until most cards
 *  429'd into "couldn't load" placeholders (MT 2026-12-22). */
export function cdnUrlFresh(url: string | undefined, nowMs: number = Date.now()): boolean {
  if (!url || !url.startsWith("https://")) return false;
  try {
    const ex = new URL(url).searchParams.get("ex");
    if (!ex) return true; // unsigned CDN/proxy URL: no expiry to check
    const expiryMs = Number.parseInt(ex, 16) * 1000;
    return Number.isFinite(expiryMs) && expiryMs > nowMs + 10 * 60_000;
  } catch { return false; }
}

export interface DiscordRestResult {
  status: number; body: unknown;
  /** On 429: Discord's retry_after in ms + bucket/scope headers, so
   *  callers and logs can say WHICH bucket and HOW LONG instead of a
   *  bare "rate-limiting, refresh in a minute" (MT 2026-12-22). */
  retryAfterMs?: number; bucket?: string; scope?: string;
}

/** Route template with snowflakes masked, for rate-limit logs. */
function discordRouteTemplate(method: string, path: string): string {
  return `${method} ${path.split("?")[0]!.replace(/\/\d{5,30}/g, "/:id")}`;
}

/** Bucket pacing state learned from X-RateLimit-* headers, keyed by
 *  bucket + channel (Discord's major parameter). When a bucket reports
 *  remaining=0 we wait for its reset BEFORE sending instead of
 *  spending a request to earn a 429. */
const discordBucketPacing = new Map<string, { remaining: number; resetAtMs: number }>();

/**
 * Bounded Discord REST call. 429 handling honors Discord's full
 * retry_after (the old 10s cap retried EARLY whenever retry_after was
 * longer, re-draining the bucket and making the limit feel permanent),
 * logs bucket/scope/retry_after, and paces pre-emptively off the
 * X-RateLimit-Remaining/Reset-After headers. Never logs tokens.
 */
export async function discordRest(
  token: string,
  method: string,
  path: string,
  body?: unknown,
  fetchImpl: typeof fetch = fetch,
): Promise<DiscordRestResult> {
  const channelId = /\/channels\/(\d{5,30})/.exec(path)?.[1] ?? "";
  for (let attempt = 0; ; attempt += 1) {
    // Pre-emptive pacing: a known-exhausted bucket for this channel
    // waits out its reset (bounded) rather than firing into a 429.
    for (const [key, pacing] of discordBucketPacing) {
      if (!key.endsWith(`:${channelId}`) || pacing.remaining > 0) continue;
      const waitMs = pacing.resetAtMs - Date.now();
      if (waitMs > 0 && waitMs <= 15_000) {
        await new Promise((resolve) => setTimeout(resolve, waitMs + 50));
      }
    }
    const response = await fetchImpl(`${DISCORD_API}${path}`, {
      method,
      headers: {
        authorization: `Bot ${token}`,
        "user-agent": "DiscordBot (https://spacemountain.live, 1.0)",
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(15_000),
    });
    const bucket = response.headers.get("x-ratelimit-bucket") ?? undefined;
    const remaining = Number(response.headers.get("x-ratelimit-remaining"));
    const resetAfterSec = Number(response.headers.get("x-ratelimit-reset-after"));
    if (bucket && Number.isFinite(remaining)) {
      discordBucketPacing.set(`${bucket}:${channelId}`, {
        remaining,
        resetAtMs: Date.now() + (Number.isFinite(resetAfterSec) ? resetAfterSec * 1000 : 1000),
      });
    }
    if (response.status === 429) {
      let retryAfterMs = 1000;
      let parsed: unknown = null;
      try {
        parsed = await response.json();
        const retryAfter = Number((parsed as { retry_after?: unknown })?.retry_after);
        if (retryAfter > 0) retryAfterMs = retryAfter * 1000;
      } catch { /* keep default */ }
      const scope = response.headers.get("x-ratelimit-scope")
        ?? ((parsed as { global?: unknown })?.global === true ? "global" : undefined);
      console.warn(`[discord-rest] 429 bucket=${bucket ?? "?"} scope=${scope ?? "?"}`
        + ` retry_after=${(retryAfterMs / 1000).toFixed(2)}s route=${discordRouteTemplate(method, path)} attempt=${attempt + 1}`);
      if (attempt < 2 && retryAfterMs <= 60_000) {
        await new Promise((resolve) => setTimeout(resolve, retryAfterMs + 100));
        continue;
      }
      return { status: 429, body: parsed, retryAfterMs,
        ...(bucket ? { bucket } : {}), ...(scope ? { scope } : {}) };
    }
    if (response.status === 204) return { status: 204, body: null };
    let parsed: unknown = null;
    try { parsed = await response.json(); } catch { /* empty body */ }
    return { status: response.status, body: parsed };
  }
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

/** Fresh attachment URL + HTTP status, so callers can tell a deleted
 *  message (404, gone for good) from Discord rate-limiting (429) or a
 *  transient failure — the old status-blind fetch rendered all three
 *  as the same "couldn't load, may have been deleted" card. */
export async function fetchAttachmentUrlResult(
  token: string,
  channelId: string,
  messageId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ url?: string; status: number; retryAfterMs?: number; attachmentId?: string }> {
  const result = await discordRest(token, "GET", `/channels/${channelId}/messages/${messageId}`, undefined, fetchImpl);
  if (result.status !== 200) {
    return { status: result.status,
      ...(result.retryAfterMs ? { retryAfterMs: result.retryAfterMs } : {}) };
  }
  const attachments = recordOf(result.body)?.attachments;
  if (!Array.isArray(attachments)) return { status: 200 };
  for (const item of attachments) {
    const url = recordOf(item)?.url;
    const attachmentId = recordOf(item)?.id;
    if (typeof url === "string" && url.startsWith("https://")) {
      return { url, status: 200,
        ...(typeof attachmentId === "string" ? { attachmentId } : {}) };
    }
  }
  return { status: 200 };
}

/** Fresh attachment URL for the stored special-GIF message, if any. */
export async function fetchGifAttachmentUrl(
  token: string,
  channelId: string,
  gifMessageId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string | undefined> {
  return (await fetchAttachmentUrlResult(token, channelId, gifMessageId, fetchImpl)).url;
}

export interface ResolvedShownGif { url: string; messageId: string; channelId: string }

/**
 * Resolve the shown GIF with fallbacks (MT 2026-12-22: toggle OFF
 * worked, toggle ON threw 404). The slot message can be gone — trash
 * on a GIF embed deletes its stored attachment — or stamped with a
 * wrong/sentinel channel, so a single fetch of gifMessageId is not
 * enough. Try the slot in its channel and the fallback channel, then
 * every archived gallery GIF (newest first), then the stored CDN URL
 * if it still answers. Returns the winning message so callers can
 * re-point the slot at a GIF that actually exists.
 */
export async function resolveShownGif(
  token: string,
  state: PrivateDmState,
  fallbackChannelId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<ResolvedShownGif | undefined> {
  // The SELECTED slot wins without any Discord call when its stored
  // CDN URL is still fresh. The old fetch-first order meant a 429 on
  // the slot silently fell through to the newest archived GIF, so the
  // reply showed a different GIF than MT picked — "selection doesn't
  // stick" (2026-12-22) even though the slot itself was saved right.
  if (state.gifMessageId && cdnUrlFresh(state.gifUrl)) {
    return { url: state.gifUrl!, messageId: state.gifMessageId, channelId: state.gifChannelId ?? fallbackChannelId };
  }
  const slotItem = (state.gallery ?? []).find((item) => item.messageId === state.gifMessageId);
  if (state.gifMessageId && slotItem && cdnUrlFresh(slotItem.url)) {
    return { url: slotItem.url!, messageId: state.gifMessageId, channelId: slotItem.channelId ?? state.gifChannelId ?? fallbackChannelId };
  }
  const candidates: Array<{ channelId: string; messageId: string; isSlot: boolean }> = [];
  const seen = new Set<string>();
  const add = (channelId: string | undefined, messageId: string | undefined, isSlot = false) => {
    if (!channelId || !messageId || channelId === "00000") return;
    const key = `${channelId}/${messageId}`;
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push({ channelId, messageId, isSlot });
  };
  add(state.gifChannelId, state.gifMessageId, true);
  add(fallbackChannelId, state.gifMessageId, true);
  for (const item of state.gallery ?? []) {
    if (item.kind !== "gif") continue;
    if ((state.galleryDeleted ?? []).includes(item.messageId)) continue;
    if (item.messageId === state.gifMessageId) continue;
    // Archived GIF with a fresh stored URL needs no fetch either.
    if (cdnUrlFresh(item.url)) {
      candidates.push({ channelId: item.channelId ?? fallbackChannelId, messageId: item.messageId, isSlot: false });
      seen.add(`${item.channelId ?? fallbackChannelId}/${item.messageId}`);
      continue;
    }
    add(item.channelId ?? fallbackChannelId, item.messageId);
    add(fallbackChannelId, item.messageId);
  }
  const freshByMessage = new Map((state.gallery ?? [])
    .filter((item) => cdnUrlFresh(item.url)).map((item) => [item.messageId, item.url!]));
  let slotTransient = false;
  for (const candidate of candidates) {
    const stored = freshByMessage.get(candidate.messageId);
    if (stored && !candidate.isSlot) return { url: stored, channelId: candidate.channelId, messageId: candidate.messageId };
    const result = await fetchAttachmentUrlResult(token, candidate.channelId, candidate.messageId, fetchImpl)
      .catch((): { url?: string; status: number } => ({ status: 0 }));
    if (result.url) return { url: result.url, channelId: candidate.channelId, messageId: candidate.messageId };
    if (candidate.isSlot && result.status !== 404) slotTransient = true;
    // Slot definitively gone (404 in both channels): fall through to
    // archived GIFs. Slot merely rate-limited/unreachable: do NOT
    // hijack the reply with a different GIF — serve the stored URL
    // (Discord CDN often still answers past the signed expiry).
    if (candidate.isSlot && slotTransient && state.gifUrl && state.gifMessageId) {
      return { url: state.gifUrl, messageId: state.gifMessageId, channelId: state.gifChannelId ?? fallbackChannelId };
    }
  }
  if (state.gifUrl && state.gifMessageId) {
    const alive = await fetchImpl(state.gifUrl, { method: "HEAD", signal: AbortSignal.timeout(10_000) })
      .then((r) => r.ok).catch(() => false);
    if (alive) return { url: state.gifUrl, messageId: state.gifMessageId, channelId: state.gifChannelId ?? fallbackChannelId };
  }
  return undefined;
}

function esc(value: unknown): string {
  return String(value ?? "").replace(/[&<>"']/g, (char) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char]!));
}

function controlPage(title: string, body: string, inner = ""): string {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><meta name="referrer" content="no-referrer"><title>${esc(title)}</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#070b16;color:#eef2ff;font-family:system-ui,sans-serif}.card{width:min(440px,92vw);box-sizing:border-box;padding:24px;border:1px solid #334155;border-radius:22px;background:#111827;text-align:center}h1{margin:0 0 10px;font-size:26px}p{color:#cbd5e1;line-height:1.5}button{min-height:52px;padding:12px 22px;border:1px solid #64748b;border-radius:16px;background:#1e293b;color:#fff;font:inherit;font-weight:800;cursor:pointer}</style></head><body><main class="card"><h1>${esc(title)}</h1><p>${esc(body)}</p>${inner}</main></body></html>`;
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

export interface PrivateDmControlWebOptions {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  devStore?: DevStoreLike;
}

/**
 * Signed action endpoint for the emoji-link control strip.
 * GET renders a tiny confirm page (delete needs the explicit second tap;
 * GIF toggle auto-POSTs like the donor, with a manual fallback button).
 * POST verifies token + action binding + expiry, then acts via Discord
 * REST with the bot token. The token's channel is the only channel ever
 * touched, and it must be MT's DM channel when that is configured.
 */
/**
 * Delete a message that may have been posted by our persona webhook
 * (public surface): bot DELETE first (works with Manage Messages),
 * then the webhook's own delete endpoint using the channel webhook
 * list (token used transiently, never stored or logged).
 */
export async function deleteDiscordMessage(
  botToken: string, channelId: string, messageId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  const direct = await discordRest(botToken, "DELETE",
    `/channels/${channelId}/messages/${messageId}`, undefined, fetchImpl).catch(() => undefined);
  if (direct && (direct.status === 204 || direct.status === 404)) return true;
  const hooks = await discordRest(botToken, "GET",
    `/channels/${channelId}/webhooks`, undefined, fetchImpl).catch(() => undefined);
  if (hooks?.status === 200 && Array.isArray(hooks.body)) {
    for (const raw of hooks.body as Array<Record<string, unknown>>) {
      if (typeof raw.id !== "string" || typeof raw.token !== "string") continue;
      const viaHook = await fetchImpl(
        `${DISCORD_API}/webhooks/${raw.id}/${raw.token}/messages/${messageId}`,
        { method: "DELETE", signal: AbortSignal.timeout(15_000) }).catch(() => undefined);
      if (viaHook && (viaHook.status === 204 || viaHook.status === 404)) return true;
    }
  }
  return false;
}

/** Edit an embed message that may be webhook-posted (public): bot PATCH
 *  only edits the bot's own messages, so fall back to the webhook edit
 *  endpoint. Returns true when Discord accepted either path. */
export async function patchEmbedMessage(
  botToken: string, channelId: string, messageId: string,
  embed: DiscordEmbed, fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  const body = { embeds: [embed], allowed_mentions: { parse: [] } };
  const direct = await discordRest(botToken, "PATCH",
    `/channels/${channelId}/messages/${messageId}`, body, fetchImpl).catch(() => undefined);
  if (direct?.status === 200) return true;
  const hooks = await discordRest(botToken, "GET",
    `/channels/${channelId}/webhooks`, undefined, fetchImpl).catch(() => undefined);
  if (hooks?.status === 200 && Array.isArray(hooks.body)) {
    for (const raw of hooks.body as Array<Record<string, unknown>>) {
      if (typeof raw.id !== "string" || typeof raw.token !== "string") continue;
      const viaHook = await fetchImpl(
        `${DISCORD_API}/webhooks/${raw.id}/${raw.token}/messages/${messageId}`,
        { method: "PATCH", headers: { "content-type": "application/json" },
          body: JSON.stringify(body), signal: AbortSignal.timeout(15_000) }).catch(() => undefined);
      if (viaHook?.status === 200) return true;
    }
  }
  // Status/code only (never body or tokens): a swallowed PATCH failure
  // is a reply with no control strip and no diagnosable trace.
  const code = (direct?.body as { code?: unknown } | null)?.code;
  console.error(`[discord-dm] embed PATCH failed status=${direct?.status ?? "network"}${typeof code === "number" ? ` code=${code}` : ""} message=${messageId}`);
  return false;
}

const publicGifRecloseTimers = new Map<string, ReturnType<typeof setTimeout>>();

export class PrivateDmControlWeb {
  constructor(private readonly options: PrivateDmControlWebOptions = {}) {}

  async handle(request: IncomingMessage, response: ServerResponse, url: URL): Promise<boolean> {
    if (url.pathname !== PRIVATE_DM_CONTROL_PATH &&
        url.pathname !== `/api/streamweaver/private-chat/control`) return false;
    const env = this.options.env ?? process.env;
    const secret = resolvePrivateDmControlSecret(env);
    const token = url.searchParams.get("k") ?? "";
    const action = url.searchParams.get("a") ?? "";
    const payload = verifyPrivateDmControlToken(token, action, secret);
    if (!payload) {
      return sendHtml(response, 403, controlPage("Link expired", "That control link is no longer valid. Tap the emoji on a newer reply."));
    }
    const scope: DiscordEmbedScope = payload.s === "public" || payload.s === "p" ? "public" : "private";
    const expectedChannel = env.DEV_STORE_CHANNEL_ID?.trim();
    if (scope === "private" && expectedChannel && payload.c !== expectedChannel) {
      return sendHtml(response, 403, controlPage("Wrong channel", "That control link does not belong to this DM."));
    }
    if (request.method === "GET") {
      if (action === "s") {
        const store = this.options.devStore ?? await loadPrivateDmDevStore();
        const state = store ? await loadPrivateDmState(store, scope).catch(() => undefined) : undefined;
        const cfg = state?.embedSettings ?? {};
        const hex = cfg.color !== undefined ? `#${cfg.color.toString(16).padStart(6, "0")}` : "#7c5cff";
        const field = (name: string, label: string, value: string, type = "text") =>
          `<label style="display:block;text-align:left;margin:10px 0">${esc(label)}<input name="${name}" type="${type}" value="${esc(value)}" style="width:100%;box-sizing:border-box;margin-top:4px;padding:10px;border-radius:10px;border:1px solid #475569;background:#0f172a;color:#fff"></label>`;
        const form = `<form method="post" action="${PRIVATE_DM_CONTROL_PATH}?k=${encodeURIComponent(token)}&amp;a=s">`
          + field("confirm", "Your Discord username (bot owner / server admin only)", "")
          + field("color", "Embed color", hex, "color")
          + field("ownerName", "Bot owner name (author line)", cfg.ownerName ?? "spacemountainlive")
          + field("ownerAvatarUrl", "Owner logo URL (https, blank = SPMT/bot avatar)", cfg.ownerAvatarUrl ?? "")
          + field("idleAvatarUrl", "AI idle avatar URL (thumbnail, blank = owner logo)", cfg.idleAvatarUrl ?? "")
          + field("aliases", "Extra persona aliases, max 3, owner/admin only (comma separated)", (cfg.aliases ?? []).join(", "))
          + field("adminUsernames", "Admin usernames for trash/settings (comma separated)", (cfg.adminUsernames ?? []).join(", "))
          + field("athenaInterests", "Athena interests, comma separated (blank = defaults; clear topic match hands reply to her)", (cfg.athenaInterests ?? []).join(", "))
          + field("stellaInterests", "Stella interests, comma separated (blank = defaults; clear topic match hands reply to her)", (cfg.stellaInterests ?? []).join(", "))
          + field("athenaAvatarUrl", "Athena avatar URL (thumbnail when she answers, blank = idle avatar)", cfg.athenaAvatarUrl ?? "")
          + field("stellaAvatarUrl", "Stella avatar URL (thumbnail when she answers, blank = idle avatar)", cfg.stellaAvatarUrl ?? "")
          + field("athenaHandoffAvatarUrl", "Athena handoff avatar URL (puck-pass variant, optional)", cfg.athenaHandoffAvatarUrl ?? "")
          + field("stellaHandoffAvatarUrl", "Stella handoff avatar URL (puck-pass variant, optional)", cfg.stellaHandoffAvatarUrl ?? "")
          + `<label style="display:block;text-align:left;margin:10px 0"><input name="voice" type="checkbox" value="1"${state?.voiceEnabled ? " checked" : ""}> Voice replies on</label>`
          + `<button type="submit">⚙️ Save settings</button></form>`;
        return sendHtml(response, 200, controlPage("Embed settings ⚙️",
          "Owner/admin only. Applies to new replies; public GIF stays default-closed and auto-recloses.", form));
      }
      const label = action === "d" ? "🗑️ Delete this reply" : action === "a" ? "🔞 Toggle Adult Mode" : action === "v" ? "🔊 Toggle voice replies" : "🎞️ Toggle special GIF";
      const confirmField = action === "d" && scope === "public"
        ? `<label style="display:block;text-align:left;margin:10px 0">Your Discord username (trigger user / bot owner / server admin only)<input name="confirm" style="width:100%;box-sizing:border-box;margin-top:4px;padding:10px;border-radius:10px;border:1px solid #475569;background:#0f172a;color:#fff"></label>` : "";
      const form = `<form method="post" action="${PRIVATE_DM_CONTROL_PATH}?k=${encodeURIComponent(token)}&amp;a=${esc(action)}">${confirmField}<button type="submit">${label}</button></form>`;
      if (action === "d") {
        return sendHtml(response, 200, controlPage("Delete this reply?", scope === "public"
          ? "Only the person who triggered this reply, the bot owner, or a server admin may delete it."
          : "One more tap and the reply is gone.", form));
      }
      const auto = `<script>document.querySelector('form').submit();</script>`;
      return sendHtml(response, 200, controlPage(action === "a" ? "Adult Mode" : action === "v" ? "Voice replies" : "Special GIF", "Toggling… if nothing happens, tap the button.", form + auto));
    }
    if (request.method !== "POST") {
      return sendHtml(response, 405, controlPage("Method not allowed", "Open the link normally from Discord."));
    }
    const formBody = await (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk as Buffer));
      return new URLSearchParams(Buffer.concat(chunks).toString("utf8").slice(0, 8192));
    })();
    const botToken = env.DISCORD_BOT_TOKEN?.trim() ?? "";
    if (!botToken) {
      return sendHtml(response, 503, controlPage("Not configured", "The bot token is not provisioned on this node yet."));
    }
    const fetchImpl = this.options.fetchImpl ?? fetch;
    try {
      const allowedClicker = async (): Promise<boolean> => {
        if (scope !== "public") return true;
        const store = this.options.devStore ?? await loadPrivateDmDevStore();
        const state = store ? await loadPrivateDmState(store, scope).catch(() => undefined) : undefined;
        return isOwnerAdminConfirm(formBody.get("confirm") ?? "", state?.embedSettings, payload.un);
      };
      if (action === "s") {
        if (!await allowedClicker()) {
          return sendHtml(response, 403, controlPage("Owner/admin only ⚙️",
            "Settings need the bot owner or a server admin username. Nothing was changed."));
        }
        const store = this.options.devStore ?? await loadPrivateDmDevStore();
        if (!store) return sendHtml(response, 503, controlPage("Settings store unavailable", "The dev-store is not reachable right now; nothing was changed."));
        const https = (v: string | null) => { const t = (v ?? "").trim(); return t.startsWith("https://") && t.length <= 2048 ? t : undefined; };
        const list = (v: string | null, max = 20) => [...new Set((v ?? "").split(",").map((x) => x.trim()).filter(Boolean))].slice(0, max);
        const colorHex = /^#([0-9a-f]{6})$/i.exec((formBody.get("color") ?? "").trim())?.[1];
        const settings: EmbedSettings = {
          ...(colorHex ? { color: Number.parseInt(colorHex, 16) } : {}),
          ...((formBody.get("ownerName") ?? "").trim() ? { ownerName: (formBody.get("ownerName") ?? "").trim().slice(0, 80) } : {}),
          ...(https(formBody.get("ownerAvatarUrl")) ? { ownerAvatarUrl: https(formBody.get("ownerAvatarUrl")) } : {}),
          ...(https(formBody.get("idleAvatarUrl")) ? { idleAvatarUrl: https(formBody.get("idleAvatarUrl")) } : {}),
          ...(list(formBody.get("aliases"), 3).length ? { aliases: list(formBody.get("aliases"), 3) } : {}),
          ...(list(formBody.get("adminUsernames")).length ? { adminUsernames: list(formBody.get("adminUsernames")) } : {}),
          ...(list(formBody.get("athenaInterests")).length ? { athenaInterests: list(formBody.get("athenaInterests")) } : {}),
          ...(list(formBody.get("stellaInterests")).length ? { stellaInterests: list(formBody.get("stellaInterests")) } : {}),
          ...(https(formBody.get("athenaAvatarUrl")) ? { athenaAvatarUrl: https(formBody.get("athenaAvatarUrl")) } : {}),
          ...(https(formBody.get("stellaAvatarUrl")) ? { stellaAvatarUrl: https(formBody.get("stellaAvatarUrl")) } : {}),
          ...(https(formBody.get("athenaHandoffAvatarUrl")) ? { athenaHandoffAvatarUrl: https(formBody.get("athenaHandoffAvatarUrl")) } : {}),
          ...(https(formBody.get("stellaHandoffAvatarUrl")) ? { stellaHandoffAvatarUrl: https(formBody.get("stellaHandoffAvatarUrl")) } : {}),
        };
        await savePrivateDmStatePatch(store,
          { embedSettings: settings, voiceEnabled: formBody.get("voice") === "1" }, scope);
        return sendHtml(response, 200, controlPage("Settings saved ⚙️",
          "New replies use the new color, branding, aliases, and voice setting. You can close this tab."));
      }
      if (action === "d") {
        if (!await allowedClicker()) {
          return sendHtml(response, 403, controlPage("Not your reply to delete 🗑️",
            "Only the trigger user, bot owner, or a server admin may delete this. Nothing was changed."));
        }
        if (await deleteDiscordMessage(botToken, payload.c, payload.m, fetchImpl)) {
          return sendHtml(response, 200, controlPage("Deleted 🗑️", "That reply is gone. You can close this tab."));
        }
        return sendHtml(response, 502, controlPage("Delete failed", "Discord would not delete that reply. Try again in a moment."));
      }
      if (action === "v") {
        const store = this.options.devStore ?? await loadPrivateDmDevStore();
        if (!store) return sendHtml(response, 503, controlPage("Voice store unavailable", "The dev-store is not reachable right now; nothing was changed."));
        const state = await loadPrivateDmState(store, scope);
        const nextVoice = !state.voiceEnabled;
        // Patch-save + read-back (whole-record saves clobbered
        // concurrent gateway/gallery writes — toggles "not sticking").
        let savedVoice = await savePrivateDmStatePatch(store, { voiceEnabled: nextVoice }, scope);
        if (Boolean(savedVoice.voiceEnabled) !== nextVoice) {
          savedVoice = await savePrivateDmStatePatch(store, { voiceEnabled: nextVoice }, scope);
        }
        if (Boolean(savedVoice.voiceEnabled) !== nextVoice) {
          return sendHtml(response, 502, controlPage("Voice toggle didn't save",
            "Storage didn't confirm the change, so voice replies are unchanged. Tap 🔊 once more."));
        }
        const current = await discordRest(botToken, "GET", `/channels/${payload.c}/messages/${payload.m}`, undefined, fetchImpl);
        if (current.status === 200) {
          const embeds = recordOf(current.body)?.embeds;
          const embed = (Array.isArray(embeds) ? recordOf(embeds[0]) : undefined) as DiscordEmbed | undefined;
          if (embed) {
            const field = buildControlField({ baseUrl: privateDmControlBaseUrl(env), channelId: payload.c, messageId: payload.m, gifEnabled: state.gifEnabled, adultMode: Boolean(state.adultMode), voiceEnabled: nextVoice, ...(state.gifMessageId ? { gifMessageId: state.gifMessageId } : {}), secret, scope, ...(payload.un ? { triggerUsernameHash: payload.un } : {}) });
            await patchEmbedMessage(botToken, payload.c, payload.m, attachControls(embed, field), fetchImpl);
          }
        }
        return sendHtml(response, 200, controlPage(nextVoice ? "Voice replies ON 🔊" : "Voice replies OFF 🔇", nextVoice ? "Every reply now also arrives as a spoken voice note, until you tap 🔊 again." : "Replies are text-only again."));
      }
      if (action === "a") {
        const store = this.options.devStore ?? await loadPrivateDmDevStore();
        if (!store) return sendHtml(response, 503, controlPage("Adult Mode store unavailable", "The dev-store is not reachable right now; nothing was changed."));
        const state = await loadPrivateDmState(store, scope);
        const nextAdult = !state.adultMode;
        // Persist before patching the embed: a DM arriving in the patch
        // window must already read the new state, or its reply (and its
        // persist-merge) resurrects the old toggle.
        let savedAdult = await savePrivateDmStatePatch(store, { adultMode: nextAdult }, scope);
        if (Boolean(savedAdult.adultMode) !== nextAdult) {
          savedAdult = await savePrivateDmStatePatch(store, { adultMode: nextAdult }, scope);
        }
        if (Boolean(savedAdult.adultMode) !== nextAdult) {
          return sendHtml(response, 502, controlPage("Adult Mode toggle didn't save",
            "Storage didn't confirm the change, so Adult Mode is unchanged. Tap the lock once more."));
        }
        const current = await discordRest(botToken, "GET", `/channels/${payload.c}/messages/${payload.m}`, undefined, fetchImpl);
        if (current.status === 200) {
          const embeds = recordOf(current.body)?.embeds;
          const embed = (Array.isArray(embeds) ? recordOf(embeds[0]) : undefined) as DiscordEmbed | undefined;
          if (embed) {
            const field = buildControlField({ baseUrl: privateDmControlBaseUrl(env), channelId: payload.c, messageId: payload.m, gifEnabled: state.gifEnabled, adultMode: nextAdult, voiceEnabled: Boolean(state.voiceEnabled), ...(state.gifMessageId ? { gifMessageId: state.gifMessageId } : {}), secret, scope, ...(payload.un ? { triggerUsernameHash: payload.un } : {}) });
            await patchEmbedMessage(botToken, payload.c, payload.m, attachControls(embed, field), fetchImpl);
          }
        }
        return sendHtml(response, 200, controlPage(nextAdult ? "Adult Mode ON 🔞" : "Adult Mode OFF 🔒", nextAdult ? "Adult messages now go only to the adult-capable lane with its own memory — never the standard providers." : "Back to the standard lane and standard memory. Adult context stays isolated."));
      }
      // Public GIF (MT 2026-12-22): anyone may open it to see what
      // the owner is showing off; it auto-recloses after ~65s and
      // new public replies always start closed. No persisted toggle.
      if (scope === "public") {
        const store = this.options.devStore ?? await loadPrivateDmDevStore();
        if (!store) return sendHtml(response, 503, controlPage("GIF store unavailable", "The dev-store is not reachable right now; nothing was changed."));
        const state = await loadPrivateDmState(store, scope);
        const current = await discordRest(botToken, "GET", `/channels/${payload.c}/messages/${payload.m}`, undefined, fetchImpl);
        if (current.status === 404) return sendHtml(response, 200, controlPage("Already gone", "That reply no longer exists."));
        if (current.status !== 200) return sendHtml(response, 502, controlPage("Toggle failed", `Discord answered HTTP ${current.status}. Try again in a moment.`));
        const embeds = recordOf(current.body)?.embeds;
        const embed = (Array.isArray(embeds) ? recordOf(embeds[0]) : undefined) as DiscordEmbed | undefined;
        if (!embed) return sendHtml(response, 200, controlPage("Nothing to toggle", "That message has no embed to update."));
        const strip = (open: boolean) => buildControlField({
          baseUrl: privateDmControlBaseUrl(env), channelId: payload.c, messageId: payload.m,
          gifEnabled: open, voiceEnabled: Boolean(state.voiceEnabled),
          ...(state.gifMessageId ? { gifMessageId: state.gifMessageId } : {}),
          ...(payload.un ? { triggerUsernameHash: payload.un } : {}), secret, scope,
        });
        const slotAttachmentId = (state.gallery ?? []).find((i) => i.messageId === state.gifMessageId)?.attachmentId;
        const isOpen = Boolean(embed.image?.url) && (
          urlPath(embed.image!.url).endsWith("/special.gif")
          || (slotAttachmentId !== undefined && urlPath(embed.image!.url).includes(`/${slotAttachmentId}/`))
          || (state.gifUrl !== undefined && urlPath(embed.image!.url) === urlPath(state.gifUrl)));
        if (isOpen) {
          const closed = applyGifToEmbed(embed, null,
            { ...(state.gifMessageId ? { gifMessageId: state.gifMessageId } : {}), ...(state.gifUrl ? { previousGifUrl: state.gifUrl } : {}) });
          await patchEmbedMessage(botToken, payload.c, payload.m, attachControls(closed, strip(false)), fetchImpl);
          return sendHtml(response, 200, controlPage("Special GIF closed 🚫", "Done — head back to Discord."));
        }
        const resolved = await resolveShownGif(botToken, state, payload.c, fetchImpl);
        if (!resolved) return sendHtml(response, 200, controlPage("No special GIF yet", "No public special GIF is set yet."));
        const opened = applyGifToEmbed(embed, resolved.url, { gifMessageId: resolved.messageId });
        if (!await patchEmbedMessage(botToken, payload.c, payload.m, attachControls(opened, strip(true)), fetchImpl)) {
          return sendHtml(response, 502, controlPage("GIF didn't open", "Discord would not update this reply. Try again in a moment."));
        }
        const key = `${payload.c}/${payload.m}`;
        const prior = publicGifRecloseTimers.get(key);
        if (prior) clearTimeout(prior);
        const timer = setTimeout(() => {
          publicGifRecloseTimers.delete(key);
          void (async () => {
            const fresh = await discordRest(botToken, "GET", `/channels/${payload.c}/messages/${payload.m}`, undefined, fetchImpl).catch(() => undefined);
            const list = recordOf(fresh?.body)?.embeds;
            const live = (Array.isArray(list) ? recordOf(list[0]) : undefined) as DiscordEmbed | undefined;
            if (!live?.image?.url) return;
            const closed = applyGifToEmbed(live, null,
              { gifMessageId: resolved.messageId, previousGifUrl: resolved.url });
            await patchEmbedMessage(botToken, payload.c, payload.m, attachControls(closed, strip(false)), fetchImpl).catch(() => false);
          })();
        }, 65_000);
        timer.unref?.();
        publicGifRecloseTimers.set(key, timer);
        return sendHtml(response, 200, controlPage("Special GIF open 🎞️",
          "It closes itself in about a minute. Head back to Discord."));
      }
      // GIF toggle: flip the persisted slot, then edit this embed.
      const store = this.options.devStore ?? await loadPrivateDmDevStore();
      if (!store) {
        return sendHtml(response, 503, controlPage("GIF store unavailable", "The dev-store is not reachable right now; nothing was changed."));
      }
      const state = await loadPrivateDmState(store, scope);
      let gifMessageId = state.gifMessageId ?? payload.g;
      let gifChannelId = state.gifChannelId;
      const nextEnabled = !state.gifEnabled;
      let gifUrl: string | undefined;
      if (nextEnabled) {
        // Slot message may be deleted / mis-channeled (404 on toggle
        // ON while OFF worked): fall back to archived gallery GIFs
        // and re-point the slot at the one that resolves.
        const resolved = await resolveShownGif(botToken,
          { ...state, ...(gifMessageId ? { gifMessageId } : {}) }, payload.c, fetchImpl);
        if (!resolved) {
          if (!gifMessageId && !(state.gallery ?? []).some((i) => i.kind === "gif")) {
            return sendHtml(response, 200, controlPage("No special GIF yet", "Send Athena a video or GIF in your DMs and she will keep it as the special GIF."));
          }
          // Every stored GIF is gone from Discord: clear the dead
          // slot so the toggle stops 404ing, and say so honestly.
          const cleared = { ...state, gifEnabled: false };
          delete cleared.gifMessageId; delete cleared.gifUrl; delete cleared.gifChannelId;
          await savePrivateDmState(store, cleared, scope).catch(() => undefined);
          return sendHtml(response, 200, controlPage("That GIF is gone", "The stored GIF was deleted from Discord, so I cleared the slot. Send a new video or GIF and it becomes the special GIF."));
        }
        gifUrl = resolved.url;
        gifMessageId = resolved.messageId;
        gifChannelId = resolved.channelId;
      }
      const current = await discordRest(botToken, "GET",
        `/channels/${payload.c}/messages/${payload.m}`, undefined, fetchImpl);
      if (current.status === 404) {
        return sendHtml(response, 200, controlPage("Already gone", "That reply no longer exists."));
      }
      if (current.status !== 200) {
        return sendHtml(response, 502, controlPage("Toggle failed", `Discord answered HTTP ${current.status}. Try again in a moment.`));
      }
      const embeds = recordOf(current.body)?.embeds;
      const embed = (Array.isArray(embeds) ? recordOf(embeds[0]) : undefined) as DiscordEmbed | undefined;
      if (!embed) {
        return sendHtml(response, 200, controlPage("Nothing to toggle", "That message has no embed to update."));
      }
      const withGif = applyGifToEmbed(embed, nextEnabled ? gifUrl! : null,
        { ...(gifMessageId ? { gifMessageId } : {}), ...(state.gifUrl ? { previousGifUrl: state.gifUrl } : {}) });
      const field = buildControlField({
        baseUrl: privateDmControlBaseUrl(env), channelId: payload.c, messageId: payload.m,
        gifEnabled: nextEnabled, adultMode: Boolean(state.adultMode), voiceEnabled: Boolean(state.voiceEnabled), ...(gifMessageId ? { gifMessageId } : {}), secret, scope,
      });
      // Persist before patching the embed (same race as Adult Mode): a
      // DM arriving while we patch must read the new gifEnabled, or its
      // reply shows the GIF again and its persist-merge writes the old
      // value back over this hide.
      await savePrivateDmState(store, {
        ...state, gifEnabled: nextEnabled,
        ...(gifMessageId ? { gifMessageId } : {}),
        ...(gifChannelId ? { gifChannelId } : {}),
        ...(gifUrl ? { gifUrl } : {}),
      }, scope);
      const patchedOk = await patchEmbedMessage(botToken, payload.c, payload.m, attachControls(withGif, field), fetchImpl);
      if (!patchedOk) {
        return sendHtml(response, 502, controlPage("Toggle saved, embed not updated", "The GIF setting was saved, but Discord would not update this reply. Your next message will use the new setting."));
      }
      return sendHtml(response, 200, controlPage(
        nextEnabled ? "Special GIF on 🎞️" : "Special GIF off 🚫",
        "Done — head back to Discord. You can close this tab."));
    } catch (error) {
      console.error("[private-dm-control] action failed:", error instanceof Error ? error.message : "unknown error");
      return sendHtml(response, 502, controlPage("Something went wrong", "Nothing was changed. Try again in a moment."));
    }
  }
}
