import { createHash } from "node:crypto";

// Twitch bot presence, the NORMAL road (MT's order, main chat,
// 2026-12-29 05:41 CST: "Can you just add the bot like normal so this
// can all end — we know how to do that, pretty much every legacy app
// I own does it").
//
// The donor road, from MT's own streamweaver
// (src/services/twitch-client.ts, setupTwitchClient): the app that
// holds the bot's credential dials Twitch chat itself, in its own
// process — stored tokens in, tmi.Client({ identity: { username,
// password: "oauth:" + token }, channels: [broadcaster] }).connect()
// out. No gateway reconcile loop collects the connection, no discovery
// endpoint is fetched, no fleet service token is exchanged. The
// "presence" failures of 2026-12-29 were all in that collecting
// machinery; the bot herself was never dialed. This module is that
// donor shape carried into Apollo: the authority service — the one
// process that already holds the bot credential in its own store —
// reads its own desired bot connections, resolves each credential
// in-process (the credential authority refreshes it, the donor's
// ensureValidToken step), and opens the IRC connection directly.
//
// The wire sequence follows Twitch's own developer docs (read at MT's
// order, 2026-12-29 05:44 CST): connect wss://irc-ws.chat.twitch.tv:443,
// then CAP REQ :twitch.tv/membership twitch.tv/tags twitch.tv/commands,
// then PASS oauth:<token> and NICK <bot login> IN THAT ORDER, JOIN the
// channel on the 001 welcome, speak with PRIVMSG, and answer every
// PING with PONG :tmi.twitch.tv or the server ends the connection.
// The bot authorize scopes Apollo already issues (chat:read,
// chat:edit) are exactly the scopes this road needs.
//
// Rate discipline is built in, per the same docs: a regular account
// may post 20 messages per 30 seconds per channel, and an account
// that exceeds the limit has its messages silently ignored by Twitch
// for an hour. This module's speech is therefore sparse BY
// CONSTRUCTION: the only PRIVMSG it can ever send is one greeting per
// join, behind a per-connection once-guard and a minimum-interval
// floor. Command responses are a different road (the command
// runtime's); they do not pass through here.
//
// Reconnect follows the donor: a dropped connection retries with
// growing backoff, but an AUTHENTICATION failure does not retry at
// all — it pauses until the credential changes (the donor's
// scheduleRetry / isAuthFailure split), because dialing again with a
// dead token is how an account earns a real refusal. Every lifecycle
// event is logged under this module's name (MT, 2026-12-29 05:27 CST:
// a component that records nothing cannot be diagnosed).

export const TWITCH_IRC_WS_URL = "wss://irc-ws.chat.twitch.tv:443";
export const TWITCH_IRC_CAPABILITIES = "twitch.tv/membership twitch.tv/tags twitch.tv/commands";

export interface TwitchBotSession {
  tenantId: string;
  channel: string;
  login: string;
  accessToken: string;
}

export interface BotPresenceSocketEventLike { data?: unknown; code?: number; reason?: string; }
export interface BotPresenceSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "open" | "message" | "close" | "error", listener: (event: BotPresenceSocketEventLike) => void): void;
}
export type BotPresenceSocketFactory = (url: string) => BotPresenceSocketLike;

export interface TwitchBotPresenceOptions {
  /** The desired, connectable bot sessions right now (fresh token each call). */
  listSessions: () => Promise<TwitchBotSession[]>;
  socketFactory?: BotPresenceSocketFactory;
  url?: string;
  sweepIntervalMs?: number;
  reconnectBaseMs?: number;
  reconnectCapMs?: number;
  minSpeakIntervalMs?: number;
  greetingFor?: (session: TwitchBotSession) => string;
  onStatus?: (state: "ready" | "degraded", detail: string) => void;
  log?: (message: string) => void;
}

interface SessionState {
  key: string;
  session: TwitchBotSession;
  tokenFingerprint: string;
  socket?: BotPresenceSocketLike | undefined;
  phase: "idle" | "connecting" | "online";
  greeted: boolean;
  speakCountThisJoin: number;
  lastSpokeAt: number;
  attempts: number;
  authFailedFingerprint?: string | undefined;
  reconnectTimer?: ReturnType<typeof setTimeout> | undefined;
  closing: boolean;
}

const tokenFingerprint = (token: string) => createHash("sha256").update(token).digest("hex").slice(0, 12);

function socketText(value: unknown): string {
  if (typeof value === "string") return value;
  if (value instanceof ArrayBuffer) return Buffer.from(value).toString("utf8");
  if (ArrayBuffer.isView(value)) return Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString("utf8");
  return String(value ?? "");
}

function defaultSocketFactory(url: string): BotPresenceSocketLike {
  const Ctor = (globalThis as unknown as { WebSocket?: new (url: string) => BotPresenceSocketLike }).WebSocket;
  if (!Ctor) throw new Error("WebSocket is unavailable in this runtime");
  return new Ctor(url);
}

const sessionKey = (session: TwitchBotSession) => `${session.tenantId}|${session.channel.toLowerCase()}|${session.login.toLowerCase()}`;

