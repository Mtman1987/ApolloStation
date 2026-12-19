import { DatabaseSync } from "node:sqlite";
import type { IncomingMessage, ServerResponse } from "node:http";
import { NEBULA_ARCADE_GAMES, parseNebulaMessage, resolveNebulaCommand } from "@spmt/nebula-arcade";
import {
  createLoungeDevStoreBackend,
  type LoungeChatCommandV1,
  type LoungeDevStoreBackendV1,
} from "./lounge-media-lanes.js";

/**
 * Lounge games lane (Wave 2A, gap #6): Nebula Arcade games on the Lounge
 * screen, sibling to the Wave 1C media lanes.
 *
 * Min-max: Node 1 holds only active-game state (which game is on screen,
 * who joined, recent actions). The games themselves stay on Node 2 — the
 * overlay iframes the Nebula hub/mosaic pages that already serve there
 * (surface=standalone exempts the shell redirect), so Restream renders
 * them and Node 1 never runs a game loop.
 *
 * Commands arrive through the same transport-agnostic ingress as the
 * media lanes (POST /apps/discord-stream-hub/api/lounge/command); media
 * handles its !commands first and delegates the rest here. Grammar and
 * catalog are reused from Nebula's game-hub (`spmt <game> <command>`,
 * join aliases like `spmt bingo`, `spmt D12Y` mosaic paint). Twitch chat
 * plugs in unchanged once the bot OAuth token lands; Discord-shaped
 * payloads work today.
 *
 * Cosmic Mosaic: `!mosaic <theme>` / paint commands forward to Nebula on
 * Node 2 (POST /v1/nebula/mosaic/command, shared service credential),
 * where the queue lives and artwork now generates directly via the free
 * pollinations provider. If Node 2 is unreachable the request is still
 * recorded here and the reply says so — the lane degrades, never dies.
 * State persists in sqlite and mirrors to the Discord dev-store sandbox
 * (MT only) like the media lanes. An active game idle for 4 h (no action
 * for that game) expires on both the view and command paths.
 */

export interface LoungeActiveGameV1 {
  id: string;
  name: string;
  since: string;
  /** Last recorded action for this game; drives idle expiry. Absent on
   * rows stored before expiry existed (falls back to actions/since). */
  lastActionAt?: string;
  setBy: string;
  via: string;
  embedUrl: string;
}

/** An active game with no action for this long leaves the screen, so a
 * stale test game cannot own main/now (or block spotlight) for days. */
export const LOUNGE_ACTIVE_GAME_IDLE_EXPIRY_MS = 4 * 60 * 60 * 1_000;

export interface LoungeGamePlayerV1 {
  userId: string;
  displayName: string;
  gameId: string;
  joinedAt: string;
}

export interface LoungeGameActionV1 {
  at: string;
  userId: string;
  displayName: string;
  gameId: string;
  command: string;
  args: string[];
}

export interface LoungeGamesStateV1 {
  schemaVersion: 1;
  tenantId: string;
  updatedAt: string;
  activeGame: LoungeActiveGameV1 | null;
  players: LoungeGamePlayerV1[];
  recentActions: LoungeGameActionV1[];
  mosaic: {
    lastTheme: string | null;
    lastPaint: string | null;
    lastForwardOk: boolean | null;
    lastForwardAt: string | null;
    generation: string;
    overlayUrl: string;
    snapshotUrl: string;
  };
  catalog: Array<{ id: string; name: string; commands: string[] }>;
  hubUrl: string;
  commandIngress: { transports: Array<"discord" | "twitch" | "test"> };
}

export interface LoungeGamesCommandResultV1 {
  handled: boolean;
  ok: boolean;
  reply: string | null;
  games: LoungeGamesStateV1;
}

export interface DshLoungeGamesOptions {
  databasePath?: string;
  now?: () => string;
  /** Nebula origin on Node 2; defaults to env or the Node 2 Hostless app. */
  nebulaOrigin?: string;
  /** Shared credential for the Node 2 mosaic command endpoint. */
  mosaicCredential?: string;
  fetchImpl?: typeof fetch;
  devStore?: LoungeDevStoreBackendV1 | false;
}

