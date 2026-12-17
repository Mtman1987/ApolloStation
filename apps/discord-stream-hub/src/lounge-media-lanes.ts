import { DatabaseSync } from "node:sqlite";
import { gzipSync, gunzipSync } from "node:zlib";
import { randomUUID, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

/**
 * Lounge media lanes (Wave 1C): music `!sr`, Spotlight `!votebump`/`!bump`,
 * movies `!wr` (queue/search wiring only).
 *
 * Min-max doctrine: the tiny Hostless nodes hold queue state only. YouTube
 * and Twitch serve and render their own embeds inside the Restream browser
 * source; nothing is ripped, cached, captured, or transcoded here. The movie
 * lane never pulls the Xtream stream (max_connections=1, shared with Movie
 * Night): it queues the request and points at the existing Movie Night
 * search proxy path, with playback gated off until MT enables it.
 *
 * Command ingress is transport-agnostic. Discord and Twitch adapters both
 * normalize into LoungeChatCommandV1 and POST it with the shared command
 * credential; Twitch chat plugs in unchanged once the bot OAuth token lands.
 * Presentation state (Wave 2B, gap #16): mod `!brb [message]` / `!back`
 * flip the BRB fallback card in the same stored record, so the overlay,
 * status strip and marquee all read one state. Wave 1D's chat-gateway
 * `!brb` only flipped its own Node 2 mode flag; this Node 1 ingress is
 * the one the Restream browser source actually renders.
 *
 * Queue state persists in the DSH sqlite file and, for the spacemountainlive
 * sandbox tenant, mirrors to the Discord dev-store (MT's DMs, bot token
 * server-side only) so queues survive redeploys while Turso writes are
 * quota-blocked.
 */

export type LoungeCommandTransportV1 = "discord" | "twitch" | "test";

export interface LoungeChatCommandV1 {
  transport: LoungeCommandTransportV1;
  tenantId?: string;
  userId: string;
  displayName?: string;
  text: string;
  isMod?: boolean;
  isOwner?: boolean;
}

export interface LoungeMusicItemV1 {
  id: string;
  videoId: string;
  title: string;
  requestedBy: string;
  requestedByName: string;
  requestedAt: string;
  startedAt?: string;
}

export interface LoungeSpotlightCandidateV1 {
  login: string;
  votes: number;
  voters: string[];
  firstVoteAt: string;
  lastVoteAt: string;
}

export interface LoungeSpotlightCurrentV1 {
  login: string;
  since: string;
  expiresAt: string;
  via: "votebump" | "bump";
  votes: number;
}

export interface LoungeMovieItemV1 {
  id: string;
  query: string;
  requestedBy: string;
  requestedByName: string;
  requestedAt: string;
  status: "queued";
  /** Existing Movie Night catalog search proxy (Node 2); sign-in gated there. */
  searchPath: string;
  playback: {
    enabled: boolean;
    streamPath: string | null;
    reason: string;
  };
}

export type LoungeLayoutV1 = "default" | "spotlight" | "music" | "chat" | "minimal";
export type LoungeLaneNameV1 = "music" | "spotlight" | "movie";
export interface LoungeControlsV1 {
  layout: LoungeLayoutV1;
  /** 0-100 per audible lane; overlay applies to embeds/TTS it renders. */
  volume: { music: number; spotlight: number; stella: number };
  paused: Record<LoungeLaneNameV1, boolean>;
  /** Mod ignore list: keys are provider user ids or lowercased names. */
  ignored: Array<{ key: string; by: string; at: string }>;
}
export interface LoungeBrbStateV1 {
  active: boolean;
  since: string | null;
  by: string | null;
  message: string | null;
}

export interface LoungeMediaStateV1 {
  schemaVersion: 1;
  tenantId: string;
  updatedAt: string;
  music: { nowPlaying: LoungeMusicItemV1 | null; queue: LoungeMusicItemV1[] };
  spotlight: { current: LoungeSpotlightCurrentV1 | null; candidates: LoungeSpotlightCandidateV1[]; voteThreshold: number };
  movie: { playbackEnabled: boolean; queue: LoungeMovieItemV1[]; note: string };
  presentation: { brb: LoungeBrbStateV1; controls: LoungeControlsV1 };
  commandIngress: { configured: boolean; transports: LoungeCommandTransportV1[] };
}

export interface LoungeCommandResultV1 {
  handled: boolean;
  ok: boolean;
  reply: string | null;
  state: LoungeMediaStateV1;
  /** Present when a sibling lane (games, Wave 2A) handled the command. */
  games?: unknown;
}

export interface LoungeDevStoreBackendV1 {
  enabled: boolean;
  load(key: string): Promise<unknown>;
  save(key: string, value: unknown): void;
}

export interface DshLoungeMediaLanesOptions {
  databasePath?: string;
  now?: () => string;
  voteThreshold?: number;
  moviePlaybackEnabled?: boolean;
  commandCredential?: string;
  /** Pass false to disable; defaults to the Discord dev-store when a bot token is present. */
  devStore?: LoungeDevStoreBackendV1 | false;
  advanceMinAgeMs?: number;
}

const MUSIC_QUEUE_MAX = 25;
const MUSIC_PER_USER_MAX = 3;
const MOVIE_QUEUE_MAX = 10;
const MOVIE_PER_USER_MAX = 2;
const VOTE_WINDOW_MS = 30 * 60_000;
const SPOTLIGHT_TTL_MS = 60 * 60_000;
const SANDBOX_TENANT = "spacemountainlive";
const MOVIE_GATE_REASON =
  "Playback is gated off by default: the Xtream login allows one connection, shared with Movie Night. MT enables the Lounge movie lane explicitly before anything plays.";

interface StoredLanes {
  brb: LoungeBrbStateV1;
  controls: LoungeControlsV1;
  music: LoungeMusicItemV1[];
  spotlightCurrent: LoungeSpotlightCurrentV1 | null;
  candidates: LoungeSpotlightCandidateV1[];
  movie: LoungeMovieItemV1[];
  updatedAt: string;
}

const IDLE_BRB: LoungeBrbStateV1 = { active: false, since: null, by: null, message: null };
const LAYOUTS: LoungeLayoutV1[] = ["default", "spotlight", "music", "chat", "minimal"];
const IGNORED_MAX = 100;
const CANDIDATES_MAX = 25;
function defaultControls(): LoungeControlsV1 {
  return { layout: "default", volume: { music: 80, spotlight: 80, stella: 55 }, paused: { music: false, spotlight: false, movie: false }, ignored: [] };
}
function sanitizeControls(value: unknown): LoungeControlsV1 {
  const raw = (value ?? {}) as Partial<LoungeControlsV1>;
  const vol = (raw.volume ?? {}) as Partial<LoungeControlsV1["volume"]>;
  const paused = (raw.paused ?? {}) as Partial<LoungeControlsV1["paused"]>;
  const clamp = (v: unknown, fallback: number) => Number.isFinite(Number(v)) ? Math.max(0, Math.min(100, Math.round(Number(v)))) : fallback;
  return {
    layout: LAYOUTS.includes(raw.layout as LoungeLayoutV1) ? raw.layout as LoungeLayoutV1 : "default",
    volume: { music: clamp(vol.music, 80), spotlight: clamp(vol.spotlight, 80), stella: clamp(vol.stella, 55) },
    paused: { music: paused.music === true, spotlight: paused.spotlight === true, movie: paused.movie === true },
    ignored: Array.isArray(raw.ignored)
      ? raw.ignored.filter(i => i && typeof i.key === "string" && i.key).slice(0, IGNORED_MAX)
          .map(i => ({ key: i.key.toLowerCase().slice(0, 120), by: String(i.by ?? "").slice(0, 80), at: String(i.at ?? "") }))
      : [],
  };
}

function emptyStored(now: string): StoredLanes {
  return { brb: { ...IDLE_BRB }, controls: defaultControls(), music: [], spotlightCurrent: null, candidates: [], movie: [], updatedAt: now };
}

export function parseYouTubeVideoId(text: string): string | null {
  const value = String(text ?? "").trim();
  if (/^[A-Za-z0-9_-]{11}$/.test(value)) return value;
  const match = /(?:youtube\.com\/(?:watch\?[^#\s]*v=|shorts\/|live\/|embed\/)|youtu\.be\/)([A-Za-z0-9_-]{11})/.exec(value);
  return match ? match[1]! : null;
}

export function parseTwitchLogin(text: string): string | null {
  const value = String(text ?? "").trim().toLowerCase().replace(/^@/, "");
  const url = /twitch\.tv\/([a-z0-9_]{1,25})/.exec(value);
  if (!url && /\s/.test(value)) return null;
  const login = url ? url[1]! : value;
  if (!/^[a-z0-9_]{1,25}$/.test(login)) return null;
  if (["videos", "directory", "settings", "login", "signup"].includes(login)) return null;
  return login;
}

/** Normalize a Discord message-shaped payload (gateway or interaction test fixture). */
export function normalizeDiscordCommand(payload: Record<string, unknown>): LoungeChatCommandV1 | null {
  const author = (payload.author ?? payload.user ?? {}) as Record<string, unknown>;
  if (author.bot === true) return null;
  const text = String(payload.content ?? payload.text ?? "").trim();
  const userId = String(author.id ?? "").trim();
  if (!text || !userId) return null;
  const member = (payload.member ?? {}) as Record<string, unknown>;
  const permissions = String(member.permissions ?? "");
  let isMod = payload.isMod === true;
  try {
    // Discord permission bits: ADMINISTRATOR 0x8, MANAGE_MESSAGES 0x2000, MODERATE_MEMBERS 0x10000000000.
    const bits = permissions ? BigInt(permissions) : 0n;
    if ((bits & 0x8n) !== 0n || (bits & 0x2000n) !== 0n || (bits & 0x10000000000n) !== 0n) isMod = true;
  } catch { /* keep explicit flag only */ }
  return {
    transport: "discord",
    userId,
    displayName: String(author.global_name ?? author.username ?? userId).slice(0, 80),
    text,
    isMod,
    isOwner: payload.isOwner === true,
  };
}

/** Normalize a Twitch chat-shaped payload for when the bot OAuth token lands. */
export function normalizeTwitchCommand(payload: Record<string, unknown>): LoungeChatCommandV1 | null {
  const text = String(payload.message ?? payload.text ?? "").trim();
  const userId = String(payload.userId ?? payload.username ?? payload.login ?? "").trim().toLowerCase();
  if (!text || !userId) return null;
  const badges = (payload.badges ?? {}) as Record<string, unknown>;
  return {
    transport: "twitch",
    userId,
    displayName: String(payload.displayName ?? payload.username ?? userId).slice(0, 80),
    text,
    isMod: payload.mod === true || payload.isMod === true || "moderator" in badges,
    isOwner: payload.isOwner === true || "broadcaster" in badges,
  };
}

export class DshLoungeMediaLanes {
  private readonly db: DatabaseSync | null;
  private readonly memory = new Map<string, StoredLanes>();
  private readonly now: () => string;
  private readonly voteThreshold: number;
  private readonly moviePlaybackEnabled: boolean;
  private readonly commandCredential: string;
  private readonly devStore: LoungeDevStoreBackendV1 | null;
  private readonly advanceMinAgeMs: number;
  private devStoreLoaded = false;
  private commandDelegate: ((command: LoungeChatCommandV1) => Promise<{ handled: boolean; ok: boolean; reply: string | null; games?: unknown }>) | null = null;

  /** Sibling lanes (games) receive commands the media lanes don't handle. */
  setCommandDelegate(delegate: (command: LoungeChatCommandV1) => Promise<{ handled: boolean; ok: boolean; reply: string | null; games?: unknown }>) {
    this.commandDelegate = delegate;
  }

  private commandObserver: ((command: LoungeChatCommandV1, result: LoungeCommandResultV1) => void) | null = null;

  /** Stella hosting reactions observe media-lane successes (Wave 3, gap #3). */
  setCommandObserver(observer: (command: LoungeChatCommandV1, result: LoungeCommandResultV1) => void) {
    this.commandObserver = observer;
  }

  constructor(options: DshLoungeMediaLanesOptions = {}) {
    this.now = options.now ?? (() => new Date().toISOString());
    this.voteThreshold = Math.max(1, Math.min(25, options.voteThreshold ?? envInt("LOUNGE_VOTEBUMP_THRESHOLD", 3)));
    this.moviePlaybackEnabled = options.moviePlaybackEnabled ?? process.env.LOUNGE_MOVIE_PLAYBACK_ENABLED === "1";
    this.commandCredential = (options.commandCredential
      ?? process.env.LOUNGE_COMMAND_CREDENTIAL
      ?? process.env.DSH_SERVICE_SECRET
      ?? process.env.DSH_WORKER_CREDENTIAL
      ?? "").trim();
    this.advanceMinAgeMs = options.advanceMinAgeMs ?? 30_000;
    this.devStore = options.devStore === false ? null : options.devStore ?? createLoungeDevStoreBackend();
    if (options.databasePath) {
      this.db = new DatabaseSync(options.databasePath, { timeout: 5_000 });
      this.db.exec("PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS dsh_lounge_media_lanes(tenant_id TEXT PRIMARY KEY, body TEXT NOT NULL) STRICT;");
    } else {
      this.db = null;
    }
    this.restoreFromDevStore();
  }

  close() { this.db?.close(); }

  get commandIngressConfigured() { return this.commandCredential.length >= 16; }

  view(tenantId: string): LoungeMediaStateV1 {
    const stored = this.load(tenantId);
    this.prune(stored);
    const [nowPlaying, ...queue] = stored.music;
    return {
      schemaVersion: 1,
      tenantId,
      updatedAt: stored.updatedAt,
      music: { nowPlaying: nowPlaying ?? null, queue },
      spotlight: {
        current: stored.spotlightCurrent,
        candidates: [...stored.candidates].sort((a, b) => b.votes - a.votes),
        voteThreshold: this.voteThreshold,
      },
      movie: { playbackEnabled: this.moviePlaybackEnabled, queue: stored.movie, note: MOVIE_GATE_REASON },
      presentation: { brb: { ...stored.brb }, controls: sanitizeControls(stored.controls) },
      commandIngress: { configured: this.commandIngressConfigured, transports: ["discord", "twitch", "test"] },
    };
  }

  handleCommand(command: LoungeChatCommandV1): LoungeCommandResultV1 {
    const tenantId = cleanTenant(command.tenantId);
    const stored = this.load(tenantId);
    this.prune(stored);
    const text = String(command.text ?? "").trim();
    const match = /^!([a-z]+)\b\s*(.*)$/i.exec(text);
    const done = (handled: boolean, ok: boolean, reply: string | null): LoungeCommandResultV1 => {
      if (handled && ok) this.save(tenantId, stored);
      return { handled, ok, reply, state: this.view(tenantId) };
    };
    if (!match) return done(false, false, null);
    const name = match[1]!.toLowerCase();
    const arg = (match[2] ?? "").trim();
    const userId = String(command.userId ?? "").trim().slice(0, 120);
    const displayName = String(command.displayName ?? userId).trim().slice(0, 80) || userId;
    const privileged = command.isMod === true || command.isOwner === true;
    if (!userId) return done(true, false, "Command needs a user identity.");
    stored.controls = sanitizeControls(stored.controls);
    const controls = stored.controls;
    const ignoredKeys = new Set(controls.ignored.map(i => i.key));
    const isIgnored = !privileged && (ignoredKeys.has(userId.toLowerCase()) || ignoredKeys.has(displayName.toLowerCase()));
    // Mod ignore list silences request lanes (incl. delegate lanes !say/!img/
    // games, which only run when this returns handled) — never mod commands.
    if (isIgnored && ["sr", "songrequest", "votebump", "wr", "watchrequest", "say", "img", "mosaic", "pixelbattle", "paint", "game", "games"].includes(name)) {
      return done(true, false, `@${displayName}, you're on the Lounge ignore list — a mod can restore you with !unignore.`);
    }
    const laneArg = (raw: string): LoungeLaneNameV1 | "all" | null => {
      const v = raw.trim().toLowerCase();
      if (!v || v === "music" || v === "song") return "music";
      if (v === "spotlight" || v === "spot" || v === "stream") return "spotlight";
      if (v === "movie" || v === "wr") return "movie";
      if (v === "all") return "all";
      return null;
    };

    if (name === "layout") {
      if (!arg) return done(true, true, `Lounge layout: ${controls.layout}. Mods: !layout <${LAYOUTS.join("|")}>.`);
      if (!privileged) return done(true, false, "Only a mod can change the Lounge layout.");
      const wanted = arg.toLowerCase() === "reset" ? "default" : arg.toLowerCase();
      if (!LAYOUTS.includes(wanted as LoungeLayoutV1)) return done(true, false, `Usage: !layout <${LAYOUTS.join("|")}>`);
      controls.layout = wanted as LoungeLayoutV1;
      return done(true, true, `Lounge layout is now ${controls.layout}.`);
    }

    if (name === "vol" || name === "volume") {
      const parts = arg.toLowerCase().split(/\s+/).filter(Boolean);
      const laneName = ["music", "spotlight", "stella"].includes(parts[0] ?? "") ? parts.shift() as "music" | "spotlight" | "stella" : "music";
      if (!parts.length) return done(true, true, `Lounge volume — music ${controls.volume.music}, spotlight ${controls.volume.spotlight}, stella ${controls.volume.stella}. Mods: !vol [music|spotlight|stella] <0-100|up|down|mute>.`);
      if (!privileged) return done(true, false, "Only a mod can change Lounge volume.");
      const raw = parts[0]!;
      const next = raw === "mute" ? 0 : raw === "up" ? controls.volume[laneName] + 10 : raw === "down" ? controls.volume[laneName] - 10
        : /^\d{1,3}%?$/.test(raw) ? Number(raw.replace("%", "")) : NaN;
      if (!Number.isFinite(next)) return done(true, false, "Usage: !vol [music|spotlight|stella] <0-100|up|down|mute>");
      controls.volume[laneName] = Math.max(0, Math.min(100, Math.round(next)));
      return done(true, true, `Lounge ${laneName} volume is now ${controls.volume[laneName]}.`);
    }

    if (name === "pause" || name === "resume" || name === "unpause") {
      if (!privileged) return done(true, false, `Only a mod can ${name} a Lounge lane.`);
      const lane = laneArg(arg);
      if (!lane) return done(true, false, `Usage: !${name} [music|spotlight|movie|all]`);
      const paused = name === "pause";
      for (const key of lane === "all" ? ["music", "spotlight", "movie"] as const : [lane]) controls.paused[key] = paused;
      return done(true, true, lane === "all"
        ? `All Lounge lanes ${paused ? "paused" : "resumed"}.`
        : `Lounge ${lane} lane ${paused ? "paused" : "resumed"}.`);
    }

    if (name === "ignore" || name === "unignore" || name === "ignorelist") {
      if (!privileged) return done(true, false, "Only a mod can manage the Lounge ignore list.");
      if (name === "ignorelist") return done(true, true, controls.ignored.length
        ? `Lounge ignore list: ${controls.ignored.map(i => i.key).join(", ")}.`
        : "The Lounge ignore list is empty.");
      const mention = /<@!?(\d+)>/.exec(arg);
      const key = (mention ? mention[1]! : arg.replace(/^@/, "").split(/\s+/)[0] ?? "").toLowerCase().slice(0, 120);
      if (!key) return done(true, false, `Usage: !${name} @user`);
      if (key === userId.toLowerCase() || key === displayName.toLowerCase()) return done(true, false, "You can't ignore yourself, mod.");
      if (name === "ignore") {
        if (controls.ignored.some(i => i.key === key)) return done(true, true, `${key} is already on the Lounge ignore list.`);
        if (controls.ignored.length >= IGNORED_MAX) return done(true, false, "The Lounge ignore list is full.");
        controls.ignored.push({ key, by: displayName, at: this.now() });
        return done(true, true, `${key} is now ignored by Lounge request lanes (!sr/!votebump/!wr/!say/!img/games).`);
      }
      const before = controls.ignored.length;
      controls.ignored = controls.ignored.filter(i => i.key !== key);
      return done(true, true, controls.ignored.length < before ? `${key} removed from the Lounge ignore list.` : `${key} was not on the Lounge ignore list.`);
    }

    if (name === "clear") {
      if (!privileged) return done(true, false, "Only a mod can clear Lounge lanes.");
      const lane = laneArg(arg || "music");
      if (!lane && arg.toLowerCase() !== "votes") return done(true, false, "Usage: !clear [music|spotlight|movie|votes|all]");
      if (arg.toLowerCase() === "votes") { stored.candidates = []; return done(true, true, "Spotlight votes cleared."); }
      if (lane === "all" || lane === "music") stored.music = [];
      if (lane === "all" || lane === "spotlight") { stored.spotlightCurrent = null; stored.candidates = []; }
      if (lane === "all" || lane === "movie") stored.movie = [];
      return done(true, true, lane === "all" ? "All Lounge lanes cleared." : `Lounge ${lane} lane cleared.`);
    }

    if (name === "sr" || name === "songrequest") {
      const videoId = parseYouTubeVideoId(arg);
      if (!videoId) return done(true, false, "Usage: !sr <YouTube link> — the Lounge embeds YouTube directly, so a link or video id is required.");
      if (stored.music.some(item => item.videoId === videoId)) return done(true, false, "That song is already in the Lounge queue.");
      if (stored.music.length >= MUSIC_QUEUE_MAX) return done(true, false, "The Lounge music queue is full right now.");
      if (stored.music.filter(item => item.requestedBy === userId).length >= MUSIC_PER_USER_MAX) {
        return done(true, false, `You already have ${MUSIC_PER_USER_MAX} songs in the queue.`);
      }
      const item: LoungeMusicItemV1 = {
        id: randomUUID(), videoId, title: `YouTube ${videoId}`,
        requestedBy: userId, requestedByName: displayName, requestedAt: this.now(),
      };
      if (stored.music.length === 0) item.startedAt = this.now();
      stored.music.push(item);
      const pausedNote = controls.paused.music ? " (music lane is paused by a mod — !resume to play)" : "";
      return done(true, true, (stored.music.length === 1
        ? `Now playing in the Lounge: youtube.com/watch?v=${videoId} (requested by ${displayName})`
        : `Queued at #${stored.music.length} in the Lounge: youtube.com/watch?v=${videoId}`) + pausedNote);
    }

    if (name === "queue" || name === "nowplaying" || name === "np") {
      const [head, ...rest] = stored.music;
      if (!head) return done(true, true, "The Lounge music queue is empty — !sr <YouTube link> to add a song.");
      return done(true, true, `Now playing youtube.com/watch?v=${head.videoId} (${head.requestedByName})${rest.length ? `, ${rest.length} queued next` : ""}.`);
    }

    if (name === "skip" || name === "next") {
      const skipLane = laneArg(arg);
      if (skipLane === "spotlight" || skipLane === "movie" || skipLane === "all") {
        if (!privileged) return done(true, false, "Only a mod can skip that Lounge lane.");
        if (skipLane !== "movie") stored.spotlightCurrent = null;
        if (skipLane !== "spotlight") stored.movie.shift();
        return done(true, true, skipLane === "all" ? "Spotlight and movie lanes skipped." : `Lounge ${skipLane} lane skipped.`);
      }
      if (!skipLane) return done(true, false, "Usage: !skip [music|spotlight|movie]");
      const head = stored.music[0];
      if (!head) return done(true, false, "Nothing is playing in the Lounge.");
      if (!privileged && head.requestedBy !== userId) return done(true, false, "Only a mod or the requester can skip this song.");
      stored.music.shift();
      if (stored.music[0]) stored.music[0].startedAt = this.now();
      return done(true, true, stored.music[0] ? `Skipped. Now playing youtube.com/watch?v=${stored.music[0].videoId}.` : "Skipped. The Lounge music queue is empty.");
    }

    if (name === "clearqueue") {
      if (!privileged) return done(true, false, "Only a mod can clear the Lounge queue.");
      stored.music = [];
      return done(true, true, "Lounge music queue cleared.");
    }

    if (name === "votebump") {
      const login = parseTwitchLogin(arg);
      if (!login) return done(true, false, "Usage: !votebump <twitch login> — enough votes put that creator in the Lounge Spotlight.");
      if (login === SANDBOX_TENANT) return done(true, false, "SpaceMountainLive is the Lounge itself and cannot be spotlighted.");
      if (stored.spotlightCurrent?.login === login) return done(true, true, `${login} is already in the Lounge Spotlight.`);
      let candidate = stored.candidates.find(item => item.login === login);
      if (!candidate && stored.candidates.length >= CANDIDATES_MAX) return done(true, false, "Too many Spotlight candidates right now — vote for a leading creator or wait for votes to expire.");
      if (!candidate) {
        candidate = { login, votes: 0, voters: [], firstVoteAt: this.now(), lastVoteAt: this.now() };
        stored.candidates.push(candidate);
      }
      const voterKey = `${command.transport}:${userId.toLowerCase()}`;
      if (candidate.voters.includes(voterKey) || candidate.voters.includes(userId)) {
        return done(true, false, `You already voted for ${login} (${candidate.votes}/${this.voteThreshold}).`);
      }
      candidate.voters.push(voterKey);
      candidate.votes = candidate.voters.length;
      candidate.lastVoteAt = this.now();
      if (candidate.votes >= this.voteThreshold) {
        stored.spotlightCurrent = {
          login, since: this.now(),
          expiresAt: new Date(Date.parse(this.now()) + SPOTLIGHT_TTL_MS).toISOString(),
          via: "votebump", votes: candidate.votes,
        };
        stored.candidates = stored.candidates.filter(item => item.login !== login);
        return done(true, true, `${login} wins the vote (${candidate.votes}/${this.voteThreshold}) and is now in the Lounge Spotlight!`);
      }
      return done(true, true, `Vote counted for ${login}: ${candidate.votes}/${this.voteThreshold} to spotlight.`);
    }

    if (name === "bump") {
      if (!privileged) return done(true, false, "Only a mod can !bump — viewers can !votebump <twitch login>.");
      if (/^(off|clear|none)$/i.test(arg)) {
        stored.spotlightCurrent = null;
        return done(true, true, "Lounge Spotlight cleared.");
      }
      const login = parseTwitchLogin(arg);
      if (!login) return done(true, false, "Usage: !bump <twitch login> or !bump off.");
      if (login === SANDBOX_TENANT) return done(true, false, "SpaceMountainLive is the Lounge itself and cannot be spotlighted.");
      stored.spotlightCurrent = {
        login, since: this.now(),
        expiresAt: new Date(Date.parse(this.now()) + SPOTLIGHT_TTL_MS).toISOString(),
        via: "bump", votes: stored.candidates.find(item => item.login === login)?.votes ?? 0,
      };
      stored.candidates = stored.candidates.filter(item => item.login !== login);
      return done(true, true, `${login} is now in the Lounge Spotlight.`);
    }

    if (name === "spotlight") {
      const current = stored.spotlightCurrent;
      const leaders = [...stored.candidates].sort((a, b) => b.votes - a.votes).slice(0, 3)
        .map(item => `${item.login} ${item.votes}/${this.voteThreshold}`).join(", ");
      return done(true, true, current
        ? `Spotlight: ${current.login} (via ${current.via}).${leaders ? ` Next votes: ${leaders}.` : ""}`
        : `No Spotlight creator right now — !votebump <twitch login> (${this.voteThreshold} votes).${leaders ? ` Leading: ${leaders}.` : ""}`);
    }

    if (name === "wr" || name === "watchrequest") {
      const query = arg.replace(/\s+/g, " ").slice(0, 160);
      if (query.length < 2) return done(true, false, "Usage: !wr <movie or show title> — requests queue for the Lounge movie lane.");
      if (stored.movie.length >= MOVIE_QUEUE_MAX) return done(true, false, "The Lounge movie queue is full right now.");
      if (stored.movie.filter(item => item.requestedBy === userId).length >= MOVIE_PER_USER_MAX) {
        return done(true, false, `You already have ${MOVIE_PER_USER_MAX} movie requests queued.`);
      }
      stored.movie.push({
        id: randomUUID(), query, requestedBy: userId, requestedByName: displayName,
        requestedAt: this.now(), status: "queued",
        searchPath: `/api/movie-night/search?q=${encodeURIComponent(query)}`,
        playback: { enabled: this.moviePlaybackEnabled, streamPath: null, reason: MOVIE_GATE_REASON },
      });
      return done(true, true, this.moviePlaybackEnabled
        ? `Queued for the Lounge movie lane: "${query}" (#${stored.movie.length}).`
        : `Queued for the Lounge movie lane: "${query}" (#${stored.movie.length}). Playback is gated until MT enables it (one shared Xtream connection).`);
    }

    if (name === "moviequeue" || name === "wrqueue") {
      if (!stored.movie.length) return done(true, true, "The Lounge movie queue is empty — !wr <title> to request.");
      return done(true, true, `Movie queue: ${stored.movie.map((item, index) => `${index + 1}. "${item.query}" (${item.requestedByName})`).join(" · ")}`);
    }

    if (name === "brb") {
      if (!privileged) return done(true, false, "Only a mod can put the Lounge on BRB.");
      const message = arg.replace(/\s+/g, " ").slice(0, 160) || null;
      stored.brb = { active: true, since: this.now(), by: displayName, message };
      return done(true, true, message ? `Lounge is on BRB: ${message}` : "Lounge is on a quick break — back soon! Mods: !back to return.");
    }

    if (name === "back") {
      if (!privileged) return done(true, false, "Only a mod can bring the Lounge back.");
      const wasActive = stored.brb.active;
      stored.brb = { ...IDLE_BRB };
      return done(true, true, wasActive ? "We're back! The Lounge rolls on." : "The Lounge was not on BRB.");
    }

    if (name === "wrskip" || name === "wrclear") {
      if (!privileged) return done(true, false, "Only a mod can change the Lounge movie queue.");
      if (name === "wrclear") stored.movie = [];
      else stored.movie.shift();
      return done(true, true, stored.movie.length ? `Next in the movie queue: "${stored.movie[0]!.query}".` : "The Lounge movie queue is empty.");
    }

    return done(false, false, null);
  }

  /** Overlay reports the YouTube embed ended; advance only the matching head. */
  advanceMusic(tenantIdRaw: string, itemId: string): LoungeMediaStateV1 {
    const tenantId = cleanTenant(tenantIdRaw);
    const stored = this.load(tenantId);
    this.prune(stored);
    const head = stored.music[0];
    if (sanitizeControls(stored.controls).paused.music) return this.view(tenantId);
    if (head && head.id === itemId) {
      const started = Date.parse(head.startedAt ?? head.requestedAt);
      if (Number.isFinite(started) && Date.parse(this.now()) - started >= this.advanceMinAgeMs) {
        stored.music.shift();
        if (stored.music[0]) stored.music[0].startedAt = this.now();
        this.save(tenantId, stored);
      }
    }
    return this.view(tenantId);
  }

  async handleHttp(request: IncomingMessage, response: ServerResponse, url: URL): Promise<boolean> {
    const path = url.pathname;
    const isMedia = path === "/apps/discord-stream-hub/api/lounge/media" || path === "/api/discord-stream-hub/lounge/media";
    const isCommand = path === "/apps/discord-stream-hub/api/lounge/command" || path === "/api/discord-stream-hub/lounge/command";
    const isAdvance = path === "/apps/discord-stream-hub/api/lounge/media/advance" || path === "/api/discord-stream-hub/lounge/media/advance";
    if (!isMedia && !isCommand && !isAdvance) return false;
    try {
      if (isMedia) {
        if (request.method !== "GET") { sendJson(response, 405, { error: "method_not_allowed" }); return true; }
        sendJson(response, 200, { media: this.view(cleanTenant(url.searchParams.get("tenant") ?? SANDBOX_TENANT)) });
        return true;
      }
      if (isAdvance) {
        if (request.method !== "POST") { sendJson(response, 405, { error: "method_not_allowed" }); return true; }
        const body = await readJsonBody(request);
        sendJson(response, 200, { media: this.advanceMusic(String(body.tenant ?? SANDBOX_TENANT), String(body.itemId ?? "")) });
        return true;
      }
      // Command ingress: server-side transports only, shared credential required.
      if (request.method !== "POST") { sendJson(response, 405, { error: "method_not_allowed" }); return true; }
      if (!this.commandIngressConfigured) {
        sendJson(response, 503, { error: "command_ingress_unconfigured", detail: "Set LOUNGE_COMMAND_CREDENTIAL (or DSH_SERVICE_SECRET) to enable Discord/Twitch command ingress." });
        return true;
      }
      if (!bearerMatches(request.headers.authorization, this.commandCredential)) {
        sendJson(response, 401, { error: "unauthorized" });
        return true;
      }
      const body = await readJsonBody(request);
      const command = normalizeIngressBody(body);
      if (!command) { sendJson(response, 400, { error: "invalid_command_payload" }); return true; }
      const result = this.handleCommand(command);
      try { this.commandObserver?.(command, result); } catch { /* observers never break ingress */ }
      if (!result.handled && this.commandDelegate) {
        const delegated = await this.commandDelegate(command);
        if (delegated.handled) {
          sendJson(response, 200, { handled: true, ok: delegated.ok, reply: delegated.reply, state: result.state, games: delegated.games });
          return true;
        }
      }
      sendJson(response, 200, result);
      return true;
    } catch (error) {
      sendJson(response, 400, { error: error instanceof Error ? error.message.slice(0, 200) : "bad_request" });
      return true;
    }
  }

  private prune(stored: StoredLanes) {
    const at = Date.parse(this.now());
    if (!Number.isFinite(at)) return;
    if (stored.spotlightCurrent && Date.parse(stored.spotlightCurrent.expiresAt) <= at) stored.spotlightCurrent = null;
    stored.candidates = stored.candidates.filter(item => at - Date.parse(item.lastVoteAt) <= VOTE_WINDOW_MS);
  }

  private load(tenantId: string): StoredLanes {
    if (this.db) {
      const row = this.db.prepare("SELECT body FROM dsh_lounge_media_lanes WHERE tenant_id=?").get(tenantId) as { body: string } | undefined;
      if (row) {
        try { return sanitizeStored(JSON.parse(row.body), this.now()); } catch { /* fall through to empty */ }
      }
      return emptyStored(this.now());
    }
    return this.memory.get(tenantId) ?? emptyStored(this.now());
  }

  private save(tenantId: string, stored: StoredLanes) {
    stored.updatedAt = this.now();
    if (this.db) {
      this.db.prepare("INSERT INTO dsh_lounge_media_lanes(tenant_id,body) VALUES(?,?) ON CONFLICT(tenant_id) DO UPDATE SET body=excluded.body")
        .run(tenantId, JSON.stringify(stored));
    } else {
      this.memory.set(tenantId, stored);
    }
    if (tenantId === SANDBOX_TENANT && this.devStore?.enabled) {
      try { this.devStore.save(`lounge-media-lanes:${tenantId}`, stored); } catch { /* dev-store is best-effort */ }
    }
  }

  private restoreFromDevStore() {
    if (!this.devStore?.enabled || this.devStoreLoaded) return;
    this.devStoreLoaded = true;
    void this.devStore.load(`lounge-media-lanes:${SANDBOX_TENANT}`).then(value => {
      if (!value || typeof value !== "object") return;
      const restored = sanitizeStored(value, this.now());
      const current = this.load(SANDBOX_TENANT);
      const localEmpty = current.music.length === 0 && current.movie.length === 0 && !current.spotlightCurrent && current.candidates.length === 0 && !current.brb.active && sanitizeControls(current.controls).ignored.length === 0;
      if (localEmpty || Date.parse(restored.updatedAt) > Date.parse(current.updatedAt)) {
        this.prune(restored);
        if (this.db) {
          this.db.prepare("INSERT INTO dsh_lounge_media_lanes(tenant_id,body) VALUES(?,?) ON CONFLICT(tenant_id) DO UPDATE SET body=excluded.body")
            .run(SANDBOX_TENANT, JSON.stringify(restored));
        } else {
          this.memory.set(SANDBOX_TENANT, restored);
        }
      }
    }).catch(() => { /* queue state degrades to empty, never blocks the overlay */ });
  }
}

function sanitizeStored(value: unknown, now: string): StoredLanes {
  const raw = (value ?? {}) as Partial<StoredLanes>;
  const brbRaw = (raw.brb ?? {}) as Partial<LoungeBrbStateV1>;
  return {
    controls: sanitizeControls(raw.controls),
    brb: brbRaw.active === true
      ? {
          active: true,
          since: typeof brbRaw.since === "string" ? brbRaw.since : now,
          by: typeof brbRaw.by === "string" ? brbRaw.by.slice(0, 80) : null,
          message: typeof brbRaw.message === "string" ? brbRaw.message.slice(0, 160) : null,
        }
      : { ...IDLE_BRB },
    music: Array.isArray(raw.music) ? raw.music.filter(item => item && typeof item.videoId === "string").slice(0, MUSIC_QUEUE_MAX) : [],
    spotlightCurrent: raw.spotlightCurrent && typeof raw.spotlightCurrent.login === "string" ? raw.spotlightCurrent : null,
    candidates: Array.isArray(raw.candidates) ? raw.candidates.filter(item => item && typeof item.login === "string" && Array.isArray(item.voters)) : [],
    movie: Array.isArray(raw.movie) ? raw.movie.filter(item => item && typeof item.query === "string").slice(0, MOVIE_QUEUE_MAX) : [],
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : now,
  };
}

function cleanTenant(value: string | undefined | null): string {
  const tenant = String(value ?? SANDBOX_TENANT).trim();
  if (!/^[A-Za-z0-9._:@/-]{1,200}$/.test(tenant)) throw new Error("A valid tenant is required");
  return tenant;
}

function envInt(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

function bearerMatches(header: string | undefined, credential: string): boolean {
  const given = Buffer.from(String(header ?? "").replace(/^Bearer\s+/i, ""));
  const expected = Buffer.from(credential);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

function normalizeIngressBody(body: Record<string, unknown>): LoungeChatCommandV1 | null {
  if (body.transport === "discord" && body.payload && typeof body.payload === "object") {
    const command = normalizeDiscordCommand(body.payload as Record<string, unknown>);
    return command ? { ...command, tenantId: typeof body.tenantId === "string" ? body.tenantId : SANDBOX_TENANT } : null;
  }
  if (body.transport === "twitch" && body.payload && typeof body.payload === "object") {
    const command = normalizeTwitchCommand(body.payload as Record<string, unknown>);
    return command ? { ...command, tenantId: typeof body.tenantId === "string" ? body.tenantId : SANDBOX_TENANT } : null;
  }
  const transport = body.transport === "discord" || body.transport === "twitch" || body.transport === "test" ? body.transport : null;
  const text = String(body.text ?? "").trim();
  const userId = String(body.userId ?? "").trim();
  if (!transport || !text || !userId) return null;
  return {
    transport,
    tenantId: typeof body.tenantId === "string" ? body.tenantId : SANDBOX_TENANT,
    userId,
    displayName: typeof body.displayName === "string" ? body.displayName : userId,
    text,
    isMod: body.isMod === true,
    isOwner: body.isOwner === true,
  };
}

async function readJsonBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    size += buffer.length;
    if (size > 16_384) throw new Error("Request body is too large");
    chunks.push(buffer);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return {};
  const parsed = JSON.parse(text) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Request body must be a JSON object");
  return parsed as Record<string, unknown>;
}

function sendJson(response: ServerResponse, status: number, body: unknown) {
  const bytes = Buffer.from(JSON.stringify(body));
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": bytes.length,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  response.end(bytes);
}

/**
 * Discord dev-store mirror (same mechanism as scripts/hostless/dev-store.mjs):
 * one gzipped JSON attachment on a bot DM message in MT's inbox, edited in
 * place. Sandbox scope MT only; bot token stays server-side.
 */
export function createLoungeDevStoreBackend(): LoungeDevStoreBackendV1 | null {
  const token = (process.env.DISCORD_BOT_TOKEN ?? "").trim();
  if (!token) return null;
  const userId = process.env.DEV_STORE_DISCORD_USER_ID || "767875979561009173";
  let channelId = process.env.DEV_STORE_CHANNEL_ID || "1416041303707353119";
  const messageIds = new Map<string, string>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const api = "https://discord.com/api/v10";
  const discord = async (path: string, options: RequestInit = {}): Promise<unknown> => {
    const res = await fetch(api + path, {
      ...options,
      headers: { authorization: `Bot ${token}`, "user-agent": "DiscordBot (https://spacemountain.live, 1.0)", ...(options.headers ?? {}) },
    });
    if (!res.ok) throw new Error(`discord ${path} HTTP ${res.status}`);
    return res.status === 204 ? null : res.json();
  };
  const dmChannel = async (): Promise<string> => {
    if (channelId) return channelId;
    const channel = await discord("/users/@me/channels", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ recipient_id: userId }),
    }) as { id: string };
    channelId = channel.id;
    return channelId;
  };
  const findMessage = async (key: string): Promise<{ id: string; attachments?: Array<{ url: string }> } | null> => {
    const channel = await dmChannel();
    const messages = await discord(`/channels/${channel}/messages?limit=50`) as Array<{ id: string; content: string; attachments?: Array<{ url: string }> }>;
    const found = messages.find(message => message.content === `spacemountain-dev-store:${key}` && message.attachments?.length);
    if (found) messageIds.set(key, found.id);
    return found ?? null;
  };
  return {
    enabled: true,
    async load(key: string) {
      const message = await findMessage(key);
      if (!message?.attachments?.[0]) return null;
      const res = await fetch(message.attachments[0].url);
      if (!res.ok) throw new Error(`dev-store download HTTP ${res.status}`);
      return JSON.parse(gunzipSync(Buffer.from(await res.arrayBuffer())).toString("utf8")) as unknown;
    },
    save(key: string, value: unknown) {
      clearTimeout(timers.get(key));
      timers.set(key, setTimeout(() => {
        void (async () => {
          const channel = await dmChannel();
          const filename = `${key.replace(/[^a-z0-9-]/gi, "-")}.json.gz`;
          const form = new FormData();
          form.append("payload_json", JSON.stringify({
            content: `spacemountain-dev-store:${key}`,
            attachments: [{ id: 0, filename }],
          }));
          form.append("files[0]", new Blob([gzipSync(Buffer.from(JSON.stringify(value), "utf8"))], { type: "application/gzip" }), filename);
          const existingId = messageIds.get(key) ?? (await findMessage(key))?.id;
          const message = existingId
            ? await discord(`/channels/${channel}/messages/${existingId}`, { method: "PATCH", body: form }) as { id: string }
            : await discord(`/channels/${channel}/messages`, { method: "POST", body: form }) as { id: string };
          messageIds.set(key, message.id);
        })().catch(error => {
          console.error("[lounge-media-lanes] dev-store save failed: " + (error instanceof Error ? error.message : String(error)));
        });
      }, 3_000));
    },
  };
}
