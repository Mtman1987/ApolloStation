import { createHash } from "node:crypto";

// Twitch bot presence, the normal road — MT's donor rule, read from
// his own code (MT's order, main chat, 2026-12-29 05:41 CST: "add
// the bot like normal"; transport settled by the donor-code read at
// his 05:58 CST direction: "read it first — the code is the spec").
//
// What the donor's in-chat bot actually does (streamweaver @
// 911595db, traced end to end): the bot CONNECTS over IRC —
// setupTwitchClient dials a tmi client with the bot's stored token
// (identity { username, password: "oauth:" + token }, channels:
// [broadcaster]) — and every conversational send funnels through
// sendWithSharedChatAwareness (src/services/shared-chat.ts), which
// chooses the road PER SEND:
//   - normal chat: the IRC client's say() — PRIVMSG on the
//     connection she already holds;
//   - shared chat: the Twitch API — POST /helix/chat/messages with
//     for_source_only: true, so the message stays in its own chat
//     instead of mirroring to every participant — and if the API
//     send fails, the donor REFUSES to fall back to IRC ("skipping
//     IRC fallback to avoid mirrored shared-chat bot output").
// Shared-chat detection is the donor's own: GET
// /helix/shared_chat/session?broadcaster_id=…, cached 60 seconds
// per channel; 404/204 means not shared; a session_id or more than
// one participant means shared.
//
// This module carries that shape into the one Apollo process that
// holds the bot credential in its own store (spmt-service, Node 1):
// it reads its own desired bot connections, resolves each
// credential in-process (the credential authority refreshes it —
// the donor's ensureValidToken step), dials IRC directly, and
// routes its speech through the same shared-chat awareness. No
// gateway reconcile loop, no discovery fetch, no fleet service
// token — the machinery whose failures filled 2026-12-29 is not in
// this road. (An IRC-only build of this module landed as PR #1084
// and an API-only rewrite was drafted under a since-corrected
// carry; the donor read above is the spec both were missing, and
// this build follows it.)
//
// The IRC wire sequence follows Twitch's developer documentation:
// CAP REQ :twitch.tv/membership twitch.tv/tags twitch.tv/commands,
// then PASS oauth:<token> and NICK <login> IN THAT ORDER, JOIN on
// the 001 welcome, every PING answered with PONG :tmi.twitch.tv.
//
// Rate discipline is built in, per the same docs: a regular account
// may post 20 messages per 30 seconds per channel, and an account
// that exceeds the limit has its messages silently ignored by
// Twitch for an hour. Speech is therefore sparse BY CONSTRUCTION:
// the only message this module can send is one greeting per join,
// once-guarded and interval-floored, on whichever road the shared
// check chooses. Command responses are a different road (the
// command runtime's); they do not pass through here.
//
// Reconnect follows the donor: a dropped connection retries with
// growing backoff, but an AUTHENTICATION failure does not retry at
// all — it pauses until the credential changes (the donor's
// scheduleRetry / isAuthFailure split), because dialing again with a
// dead token is how an account earns a real refusal. Every
// lifecycle event is logged under this module's name (MT,
// 2026-12-29 05:27 CST: a component that records nothing cannot be
// diagnosed), and every Twitch NOTICE is logged verbatim.

export const TWITCH_IRC_WS_URL = "wss://irc-ws.chat.twitch.tv:443";
export const TWITCH_IRC_CAPABILITIES = "twitch.tv/membership twitch.tv/tags twitch.tv/commands";
export const TWITCH_SEND_CHAT_MESSAGE_URL = "https://api.twitch.tv/helix/chat/messages";
export const TWITCH_SHARED_CHAT_SESSION_URL = "https://api.twitch.tv/helix/shared_chat/session";
export const SHARED_CHAT_CACHE_MS = 60_000;