const SANDBOX_TENANT = "spacemountainlive";
const MOSAIC_ID = "mosaic";
const MOSAIC_NAME = "Cosmic Mosaic";
const PLAYERS_MAX = 100;
const ACTIONS_MAX = 20;
const GAME_IDS = NEBULA_ARCADE_GAMES.map((game) => game.id);
const COLOR_WORDS = new Set([
  "red", "blue", "green", "yellow", "purple", "orange", "pink", "white", "black", "cyan",
  "r", "b", "g", "y", "p", "o", "w", "k", "c",
]);

interface StoredGames {
  activeGame: LoungeActiveGameV1 | null;
  players: LoungeGamePlayerV1[];
  recentActions: LoungeGameActionV1[];
  mosaic: LoungeGamesStateV1["mosaic"];
  updatedAt: string;
}

function emptyStored(now: string, origin: string): StoredGames {
  return {
    activeGame: null,
    players: [],
    recentActions: [],
    mosaic: {
      lastTheme: null,
      lastPaint: null,
      lastForwardOk: null,
      lastForwardAt: null,
      generation: "pollinations-free",
      overlayUrl: `${origin}/mosaic`,
      snapshotUrl: `${origin}/v1/nebula/mosaic/snapshot`,
    },
    updatedAt: now,
  };
}

/** Compact mosaic paint: `spmt D12Y`, `D12 yellow`, `paint D12 yellow`. */
export function parseLoungePaint(text: string): { coordinate: string; color: string } | null {
  const body = String(text ?? "").trim()
    .replace(/^!?@?spmt\s+/i, "")
    .replace(/^!?mosaic\s+/i, "")
    .replace(/^paint\s+/i, "")
    .trim();
  const compact = /^([a-t])(2[0-5]|1\d|[1-9])([a-z]{1,6})$/i.exec(body.replace(/[^a-z0-9]/gi, ""));
  if (compact && COLOR_WORDS.has(compact[3]!.toLowerCase())) {
    return { coordinate: `${compact[1]!.toUpperCase()}${Number(compact[2])}`, color: compact[3]!.toLowerCase() };
  }
  const spaced = /^([a-t])\s*(2[0-5]|1\d|[1-9])\s+([a-z]{1,6})$/i.exec(body);
  if (spaced && COLOR_WORDS.has(spaced[3]!.toLowerCase())) {
    return { coordinate: `${spaced[1]!.toUpperCase()}${Number(spaced[2])}`, color: spaced[3]!.toLowerCase() };
  }
  return null;
}

export class DshLoungeGames {
  private readonly db: DatabaseSync | null;
  private readonly memory = new Map<string, StoredGames>();
  private readonly now: () => string;
  private readonly origin: string;
  private readonly mosaicCredential: string;
  private readonly fetchImpl: typeof fetch;
  private readonly devStore: LoungeDevStoreBackendV1 | null;
  private devStoreLoaded = false;

  constructor(options: DshLoungeGamesOptions = {}) {
    this.now = options.now ?? (() => new Date().toISOString());
    this.origin = String(
      options.nebulaOrigin ?? process.env.NEBULA_ARCADE_ORIGIN ?? process.env.APOLLO_NODE2_ORIGIN ?? "https://apollo-node-2.hostless.app",
    ).replace(/\/$/, "");
    this.mosaicCredential = (options.mosaicCredential
      ?? process.env.NEBULA_ARCADE_WORKER_CREDENTIAL
      ?? process.env.LOUNGE_COMMAND_CREDENTIAL
      ?? process.env.DSH_SERVICE_SECRET
      ?? "").trim();
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.devStore = options.devStore === false ? null : options.devStore ?? createLoungeDevStoreBackend();
    if (options.databasePath) {
      this.db = new DatabaseSync(options.databasePath, { timeout: 5_000 });
      this.db.exec("PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS dsh_lounge_games(tenant_id TEXT PRIMARY KEY, body TEXT NOT NULL) STRICT;");
    } else {
      this.db = null;
    }
    this.restoreFromDevStore();
  }

  close() { this.db?.close(); }