export function createTwitchBotPresence(options: TwitchBotPresenceOptions) {
  const log = options.log ?? ((message: string) => console.info(`[spmt] twitch bot presence: ${message}`));
  const socketFactory = options.socketFactory ?? defaultSocketFactory;
  const url = options.url ?? TWITCH_IRC_WS_URL;
  const sweepIntervalMs = options.sweepIntervalMs ?? 30_000;
  const reconnectBaseMs = options.reconnectBaseMs ?? 5_000;
  const reconnectCapMs = options.reconnectCapMs ?? 300_000;
  const minSpeakIntervalMs = options.minSpeakIntervalMs ?? 2_000;
  const greetingFor = options.greetingFor ?? ((session: TwitchBotSession) => `${session.login} is online.`);
  const states = new Map<string, SessionState>();
  let sweepTimer: ReturnType<typeof setInterval> | undefined;
  let sweeping = false;
  let stopped = true;

  const reportStatus = () => {
    if (!options.onStatus) return;
    const all = [...states.values()];
    if (!all.length) { options.onStatus("degraded", "no desired bot connections"); return; }
    const online = all.filter((s) => s.phase === "online");
    if (online.length === all.length) { options.onStatus("ready", online.map((s) => `${s.session.login} in #${s.session.channel}`).join(", ").slice(0, 200)); return; }
    const blocked = all.find((s) => s.authFailedFingerprint);
    options.onStatus("degraded", (blocked ? `${blocked.session.login} authentication failed; paused until the credential changes` : `${online.length}/${all.length} bot connections online`).slice(0, 200));
  };

  const clearReconnect = (state: SessionState) => {
    if (state.reconnectTimer) { clearTimeout(state.reconnectTimer); state.reconnectTimer = undefined; }
  };

  const scheduleReconnect = (state: SessionState, reason: string) => {
    if (stopped || state.closing) return;
    if (state.authFailedFingerprint === state.tokenFingerprint) return; // auth failure: no retry until the credential changes (donor rule)
    clearReconnect(state);
    const delay = Math.min(reconnectBaseMs * 2 ** state.attempts, reconnectCapMs);
    state.attempts += 1;
    log(`${state.session.login} to #${state.session.channel}: reconnect ${state.attempts} in ${delay}ms (${reason})`);
    state.reconnectTimer = setTimeout(() => { state.reconnectTimer = undefined; connect(state); }, delay);
    state.reconnectTimer.unref?.();
  };

  const speak = (state: SessionState, text: string) => {
    // The restraint is structural: the greeting is the only call site,
    // it fires once per join, and the interval floor below binds any
    // future call site added to this module.
    if (!state.socket || state.socket.readyState !== 1) return;
    if (state.speakCountThisJoin >= 1) return;
    const now = Date.now();
    if (now - state.lastSpokeAt < minSpeakIntervalMs) return;
    state.socket.send(`PRIVMSG #${state.session.channel} :${text}`);
    state.speakCountThisJoin += 1;
    state.lastSpokeAt = now;
    log(`${state.session.login} in #${state.session.channel} said: ${text}`);
  };

  const handleLine = (state: SessionState, line: string) => {
    if (line.startsWith("PING")) { state.socket?.send("PONG :tmi.twitch.tv"); return; }
    // :tmi.twitch.tv 001 <nick> :Welcome, GLHF! — registration complete; join.
    if (/^:tmi\.twitch\.tv 001 /.test(line)) {
      state.phase = "online";
      state.attempts = 0;
      log(`${state.session.login}: registered with Twitch; joining #${state.session.channel}`);
      state.socket?.send(`JOIN #${state.session.channel}`);
      return;
    }
    const notice = /^:[^ ]+ NOTICE [^ ]+ :(.*)$/.exec(line);
    if (notice) {
      const text = notice[1] ?? "";
      // Every NOTICE is logged verbatim: Twitch's named, fixable
      // conditions (authentication failure, a channel requiring a
      // verified phone number on the account) arrive on this line,
      // and the record quotes Twitch's own words, never a paraphrase.
      log(`${state.session.login} #${state.session.channel}: NOTICE from Twitch: ${text}`);
      if (/login authentication failed|login unsuccessful/i.test(text)) markAuthFailed(state, text);
      return;
    }
    if (/^:[^ ]+ 464 /.test(line)) { markAuthFailed(state, "464 bad PASS"); return; }
    if (/^:tmi\.twitch\.tv RECONNECT\b/.test(line)) {
      log(`${state.session.login}: Twitch asked for a reconnect; reconnecting`);
      state.socket?.close();
      return;
    }
    // Own JOIN echo: Twitch confirms the bot is in the channel. The
    // greeting is spoken here — once, on arrival, by design.
    const join = /^:([^!]+)![^ ]+ JOIN #([^ ]+)$/.exec(line);
    if (join && (join[1] ?? "").toLowerCase() === state.session.login.toLowerCase() && (join[2] ?? "").toLowerCase() === state.session.channel.toLowerCase()) {
      log(`${state.session.login} is in #${state.session.channel} chat`);
      reportStatus();
      if (!state.greeted) { state.greeted = true; speak(state, greetingFor(state.session)); }
    }
  };

  const markAuthFailed = (state: SessionState, reason: string) => {
    if (state.authFailedFingerprint !== state.tokenFingerprint) {
      state.authFailedFingerprint = state.tokenFingerprint;
      log(`${state.session.login} to #${state.session.channel}: AUTHENTICATION FAILED (${reason}) — not retrying; presence resumes when the credential changes (re-authorization)`);
    }
    clearReconnect(state);
    state.socket?.close();
    reportStatus();
  };

  const connect = (state: SessionState) => {
    if (stopped || state.closing) return;
    if (state.authFailedFingerprint === state.tokenFingerprint) return;
    if (state.socket) return;
    state.phase = "connecting";
    state.greeted = false;
    state.speakCountThisJoin = 0;
    log(`${state.session.login}: connecting to Twitch chat for #${state.session.channel}`);
    let socket: BotPresenceSocketLike;
    try { socket = socketFactory(url); } catch (error) {
      log(`${state.session.login}: socket could not be created (${error instanceof Error ? error.message : String(error)}); backing off`);
      state.phase = "idle";
      scheduleReconnect(state, "socket creation failed");
      return;
    }
    state.socket = socket;
    let buffer = "";
    socket.addEventListener("open", () => {
      // Twitch's documented order: capabilities first, then PASS,
      // then NICK — PASS before NICK or authentication fails.
      socket.send(`CAP REQ :${TWITCH_IRC_CAPABILITIES}`);
      socket.send(`PASS oauth:${state.session.accessToken}`);
      socket.send(`NICK ${state.session.login}`);
    });
    socket.addEventListener("message", (event) => {
      buffer += socketText(event.data);
      let index = buffer.indexOf("\r\n");
      while (index >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        if (line) { try { handleLine(state, line); } catch (error) { log(`${state.session.login}: line handling failed (${error instanceof Error ? error.message : String(error)})`); } }
        index = buffer.indexOf("\r\n");
      }
    });
    socket.addEventListener("error", () => {
      log(`${state.session.login} to #${state.session.channel}: socket error`);
    });
    socket.addEventListener("close", (event) => {
      if (state.socket === socket) state.socket = undefined;
      state.phase = "idle";
      log(`${state.session.login} to #${state.session.channel}: connection closed${event.code ? ` (code ${event.code})` : ""}`);
      reportStatus();
      scheduleReconnect(state, "connection closed");
    });
  };

  const dropState = (state: SessionState, reason: string) => {
    state.closing = true;
    clearReconnect(state);
    state.socket?.close();
    state.socket = undefined;
    states.delete(state.key);
    log(`${state.session.login} to #${state.session.channel}: presence ended (${reason})`);
  };

  const sweep = async () => {
    if (sweeping || stopped) return;
    sweeping = true;
    try {
      const sessions = await options.listSessions();
      const desired = new Map<string, TwitchBotSession>();
      for (const session of sessions) desired.set(sessionKey(session), session);
      for (const state of [...states.values()]) {
        if (!desired.has(state.key)) dropState(state, "connection no longer desired");
      }
      for (const [key, session] of desired) {
        const fingerprint = tokenFingerprint(session.accessToken);
        const existing = states.get(key);
        if (!existing) {
          const state: SessionState = { key, session, tokenFingerprint: fingerprint, phase: "idle", greeted: false, speakCountThisJoin: 0, lastSpokeAt: 0, attempts: 0, closing: false };
          states.set(key, state);
          connect(state);
          continue;
        }
        existing.session = session;
        if (fingerprint !== existing.tokenFingerprint) {
          existing.tokenFingerprint = fingerprint;
          if (existing.authFailedFingerprint && existing.authFailedFingerprint !== fingerprint) {
            existing.authFailedFingerprint = undefined;
            log(`${session.login} to #${session.channel}: credential changed; authentication pause lifted`);
          }
        }
        if (!existing.socket && !existing.reconnectTimer) connect(existing);
      }
      reportStatus();
    } catch (error) {
      log(`session sweep failed (${error instanceof Error ? error.message : String(error)}); existing connections left as they are`);
    } finally {
      sweeping = false;
    }
  };

  return {
    start() {
      if (!stopped) return;
      stopped = false;
      void sweep();
      sweepTimer = setInterval(() => { void sweep(); }, sweepIntervalMs);
      sweepTimer.unref?.();
    },
    async stop() {
      stopped = true;
      if (sweepTimer) { clearInterval(sweepTimer); sweepTimer = undefined; }
      for (const state of [...states.values()]) dropState(state, "service stopping");
    },
    /** Test seam: run one sweep immediately. */
    sweepNow: sweep,
    snapshot() {
      return [...states.values()].map((s) => ({ login: s.session.login, channel: s.session.channel, phase: s.phase, greeted: s.greeted, authFailed: s.authFailedFingerprint !== undefined }));
    },
  };
}