export interface TwitchBotSession {
  tenantId: string;
  channel: string;
  login: string;
  /** The broadcaster's Twitch user id — whose chat room she sits in. */
  broadcasterId: string;
  /** The bot's own Twitch user id — must equal the token's user. */
  senderId: string;
  clientId: string;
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
  /** App access token minter (client credentials), the donor's first lookup/send candidate. */
  getAppToken?: () => Promise<string | undefined>;
  fetchImpl?: typeof fetch;
  socketFactory?: BotPresenceSocketFactory;
  url?: string;
  sweepIntervalMs?: number;
  reconnectBaseMs?: number;
  reconnectCapMs?: number;
  minSpeakIntervalMs?: number;
  sharedChatCacheMs?: number;
  greetingFor?: (session: TwitchBotSession) => string;
  onStatus?: (state: "ready" | "degraded", detail: string) => void;
  log?: (message: string) => void;
  now?: () => number;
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
const sessionKey = (session: TwitchBotSession) => `${session.tenantId}|${session.channel.toLowerCase()}|${session.login.toLowerCase()}`;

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

export function createTwitchBotPresence(options: TwitchBotPresenceOptions) {
  const log = options.log ?? ((message: string) => console.info(`[spmt] twitch bot presence: ${message}`));
  const fetchImpl = options.fetchImpl ?? fetch;
  const socketFactory = options.socketFactory ?? defaultSocketFactory;
  const url = options.url ?? TWITCH_IRC_WS_URL;
  const sweepIntervalMs = options.sweepIntervalMs ?? 30_000;
  const reconnectBaseMs = options.reconnectBaseMs ?? 5_000;
  const reconnectCapMs = options.reconnectCapMs ?? 300_000;
  const minSpeakIntervalMs = options.minSpeakIntervalMs ?? 2_000;
  const sharedChatCacheMs = options.sharedChatCacheMs ?? SHARED_CHAT_CACHE_MS;
  const greetingFor = options.greetingFor ?? ((session: TwitchBotSession) => `${session.login} is online.`);
  const now = options.now ?? (() => Date.now());
  const states = new Map<string, SessionState>();
  const sharedCache = new Map<string, { isShared: boolean; expires: number }>();
  let sweepTimer: ReturnType<typeof setInterval> | undefined;
  let sweepInFlight: Promise<void> | undefined;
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

  // --- The donor's shared-chat detection (shared-chat.ts,
  // isChannelInSharedChat): Helix session lookup, 60s cache,
  // session_id or >1 participant means shared; every failure mode
  // resolves to "not shared", as the donor's does. Candidates are
  // the session's own user token and the app token.
  const isChannelShared = async (state: SessionState): Promise<boolean> => {
    const channel = state.session.channel.toLowerCase();
    const cached = sharedCache.get(channel);
    if (cached && now() < cached.expires) return cached.isShared;
    let isShared = false;
    try {
      const candidates: string[] = [state.session.accessToken];
      const appToken = options.getAppToken ? await options.getAppToken().catch(() => undefined) : undefined;
      if (appToken && appToken !== state.session.accessToken) candidates.push(appToken);
      for (const token of candidates) {
        const response = await fetchImpl(`${TWITCH_SHARED_CHAT_SESSION_URL}?broadcaster_id=${encodeURIComponent(state.session.broadcasterId)}`, {
          headers: { authorization: `Bearer ${token}`, "client-id": state.session.clientId },
          redirect: "error",
          signal: AbortSignal.timeout(10_000),
        });
        if (response.status === 404 || response.status === 204) { isShared = false; break; }
        if (!response.ok) continue;
        const body = await response.json() as { data?: Array<{ session_id?: string; participants?: unknown[] }> };
        const session = Array.isArray(body.data) ? body.data[0] : undefined;
        isShared = Boolean(session?.session_id || (Array.isArray(session?.participants) && session.participants.length > 1));
        break;
      }
    } catch { isShared = false; }
    sharedCache.set(channel, { isShared, expires: now() + sharedChatCacheMs });
    log(`${state.session.login} #${state.session.channel}: shared-chat check — ${isShared ? "IN a shared session" : "not shared"}`);
    return isShared;
  };

  // --- The donor's shared send (shared-chat.ts, sendViaHelixAPI):
  // POST /helix/chat/messages with for_source_only: true; candidates
  // app token first, then the bot's user token; success only on
  // Twitch's receipt (is_sent + message_id). Permission refusals are
  // recognized by Twitch's own error text, as the donor recognizes
  // them.
  const sendSourceOnlyViaApi = async (state: SessionState, text: string): Promise<boolean> => {
    const { session } = state;
    const candidates: Array<{ kind: string; token: string }> = [];
    const appToken = options.getAppToken ? await options.getAppToken().catch(() => undefined) : undefined;
    if (appToken) candidates.push({ kind: "app", token: appToken });
    candidates.push({ kind: "bot", token: session.accessToken });
    let permissionFailure = false;
    let lastDetail = "";
    for (const candidate of candidates) {
      try {
        const response = await fetchImpl(TWITCH_SEND_CHAT_MESSAGE_URL, {
          method: "POST",
          headers: { authorization: `Bearer ${candidate.token}`, "client-id": session.clientId, "content-type": "application/json" },
          body: JSON.stringify({ broadcaster_id: session.broadcasterId, sender_id: session.senderId, message: text, for_source_only: true }),
          redirect: "error",
          signal: AbortSignal.timeout(15_000),
        });
        if (response.ok) {
          const body = await response.json().catch(() => null) as { data?: Array<{ message_id?: string; is_sent?: boolean; drop_reason?: { code?: string; message?: string } | null }> } | null;
          const receipt = body?.data?.[0];
          if (receipt?.is_sent === true && receipt.message_id) {
            log(`${session.login} said in #${session.channel} (source-only API, ${candidate.kind} token): ${text} (Twitch message ${receipt.message_id})`);
            return true;
          }
          lastDetail = `Twitch did not confirm delivery: ${receipt?.drop_reason?.message || receipt?.drop_reason?.code || "missing receipt"}`;
          log(`${session.login} to #${session.channel}: source-only send NOT confirmed — ${lastDetail}`);
          return false;
        }
        lastDetail = (await response.text()).slice(0, 300);
        log(`${session.login} to #${session.channel}: source-only send failed on the ${candidate.kind} token (HTTP ${response.status}): ${lastDetail}`);
        const lower = lastDetail.toLowerCase();
        permissionFailure ||= lower.includes("channel:bot") || lower.includes("user:bot") || lower.includes("user:write:chat")
          || lower.includes("sender must be a moderator") || lower.includes("must have authorized") || lower.includes("sender_id must match");
      } catch (error) {
        lastDetail = error instanceof Error ? error.message : String(error);
        log(`${session.login} to #${session.channel}: source-only send errored on the ${candidate.kind} token (${lastDetail})`);
      }
    }
    if (permissionFailure) {
      log(`${session.login} to #${session.channel}: source-only send needs Twitch bot permissions for this channel (user:write:chat on the bot, or user:bot + channel:bot / moderator standing for the app-token road). The message was NOT sent through IRC — IRC would mirror it into every shared-chat participant.`);
    }
    return false;
  };

  // --- Speech, routed the donor's way: the shared check chooses the
  // road for every send. The greeting is this build's only send;
  // the routing itself is the donor's sendWithSharedChatAwareness.
  const speak = async (state: SessionState, text: string): Promise<void> => {
    if (await isChannelShared(state)) {
      await sendSourceOnlyViaApi(state, text);
      return;
    }
    // Normal road: PRIVMSG on her own IRC connection. The restraint
    // is structural — the greeting is the only call site, it fires
    // once per join, and the interval floor binds any future one.
    if (!state.socket || state.socket.readyState !== 1) return;
    if (state.speakCountThisJoin >= 1) return;
    if (now() - state.lastSpokeAt < minSpeakIntervalMs) return;
    state.socket.send(`PRIVMSG #${state.session.channel} :${text}`);
    state.speakCountThisJoin += 1;
    state.lastSpokeAt = now();
    log(`${state.session.login} in #${state.session.channel} said: ${text}`);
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

  const markAuthFailed = (state: SessionState, reason: string) => {
    if (state.authFailedFingerprint !== state.tokenFingerprint) {
      state.authFailedFingerprint = state.tokenFingerprint;
      log(`${state.session.login} to #${state.session.channel}: AUTHENTICATION FAILED (${reason}) — not retrying; presence resumes when the credential changes (re-authorization)`);
    }
    clearReconnect(state);
    state.socket?.close();
    reportStatus();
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
    // greeting is spoken here — once, on arrival, routed by the
    // shared check like every send in the donor.
    const join = /^:([^!]+)![^ ]+ JOIN #([^ ]+)$/.exec(line);
    if (join && (join[1] ?? "").toLowerCase() === state.session.login.toLowerCase() && (join[2] ?? "").toLowerCase() === state.session.channel.toLowerCase()) {
      log(`${state.session.login} is in #${state.session.channel} chat`);
      reportStatus();
      if (!state.greeted) { state.greeted = true; void speak(state, greetingFor(state.session)); }
    }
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

  const sweepOnce = async () => {
    if (stopped) return;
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
    }
  };

  const sweep = (): Promise<void> => {
    if (sweepInFlight) return sweepInFlight;
    sweepInFlight = sweepOnce().finally(() => { sweepInFlight = undefined; });
    return sweepInFlight;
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
    /** Test seam: run one sweep; if one is already running, await it, then run another. */
    async sweepNow() {
      if (sweepInFlight) { try { await sweepInFlight; } catch { /* the in-flight sweep logs its own failures */ } }
      await sweep();
    },
    snapshot() {
      return [...states.values()].map((s) => ({ login: s.session.login, channel: s.session.channel, phase: s.phase, greeted: s.greeted, authFailed: s.authFailedFingerprint !== undefined }));
    },
  };
}