  private gameEmbedUrl(gameId: string): string {
    if (gameId === MOSAIC_ID) return `${this.origin}/mosaic`;
    return `${this.origin}/apps/nebula-arcade?surface=standalone&view=game&game=${encodeURIComponent(gameId)}`;
  }

  view(tenantId: string): LoungeGamesStateV1 {
    const stored = this.load(tenantId);
    // Expiry on the read path too: the overlay polls view/state, so a
    // game idle past the window clears (and persists) without needing a
    // command. Recent actions are likewise only the fresh window, so
    // stale game actions never render in the chat rail.
    if (this.expireIdleGame(stored)) this.save(tenantId, stored);
    const freshAfter = Date.parse(this.now()) - LOUNGE_ACTIVE_GAME_IDLE_EXPIRY_MS;
    return {
      schemaVersion: 1,
      tenantId,
      updatedAt: stored.updatedAt,
      activeGame: stored.activeGame,
      players: stored.players,
      recentActions: stored.recentActions.filter((action) => Date.parse(action.at) > freshAfter),
      mosaic: {
        ...stored.mosaic,
        generation: "pollinations-free",
        overlayUrl: `${this.origin}/mosaic`,
        snapshotUrl: `${this.origin}/v1/nebula/mosaic/snapshot`,
      },
      catalog: [
        ...NEBULA_ARCADE_GAMES.map((game) => ({ id: game.id, name: game.name, commands: [...game.commands] })),
        { id: MOSAIC_ID, name: MOSAIC_NAME, commands: ["mosaic <theme>", "paint <coord> <color>", "status", "queue"] },
      ],
      hubUrl: `${this.origin}/apps/nebula-arcade?surface=standalone`,
      commandIngress: { transports: ["discord", "twitch", "test"] },
    };
  }

  /** Clears the active game (and its roster) once it has had no action
   * for LOUNGE_ACTIVE_GAME_IDLE_EXPIRY_MS. Returns true when it cleared;
   * callers persist. Legacy rows without lastActionAt fall back to their
   * newest recorded action for the game, then to `since`; if none of
   * those parse, freshness cannot be proved, so it expires. */
  private expireIdleGame(stored: StoredGames): boolean {
    const active = stored.activeGame;
    if (!active) return false;
    const actionTimes = stored.recentActions
      .filter((action) => action.gameId === active.id)
      .map((action) => Date.parse(action.at))
      .filter(Number.isFinite);
    const lastActionMs = Date.parse(active.lastActionAt ?? "")
      || (actionTimes.length ? Math.max(...actionTimes) : Date.parse(active.since));
    if (Number.isFinite(lastActionMs) && Date.parse(this.now()) - lastActionMs < LOUNGE_ACTIVE_GAME_IDLE_EXPIRY_MS) return false;
    stored.activeGame = null;
    stored.players = stored.players.filter((player) => player.gameId !== active.id);
    return true;
  }

