import { DatabaseSync } from "node:sqlite";
import { randomUUID, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { LoungeChatCommandV1 } from "./lounge-media-lanes.js";
import type { DshStellaAvatarGestureV1 } from "./lounge-avatar.js";

/**
 * Stella actually hosting (Wave 3, gap #3) + !say / !img lanes (gap #17).
 *
 * Min-max: Node 1 holds a tiny speech queue + one image slot only. The
 * Restream browser source does the speaking (speechSynthesis) and renders
 * the image; Pollinations generates !img art on their server. No LiveKit
 * room, no TTS provider bill, no audio files stored.
 *
 * Protect-the-live-Lounge rules baked in:
 * - Stella speaks ONLY on events/commands. Ambient hosting lines are
 *   opt-in via LOUNGE_STELLA_AMBIENT=1 (default off, >=15 min apart).
 * - Sane volume (0.55) is advertised in state; the overlay honors it.
 * - Per-user cooldowns (!say 45s, !img 90s), queue cap, link/mention
 *   stripping, stale-speech expiry, mod !hush / !stella quiet.
 * - Everything degrades to idle placeholder: empty queue = silent Stella.
 *
 * Reactions arrive two ways, both behind the existing shared command
 * credential: chat-gateway forwards `!stellaevent <kind>|<actor>|<detail>`
 * through the media command ingress (check-in, pack/showcase), and other
 * lanes (money/EventSub raid/follow/sub/cheer) can POST
 * /api/lounge/stella/event. Media-lane successes (song, votebump, movie)
 * react in-process via the command observer. Twitch chat plugs into the
 * same ingress after bot OAuth; Discord is the live lane today.
 */

export type LoungeStellaEventKindV1 =
  | "checkin" | "pack" | "showcase" | "votebump" | "spotlight"
  | "raid" | "follow" | "subscribe" | "cheer" | "gift"
  | "song" | "movie" | "game" | "welcome";

export interface LoungeStellaSpeechV1 {
  id: string;
  text: string;
  kind: string;
  gesture: DshStellaAvatarGestureV1;
  topic: string;
  by: string;
  queuedAt: string;
  /** Rough spoken duration; overlay ack + server min-age derive from it. */
  estMs: number;
}

export interface LoungeStellaImageV1 {
  id: string;
  url: string;
  prompt: string;
  by: string;
  shownAt: string;
  expiresAt: string;
}

export interface LoungeStellaViewV1 {
  schemaVersion: 1;
  tenantId: string;
  speaking: boolean;
  muted: boolean;
  gesture: DshStellaAvatarGestureV1 | null;
  headline: string;
  current: LoungeStellaSpeechV1 | null;
  queueLength: number;
  image: LoungeStellaImageV1 | null;
  tts: { engine: "browser"; volume: number; rate: number };
  ambientEnabled: boolean;
  updatedAt: string;
}

interface StoredStella {
  queue: LoungeStellaSpeechV1[];
  image: LoungeStellaImageV1 | null;
  muted: boolean;
  lastTopic: string;
  cooldowns: Record<string, number>;
  lastReactAt: Record<string, number>;
  seenEvents: string[];
  lastAmbientAt: number;
  ambientIndex: number;
  updatedAt: string;
}

export interface DshLoungeStellaOptions {
  databasePath?: string;
  now?: () => string;
  commandCredential?: string;
  ambientEnabled?: boolean;
  ambientIntervalMs?: number;
  /** Test hook: override the per-item advance min-age. */
  advanceMinAgeMs?: number;
}

const SANDBOX_TENANT = "spacemountainlive";
const QUEUE_MAX = 8;
const SAY_MAX_CHARS = 160;
const SAY_COOLDOWN_MS = 45_000;
const IMG_MAX_CHARS = 180;
const IMG_COOLDOWN_MS = 90_000;
const IMG_TTL_MS = 120_000;
const SPEECH_STALE_MS = 3 * 60_000;
const TTS_VOLUME = 0.55;
const REACT_COOLDOWN_MS: Record<string, number> = {
  checkin: 60_000, pack: 45_000, showcase: 45_000, votebump: 20_000,
  spotlight: 20_000, raid: 10_000, follow: 15_000, subscribe: 10_000,
  cheer: 10_000, gift: 10_000, song: 90_000, movie: 90_000, game: 60_000,
  welcome: 60_000,
};
const PRIORITY_KINDS = new Set(["raid", "subscribe", "cheer", "gift"]);
const AMBIENT_LINES = [
  "Stella here, keeping the lounge lights on. Say hello, check in, or drop a song request.",
  "The Lounge runs on the community: !checkin for points, !pack for cards, !votebump to spotlight a creator.",
  "SpaceMountainLive is a showcase of the whole ecosystem working together. Thanks for hanging out aboard.",
  "Feeling lucky? !gamble, !roll, and the raffle are live. Feeling creative? Try !img with a prompt.",
];

export class DshLoungeStella {
  private readonly db: DatabaseSync | null;
  private readonly memory = new Map<string, StoredStella>();
  private readonly now: () => string;
  private readonly commandCredential: string;
  private readonly ambientEnabled: boolean;
  private readonly ambientIntervalMs: number;
  private readonly advanceMinAgeMs: number | undefined;

  constructor(options: DshLoungeStellaOptions = {}) {
    this.now = options.now ?? (() => new Date().toISOString());
    this.commandCredential = (options.commandCredential
      ?? process.env.LOUNGE_COMMAND_CREDENTIAL
      ?? process.env.DSH_SERVICE_SECRET
      ?? process.env.DSH_WORKER_CREDENTIAL
      ?? "").trim();
    this.ambientEnabled = options.ambientEnabled ?? process.env.LOUNGE_STELLA_AMBIENT === "1";
    this.ambientIntervalMs = Math.max(15 * 60_000, options.ambientIntervalMs ?? 20 * 60_000);
    this.advanceMinAgeMs = options.advanceMinAgeMs;
    if (options.databasePath) {
      this.db = new DatabaseSync(options.databasePath, { timeout: 5_000 });
      this.db.exec("PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS dsh_lounge_stella(tenant_id TEXT PRIMARY KEY, body TEXT NOT NULL) STRICT;");
    } else {
      this.db = null;
    }
  }

  close() { this.db?.close(); }

  view(tenantIdRaw: string): LoungeStellaViewV1 {
    const tenantId = cleanTenant(tenantIdRaw);
    const stored = this.load(tenantId);
    this.prune(stored);
    this.maybeAmbient(tenantId, stored);
    const current = stored.queue[0] ?? null;
    return {
      schemaVersion: 1,
      tenantId,
      speaking: Boolean(current),
      muted: stored.muted,
      gesture: current?.gesture ?? null,
      headline: current?.topic ?? stored.lastTopic ?? "Stella is hosting",
      current,
      queueLength: stored.queue.length,
      image: stored.image,
      tts: { engine: "browser", volume: TTS_VOLUME, rate: 1.02 },
      ambientEnabled: this.ambientEnabled,
      updatedAt: stored.updatedAt,
    };
  }

  /** Commands the media/games lanes don't own: !say, !img, !hush, !stella, !stellaevent. */
  handleCommand(command: LoungeChatCommandV1): { handled: boolean; ok: boolean; reply: string | null } {
    const text = String(command.text ?? "").trim();
    const match = /^!([a-z]+)\b\s*(.*)$/i.exec(text);
    if (!match) return { handled: false, ok: false, reply: null };
    const name = match[1]!.toLowerCase();
    const arg = (match[2] ?? "").trim();
    const tenantId = cleanTenant(command.tenantId);
    const userId = String(command.userId ?? "").trim().slice(0, 120);
    const displayName = String(command.displayName ?? userId).trim().slice(0, 80) || userId;
    const privileged = command.isMod === true || command.isOwner === true;
    if (!["say", "img", "hush", "stella", "stellaevent"].includes(name)) {
      return { handled: false, ok: false, reply: null };
    }
    if (!userId) return { handled: true, ok: false, reply: "Command needs a user identity." };
    const stored = this.load(tenantId);
    this.prune(stored);

    if (name === "stellaevent") {
      // Internal lane only: chat-gateway forwards this after a real event.
      // It is never in the user-facing command directory or media set, so
      // a viewer typing it in Discord/Twitch never reaches this ingress.
      const [kind, actor, detail] = arg.split("|").map(part => part.trim());
      const reacted = this.react(tenantId, kind ?? "", actor ?? "", detail ?? "");
      return { handled: true, ok: reacted, reply: null };
    }

    if (name === "hush" || (name === "stella" && /^(quiet|mute|off)$/i.test(arg))) {
      if (!privileged) return { handled: true, ok: false, reply: "Only a mod can hush Stella." };
      stored.queue = [];
      stored.muted = true;
      this.save(tenantId, stored);
      return { handled: true, ok: true, reply: "Stella is quiet. A mod can bring her back with !stella on." };
    }
    if (name === "stella" && /^(on|unmute|wake)$/i.test(arg)) {
      if (!privileged) return { handled: true, ok: false, reply: "Only a mod can wake Stella." };
      stored.muted = false;
      this.save(tenantId, stored);
      this.enqueue(tenantId, stored, { text: "Stella back on the bridge. What did I miss, crew?", kind: "welcome", gesture: "wave", topic: "Stella is hosting", by: displayName });
      return { handled: true, ok: true, reply: "Stella is back on the bridge." };
    }
    if (name === "stella") {
      const view = this.view(tenantId);
      return { handled: true, ok: true, reply: view.muted
        ? "Stella is quiet right now (mod !stella on to wake her)."
        : `Stella is hosting the Lounge${view.speaking ? ` — currently saying: "${view.current!.text}"` : ""}. Try !say <text> or !img <prompt>.` };
    }

    if (name === "say") {
      const spoken = sanitizeSpeech(arg).slice(0, SAY_MAX_CHARS).trim();
      if (spoken.length < 2) return { handled: true, ok: false, reply: "Usage: !say <text> — Stella reads it aloud in the Lounge (links stripped)." };
      if (stored.muted) return { handled: true, ok: false, reply: "Stella is quiet right now — a mod can wake her with !stella on." };
      const wait = this.cooldownWait(stored, `say:${userId}`, SAY_COOLDOWN_MS);
      if (wait > 0 && !privileged) return { handled: true, ok: false, reply: `!say cooldown — try again in ${Math.ceil(wait / 1000)}s.` };
      if (stored.queue.length >= QUEUE_MAX) return { handled: true, ok: false, reply: "Stella's speech queue is full — give her a moment." };
      stored.cooldowns[`say:${userId}`] = Date.parse(this.now());
      const position = this.enqueue(tenantId, stored, {
        text: `${displayName} says: ${spoken}`, kind: "say", gesture: "wave",
        topic: `${displayName} via !say`, by: displayName,
      });
      return { handled: true, ok: true, reply: position <= 1
        ? `Stella is saying it now, ${displayName}.`
        : `Queued for Stella at #${position}, ${displayName}.` };
    }

    // !img — Pollinations generates on their server; overlay just shows it.
    const prompt = sanitizeSpeech(arg).slice(0, IMG_MAX_CHARS).trim();
    if (prompt.length < 3) return { handled: true, ok: false, reply: "Usage: !img <prompt> — Stella puts generated art on the Lounge screen." };
    const wait = this.cooldownWait(stored, `img:${userId}`, IMG_COOLDOWN_MS);
    if (wait > 0 && !privileged) return { handled: true, ok: false, reply: `!img cooldown — try again in ${Math.ceil(wait / 1000)}s.` };
    stored.cooldowns[`img:${userId}`] = Date.parse(this.now());
    const seed = Math.abs(hashCode(`${tenantId}:${userId}:${prompt}:${this.now()}`)) % 1_000_000;
    stored.image = {
      id: randomUUID(),
      url: `https://image.pollinations.ai/prompt/${encodeURIComponent(prompt)}?width=1280&height=720&nologo=true&seed=${seed}`,
      prompt, by: displayName, shownAt: this.now(),
      expiresAt: new Date(Date.parse(this.now()) + IMG_TTL_MS).toISOString(),
    };
    this.save(tenantId, stored);
    return { handled: true, ok: true, reply: `Stella is putting "${prompt}" on the Lounge screen, ${displayName} (art by Pollinations, ~2 min).` };
  }

  /**
   * React to a Lounge event with a spoken line + gesture. Returns false
   * when muted, cooling down, or the kind is unknown — silence is fine.
   */
  react(tenantIdRaw: string, kindRaw: string, actorRaw = "", detailRaw = "", eventId = ""): boolean {
    const tenantId = cleanTenant(tenantIdRaw);
    const kind = String(kindRaw ?? "").trim().toLowerCase();
    const line = reactionLine(kind, sanitizeName(actorRaw), sanitizeSpeech(detailRaw).slice(0, 90));
    if (!line) return false;
    const stored = this.load(tenantId);
    this.prune(stored);
    if (stored.muted) return false;
    const nowMs = Date.parse(this.now());
    if (eventId) {
      if (stored.seenEvents.includes(eventId)) return false;
      stored.seenEvents = [...stored.seenEvents.slice(-49), eventId];
    }
    const cooldown = REACT_COOLDOWN_MS[kind] ?? 60_000;
    if (nowMs - (stored.lastReactAt[kind] ?? 0) < cooldown) { this.save(tenantId, stored); return false; }
    if (stored.queue.length >= QUEUE_MAX) return false;
    stored.lastReactAt[kind] = nowMs;
    this.enqueue(tenantId, stored, { text: line.text, kind, gesture: line.gesture, topic: line.topic, by: "stella" }, PRIORITY_KINDS.has(kind));
    return true;
  }

  /** Overlay finished speaking the head item; advance only that item. */
  advance(tenantIdRaw: string, itemId: string): LoungeStellaViewV1 {
    const tenantId = cleanTenant(tenantIdRaw);
    const stored = this.load(tenantId);
    this.prune(stored);
    const head = stored.queue[0];
    if (head && head.id === itemId) {
      const minAge = this.advanceMinAgeMs ?? Math.min(head.estMs * 0.6, 20_000);
      if (Date.parse(this.now()) - Date.parse(head.queuedAt) >= minAge) {
        stored.queue.shift();
        stored.lastTopic = head.topic;
        this.save(tenantId, stored);
      }
    }
    return this.view(tenantId);
  }

  async handleHttp(request: IncomingMessage, response: ServerResponse, url: URL): Promise<boolean> {
    const path = url.pathname;
    const isAdvance = path === "/apps/discord-stream-hub/api/lounge/stella/advance" || path === "/api/discord-stream-hub/lounge/stella/advance";
    const isEvent = path === "/apps/discord-stream-hub/api/lounge/stella/event" || path === "/api/discord-stream-hub/lounge/stella/event";
    if (!isAdvance && !isEvent) return false;
    try {
      if (request.method !== "POST") { sendJson(response, 405, { error: "method_not_allowed" }); return true; }
      const body = await readJsonBody(request);
      if (isAdvance) {
        // Same trust shape as music advance: unauthenticated, but it can
        // only retire the exact head item after its min-age.
        sendJson(response, 200, { stella: this.advance(String(body.tenant ?? SANDBOX_TENANT), String(body.itemId ?? "")) });
        return true;
      }
      if (this.commandCredential.length < 16) {
        sendJson(response, 503, { error: "command_ingress_unconfigured" });
        return true;
      }
      if (!bearerMatches(request.headers.authorization, this.commandCredential)) {
        sendJson(response, 401, { error: "unauthorized" });
        return true;
      }
      const reacted = this.react(
        String(body.tenant ?? SANDBOX_TENANT), String(body.kind ?? ""),
        String(body.actor ?? ""), String(body.detail ?? ""), String(body.eventId ?? "").slice(0, 180),
      );
      sendJson(response, 200, { reacted, stella: this.view(String(body.tenant ?? SANDBOX_TENANT)) });
      return true;
    } catch (error) {
      sendJson(response, 400, { error: error instanceof Error ? error.message.slice(0, 200) : "bad_request" });
      return true;
    }
  }

  private enqueue(tenantId: string, stored: StoredStella, input: { text: string; kind: string; gesture: DshStellaAvatarGestureV1; topic: string; by: string }, priority = false): number {
    const text = input.text.slice(0, 280);
    const item: LoungeStellaSpeechV1 = {
      id: randomUUID(), text, kind: input.kind, gesture: input.gesture,
      topic: input.topic.slice(0, 120), by: input.by.slice(0, 80),
      queuedAt: this.now(), estMs: Math.min(30_000, Math.max(2_500, text.length * 75)),
    };
    if (priority && stored.queue.length > 1) stored.queue.splice(1, 0, item);
    else stored.queue.push(item);
    stored.lastTopic = item.topic;
    this.save(tenantId, stored);
    return stored.queue.indexOf(item) + 1;
  }

  private maybeAmbient(tenantId: string, stored: StoredStella) {
    if (!this.ambientEnabled || stored.muted || stored.queue.length > 0) return;
    const nowMs = Date.parse(this.now());
    if (stored.lastAmbientAt === 0) {
      // First sight after enable: start the clock, don't speak on boot.
      stored.lastAmbientAt = nowMs;
      this.save(tenantId, stored);
      return;
    }
    if (nowMs - stored.lastAmbientAt < this.ambientIntervalMs) return;
    stored.lastAmbientAt = nowMs;
    const text = AMBIENT_LINES[stored.ambientIndex % AMBIENT_LINES.length]!;
    stored.ambientIndex += 1;
    this.enqueue(tenantId, stored, { text, kind: "ambient", gesture: "wave", topic: "Stella is hosting", by: "stella" });
  }

  private cooldownWait(stored: StoredStella, key: string, cooldownMs: number): number {
    return Math.max(0, cooldownMs - (Date.parse(this.now()) - (stored.cooldowns[key] ?? 0)));
  }

  private prune(stored: StoredStella) {
    const nowMs = Date.parse(this.now());
    if (!Number.isFinite(nowMs)) return;
    stored.queue = stored.queue.filter(item => nowMs - Date.parse(item.queuedAt) <= SPEECH_STALE_MS);
    if (stored.image && Date.parse(stored.image.expiresAt) <= nowMs) stored.image = null;
    for (const [key, at] of Object.entries(stored.cooldowns)) {
      if (nowMs - at > IMG_COOLDOWN_MS) delete stored.cooldowns[key];
    }
  }

  private load(tenantId: string): StoredStella {
    if (this.db) {
      const row = this.db.prepare("SELECT body FROM dsh_lounge_stella WHERE tenant_id=?").get(tenantId) as { body: string } | undefined;
      if (row) return { ...emptyStored(this.now()), ...(JSON.parse(row.body) as StoredStella) };
    }
    return this.memory.get(tenantId) ?? emptyStored(this.now());
  }

  private save(tenantId: string, stored: StoredStella) {
    stored.updatedAt = this.now();
    if (this.db) {
      this.db.prepare("INSERT INTO dsh_lounge_stella(tenant_id,body) VALUES(?,?) ON CONFLICT(tenant_id) DO UPDATE SET body=excluded.body").run(tenantId, JSON.stringify(stored));
    } else {
      this.memory.set(tenantId, stored);
    }
  }
}

function emptyStored(now: string): StoredStella {
  return { queue: [], image: null, muted: false, lastTopic: "Stella is hosting", cooldowns: {}, lastReactAt: {}, seenEvents: [], lastAmbientAt: 0, ambientIndex: 0, updatedAt: now };
}

function reactionLine(kind: string, actor: string, detail: string): { text: string; gesture: DshStellaAvatarGestureV1; topic: string } | null {
  const name = actor || "crew";
  switch (kind) {
    case "checkin": return { text: `Welcome aboard, ${name}! Check-in logged — glad you're in the Lounge.`, gesture: "wave", topic: `${name} checked in` };
    case "pack": return { text: `Nice pull, ${name}!${detail ? ` ${detail} is on the board.` : " That pack is on the board."}`, gesture: "jump", topic: `${name} opened a pack` };
    case "showcase": return { text: `Look at that card from ${name}!${detail ? ` ${detail} takes the spotlight.` : ""}`, gesture: "jump", topic: `${name} showcased a card` };
    case "votebump": return { text: `The votes are in${detail ? ` for ${detail}` : ""} — welcome to the Spotlight! Stella approves.`, gesture: "wave", topic: "Spotlight vote won" };
    case "spotlight": return { text: `${detail || "A creator"} is in the Lounge Spotlight. Go show them some love, crew!`, gesture: "wave", topic: "Spotlight updated" };
    case "raid": return { text: `Raid incoming! Welcome ${name}${detail ? ` and ${detail}` : ""} aboard SpaceMountainLive — grab a seat, Stella has the bridge.`, gesture: "jump", topic: `${name} raided the Lounge` };
    case "follow": return { text: `Welcome aboard, ${name}! Glad you found SpaceMountainLive — make yourself at home.`, gesture: "wave", topic: `${name} followed` };
    case "subscribe": return { text: `Big thanks to ${name} for the support. You're helping keep the Lounge lights on.`, gesture: "jump", topic: `${name} subscribed` };
    case "cheer": return { text: `That cheer from ${name} just sent extra energy through the Lounge. Thank you!`, gesture: "jump", topic: `${name} cheered` };
    case "gift": return { text: `${name} just gifted subscriptions to the Lounge crew. That is an incredible welcome aboard!`, gesture: "jump", topic: `${name} gifted subs` };
    case "song": return { text: `New track in the Lounge${detail ? ` from ${detail}` : ""}. Stella is vibing.`, gesture: "look-a", topic: "Music lane updated" };
    case "movie": return { text: `Movie request queued${detail ? `: ${detail}` : ""}. Popcorn crew, stand by.`, gesture: "waiting", topic: "Movie lane updated" };
    case "game": return { text: `${detail || "A Nebula game"} is live on the Lounge screen. Jump in, crew!`, gesture: "jump", topic: "Nebula game live" };
    case "welcome": return { text: `Welcome to the Lounge, ${name}!`, gesture: "wave", topic: "Welcome aboard" };
    default: return null;
  }
}

/** Speech-safe text: no links, no mass mentions, no control characters. */
export function sanitizeStellaSpeech(value: unknown): string {
  return sanitizeSpeech(String(value ?? ""));
}
function sanitizeSpeech(value: string): string {
  return value
    .replace(/https?:\/\/\S+/gi, "")
    .replace(/\bwww\.\S+/gi, "")
    .replace(/@(everyone|here)\b/gi, "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}
function sanitizeName(value: string): string {
  return sanitizeSpeech(value).replace(/[|]/g, " ").slice(0, 45).trim();
}
function cleanTenant(value: unknown): string {
  const tenant = String(value ?? SANDBOX_TENANT).trim() || SANDBOX_TENANT;
  if (!/^[A-Za-z0-9._:@/-]{1,200}$/.test(tenant)) throw new Error("Lounge tenant is invalid");
  return tenant;
}
function hashCode(value: string): number {
  let hash = 0;
  for (let i = 0; i < value.length; i++) hash = (hash * 31 + value.charCodeAt(i)) | 0;
  return hash;
}
function bearerMatches(header: string | undefined, credential: string): boolean {
  const presented = /^Bearer\s+(.+)$/i.exec(String(header ?? ""))?.[1]?.trim() ?? "";
  const a = Buffer.from(presented), b = Buffer.from(credential);
  return a.length === b.length && timingSafeEqual(a, b);
}
async function readJsonBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > 16_384) throw new Error("request body too large");
    chunks.push(chunk as Buffer);
  }
  if (!chunks.length) return {};
  const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  return parsed && typeof parsed === "object" ? parsed as Record<string, unknown> : {};
}
function sendJson(response: ServerResponse, status: number, body: unknown) {
  const bytes = Buffer.from(JSON.stringify(body));
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": bytes.length, "cache-control": "no-store", "x-content-type-options": "nosniff" });
  response.end(bytes);
}