  async handleCommand(command: LoungeChatCommandV1): Promise<LoungeGamesCommandResultV1> {
    const tenantId = cleanTenant(command.tenantId);
    const stored = this.load(tenantId);
    // Command path expiry: a stale game must not block a viewer's join
    // or a non-mod switch, or be reported as on screen. Persistence is
    // covered by done() -> view() even when this command is unhandled.
    this.expireIdleGame(stored);
    const text = String(command.text ?? "").trim();
    const userId = String(command.userId ?? "").trim().slice(0, 120);
    const displayName = String(command.displayName ?? userId).trim().slice(0, 80) || userId;
    const privileged = command.isMod === true || command.isOwner === true;
    const done = (handled: boolean, ok: boolean, reply: string | null): LoungeGamesCommandResultV1 => {
      if (handled && ok) this.save(tenantId, stored);
      return { handled, ok, reply, games: this.view(tenantId) };
    };
    if (!userId || !text) return done(false, false, null);

    const record = (gameId: string, action: string, args: string[]) => {
      const at = this.now();
      stored.recentActions = [
        { at, userId, displayName, gameId, command: action, args: args.slice(0, 8) },
        ...stored.recentActions,
      ].slice(0, ACTIONS_MAX);
      // Only actions for the game on screen refresh its idle clock;
      // playing a different game does not keep a stale screen alive.
      if (stored.activeGame?.id === gameId) stored.activeGame.lastActionAt = at;
    };
    const activate = (gameId: string, name: string, via: string) => {
      const at = this.now();
      stored.activeGame = {
        id: gameId, name, since: at, lastActionAt: at, setBy: displayName, via,
        embedUrl: this.gameEmbedUrl(gameId),
      };
    };
    const join = (gameId: string) => {
      if (!stored.players.some((player) => player.userId === userId && player.gameId === gameId)) {
        stored.players = [...stored.players, { userId, displayName, gameId, joinedAt: this.now() }].slice(-PLAYERS_MAX);
      }
    };

    // --- Cosmic Mosaic: !mosaic ..., spmt mosaic ..., paint forms. ---
    const mosaicMatch = /^!(?:mosaic|pixelbattle)\b\s*(.*)$/i.exec(text)
      ?? /^!?@?spmt\s+(?:mosaic|pixelbattle)\b\s*(.*)$/i.exec(text);
    const paintOnly = !mosaicMatch && (/^!paint\b/i.test(text) || /^!?@?spmt\s+paint\b/i.test(text) || /^!?@?spmt\s+[a-t](?:2[0-5]|1\d|[1-9])[a-z]{1,6}$/i.test(text));
    if (mosaicMatch || paintOnly) {
      const paint = parseLoungePaint(text);
      const forwardText = paint
        ? `!mosaic paint ${paint.coordinate} ${paint.color}`
        : `!mosaic ${(mosaicMatch?.[1] ?? "").trim()}`.trim();
      const theme = !paint && mosaicMatch && !/^(help|status|queue|paint|play|brush|view|show|palette|reveal|clear|remove)\b/i.test((mosaicMatch[1] ?? "").trim())
        ? (mosaicMatch[1] ?? "").trim().replace(/^request\s+/i, "").slice(0, 120)
        : null;
      activate(MOSAIC_ID, MOSAIC_NAME, paint ? "paint" : "mosaic");
      join(MOSAIC_ID);
      record(MOSAIC_ID, paint ? "paint" : theme ? "request" : "mosaic", paint ? [paint.coordinate, paint.color] : theme ? [theme] : []);
      if (theme) stored.mosaic.lastTheme = theme;
      if (paint) stored.mosaic.lastPaint = `${paint.coordinate} ${paint.color}`;
      const forwarded = await this.forwardMosaic(command, forwardText);
      stored.mosaic.lastForwardOk = forwarded.ok;
      stored.mosaic.lastForwardAt = this.now();
      if (forwarded.ok) return done(true, true, forwarded.reply ?? "Cosmic Mosaic updated on the Lounge screen.");
      return done(true, true, theme
        ? `Cosmic Mosaic "${theme}" recorded and on the Lounge screen; Nebula generation lane unreachable right now (${forwarded.error}), so artwork generation will retry when Node 2 answers.`
        : `Cosmic Mosaic command recorded; Nebula lane unreachable right now (${forwarded.error}).`);
    }

    // --- Catalog / active-game control: !games, !game <name|off>. ---
    const bang = /^!([a-z]+)\b\s*(.*)$/i.exec(text);
    if (bang && (bang[1]!.toLowerCase() === "games" || bang[1]!.toLowerCase() === "game")) {
      const arg = (bang[2] ?? "").trim();
      if (!arg || bang[1]!.toLowerCase() === "games") {
        const names = NEBULA_ARCADE_GAMES.map((game) => game.name).join(", ");
        const active = stored.activeGame ? ` On screen now: ${stored.activeGame.name}.` : "";
        return done(true, true, `Nebula games on the Lounge: ${names}, Cosmic Mosaic. Play with spmt <game> join, or !mosaic <theme>.${active}`);
      }
      if (/^(off|clear|none)$/i.test(arg)) {
        if (!privileged) return done(true, false, "Only a mod can take the game off the Lounge screen.");
        stored.activeGame = null;
        record(MOSAIC_ID, "game-off", []);
        return done(true, true, "Game cleared from the Lounge screen.");
      }
      const game = findGame(arg);
      if (!game) return done(true, false, `Unknown game "${arg.slice(0, 40)}" — !games lists the Nebula catalog.`);
      if (stored.activeGame && stored.activeGame.id !== game.id && !privileged) {
        return done(true, false, `${stored.activeGame.name} is on the Lounge screen — a mod can switch with !game ${game.id}, or join in with spmt ${game.id} join.`);
      }
      activate(game.id, game.name, "!game");
      join(game.id);
      record(game.id, "activate", []);
      return done(true, true, `${game.name} is now on the Lounge screen — spmt ${game.id} join to play.`);
    }
    if (bang) return done(false, false, null);

    // --- spmt <game> grammar, reused from Nebula's game-hub. ---
    const parsed = parseNebulaMessage(text);
    if (!parsed) return done(false, false, null);
    if (parsed.command === "games" || parsed.command === "game") {
      return this.handleCommand({ ...command, text: `!game ${parsed.args.join(" ")}`.trim() });
    }
    const resolution = resolveNebulaCommand(text, GAME_IDS);
    if (resolution.kind === "none") {
      if (!parsed.gameId && !parsed.command) return done(false, false, null);
      return done(true, false, "Unknown Nebula command — !games lists games, spmt <game> join plays, !mosaic <theme> starts a Mosaic.");
    }
    if (resolution.kind === "choose-game") return done(true, true, resolution.prompt);
    const target = resolution.targets[0]!;
    const game = NEBULA_ARCADE_GAMES.find((item) => item.id === target.gameId)!;
    const action = target.command.toLowerCase();
    if (action === "leave") {
      stored.players = stored.players.filter((player) => !(player.userId === userId && player.gameId === game.id));
    } else {
      join(game.id);
    }
    // First join (or a mod) puts the game on screen; viewers playing a
    // different game don't yank the screen away mid-round.
    if (!stored.activeGame || stored.activeGame.id === game.id || privileged) {
      activate(game.id, game.name, `spmt ${game.id}`);
    }
    record(game.id, action, target.args);
    const roster = stored.players.filter((player) => player.gameId === game.id).length;
    const onScreen = stored.activeGame?.id === game.id;
    return done(true, true, action === "status"
      ? `${game.name}: ${roster} player(s) in${onScreen ? ", on the Lounge screen" : ""}. Commands: ${game.commands.map((item) => `spmt ${game.id} ${item}`).join(", ")}.`
      : `${displayName} → ${game.name} ${action}${target.args.length ? ` ${target.args.join(" ")}` : ""}. ${roster} player(s) in${onScreen ? "; on the Lounge screen" : ""}.`);
  }

  private async forwardMosaic(command: LoungeChatCommandV1, text: string): Promise<{ ok: boolean; reply?: string; error?: string }> {
    if (this.mosaicCredential.length < 16) return { ok: false, error: "mosaic credential unconfigured" };
    try {
      const response = await this.fetchImpl(`${this.origin}/v1/nebula/mosaic/command`, {
        method: "POST",
        signal: AbortSignal.timeout(120_000),
        headers: { "content-type": "application/json", authorization: `Bearer ${this.mosaicCredential}` },
        body: JSON.stringify({
          playerId: String(command.userId).slice(0, 120),
          username: String(command.displayName ?? command.userId).slice(0, 80),
          displayName: String(command.displayName ?? command.userId).slice(0, 80),
          text,
          moderator: command.isMod === true || command.isOwner === true,
        }),
      });
      const body = await response.json().catch(() => null) as { handled?: boolean; reply?: string | null; error?: string } | null;
      if (!response.ok || !body?.handled) return { ok: false, error: `Nebula HTTP ${response.status}` };
      return { ok: true, ...(body.reply ? { reply: body.reply } : {}) };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message.slice(0, 120) : "unreachable" };
    }
  }

  async handleHttp(request: IncomingMessage, response: ServerResponse, url: URL): Promise<boolean> {
    const isGames = url.pathname === "/apps/discord-stream-hub/api/lounge/games" || url.pathname === "/api/discord-stream-hub/lounge/games";
    if (!isGames) return false;
    if (request.method !== "GET") { sendJson(response, 405, { error: "method_not_allowed" }); return true; }
    try {
      sendJson(response, 200, { games: this.view(cleanTenant(url.searchParams.get("tenant") ?? SANDBOX_TENANT)) });
    } catch (error) {
      sendJson(response, 400, { error: error instanceof Error ? error.message.slice(0, 200) : "bad_request" });
    }
    return true;
  }

  private load(tenantId: string): StoredGames {
    if (this.db) {
      const row = this.db.prepare("SELECT body FROM dsh_lounge_games WHERE tenant_id=?").get(tenantId) as { body: string } | undefined;
      if (row) {
        try { return sanitizeStored(JSON.parse(row.body), this.now(), this.origin); } catch { /* fall through */ }
      }
      return emptyStored(this.now(), this.origin);
    }
    return this.memory.get(tenantId) ?? emptyStored(this.now(), this.origin);
  }

  private save(tenantId: string, stored: StoredGames) {
    stored.updatedAt = this.now();
    if (this.db) {
      this.db.prepare("INSERT INTO dsh_lounge_games(tenant_id,body) VALUES(?,?) ON CONFLICT(tenant_id) DO UPDATE SET body=excluded.body")
        .run(tenantId, JSON.stringify(stored));
    } else {
      this.memory.set(tenantId, stored);
    }
    if (tenantId === SANDBOX_TENANT && this.devStore?.enabled) {
      try { this.devStore.save(`lounge-games:${tenantId}`, stored); } catch { /* best-effort */ }
    }
  }

  private restoreFromDevStore() {
    if (!this.devStore?.enabled || this.devStoreLoaded) return;
    this.devStoreLoaded = true;
    void this.devStore.load(`lounge-games:${SANDBOX_TENANT}`).then((value) => {
      if (!value || typeof value !== "object") return;
      const restored = sanitizeStored(value, this.now(), this.origin);
      const current = this.load(SANDBOX_TENANT);
      const localEmpty = !current.activeGame && current.players.length === 0 && current.recentActions.length === 0;
      if (localEmpty || Date.parse(restored.updatedAt) > Date.parse(current.updatedAt)) {
        if (this.db) {
          this.db.prepare("INSERT INTO dsh_lounge_games(tenant_id,body) VALUES(?,?) ON CONFLICT(tenant_id) DO UPDATE SET body=excluded.body")
            .run(SANDBOX_TENANT, JSON.stringify(restored));
        } else {
          this.memory.set(SANDBOX_TENANT, restored);
        }
      }
    }).catch(() => { /* games state degrades to empty, never blocks the overlay */ });
  }
}

function findGame(value: string) {
  const normalized = value.trim().toLowerCase().replace(/[\s_-]+/g, "");
  const id = normalized === "chattag" ? "tag" : normalized;
  return NEBULA_ARCADE_GAMES.find((game) => game.id === id || game.name.toLowerCase().replace(/[\s_-]+/g, "") === id) ?? null;
}

function sanitizeStored(value: unknown, now: string, origin: string): StoredGames {
  const raw = (value ?? {}) as Partial<StoredGames>;
  const empty = emptyStored(now, origin);
  return {
    activeGame: raw.activeGame && typeof raw.activeGame.id === "string" && typeof raw.activeGame.embedUrl === "string"
      ? { ...raw.activeGame, embedUrl: raw.activeGame.embedUrl, ...(typeof raw.activeGame.lastActionAt === "string" ? {} : { lastActionAt: undefined }) } as LoungeActiveGameV1 : null,
    players: Array.isArray(raw.players) ? raw.players.filter((player) => player && typeof player.userId === "string").slice(-PLAYERS_MAX) : [],
    recentActions: Array.isArray(raw.recentActions) ? raw.recentActions.filter((action) => action && typeof action.gameId === "string").slice(0, ACTIONS_MAX) : [],
    mosaic: { ...empty.mosaic, ...(raw.mosaic && typeof raw.mosaic === "object" ? raw.mosaic : {}) },
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : now,
  };
}

function cleanTenant(value: string | undefined | null): string {
  const tenant = String(value ?? SANDBOX_TENANT).trim();
  if (!/^[A-Za-z0-9._:@/-]{1,200}$/.test(tenant)) throw new Error("A valid tenant is required");
  return tenant;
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
