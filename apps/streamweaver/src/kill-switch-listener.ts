import type { NormalizedChatMessageV1 } from "@spmt/contracts";

// Kill-switch ghost listener (MT's settled design, 2026-12-27; design
// point restated by MT in the main chat, 2026-12-29 03:25 CST: "I don't
// need to OAuth it at all do I since no chat").
//
// The switch's hear side only READS chat, so it rides no credential at
// all: this listener connects to Twitch IRC anonymously (a justinfan
// nick, no account, no token — no PASS is ever sent), joins the switch's
// channels, and reads. It cannot speak (no PRIVMSG send path exists in
// this module), cannot be seen in a viewer or member list, and cannot be
// banned. The authorization for !cover never came from a credential; it
// comes from the message itself — Twitch's server stamps the sender's
// login into every message's prefix, a reader cannot forge another
// user's, and evaluateKillSwitchTrigger counts only the broadcaster's
// own message in their own channel.
//
// Until this module, the trigger was fed as an observer on the Chat
// Gateway's fan-out, so the switch heard only what the OAuth'd bot's
// gateway session ingested — every failure of the bot road (presence,
// token, store) was silently the switch's failure too, a dependency the
// design never called for. The listener is the switch's own road. The
// StreamWeaver chat BOT is a different thing entirely (MT, 2026-12-29
// 03:27 CST: the listener and the bot are "2 different things and don't
// cross") — the bot keeps its OAuth road and is untouched by this file.

export const KILL_SWITCH_IRC_URL = "wss://irc-ws.chat.twitch.tv:443";
export const KILL_SWITCH_ANONYMOUS_CONNECTION_ID = "kill-switch-anonymous";

export interface KillSwitchSocketEventLike { data?: unknown; code?: number; reason?: string; }
export interface KillSwitchSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "open" | "message" | "close" | "error", listener: (event: KillSwitchSocketEventLike) => void): void;
}
export type KillSwitchSocketFactory = (url: string) => KillSwitchSocketLike;

export interface KillSwitchChannelTargetV1 { tenantId: string; channelId: string; }

export interface KillSwitchAnonymousListenerOptions {
  targets: KillSwitchChannelTargetV1[];
  onMessage: (message: NormalizedChatMessageV1) => void;
  socketFactory?: KillSwitchSocketFactory;
  url?: string;
  /** Test seam; production nicks are a random justinfan, per connection. */
  nick?: string;
  reconnectDelayMs?: number;
  now?: () => Date;
}

function ircTags(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of raw.split(";")) {
    if (!f) continue;
    const i = f.indexOf("=");
    out[i < 0 ? f : f.slice(0, i)] = (i < 0 ? "" : f.slice(i + 1)).replace(/\\s/g, " ").replace(/\\:/g, ";").replace(/\\r/g, "\r").replace(/\\n/g, "\n").replace(/\\\\/g, "\\");
  }
  return out;
}

function socketText(v: unknown): string {
  if (typeof v === "string") return v;
  if (v instanceof ArrayBuffer) return Buffer.from(v).toString("utf8");
  if (ArrayBuffer.isView(v)) return Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString("utf8");
  return String(v ?? "");
}

function defaultSocketFactory(url: string): KillSwitchSocketLike {
  const Ctor = (globalThis as unknown as { WebSocket?: new (url: string) => KillSwitchSocketLike }).WebSocket;
  if (!Ctor) throw new Error("WebSocket is unavailable in this runtime");
  return new Ctor(url);
}

function cleanChannel(raw: string): string {
  const value = raw.replace(/^#/, "").trim().toLowerCase();
  return /^[a-z0-9_]{1,64}$/.test(value) ? value : "";
}

/** Parse one Twitch IRC line from the anonymous feed into the normalized
 * message shape the trigger evaluator already speaks. The sender login
 * comes from the message prefix, which Twitch's server stamps from the
 * sender's real account — that stamp is the authorization the design
 * relies on. Lines that are not chat messages in a watched channel, and
 * messages whose channel is not a configured target, produce nothing. */
export function parseKillSwitchChatLine(line: string, targetsByChannel: ReadonlyMap<string, string>, now: Date): NormalizedChatMessageV1 | undefined {
  const m = /^(?:@([^ ]+) )?:([^! ]+)!.* PRIVMSG #([^ ]+) :(.*)$/.exec(line);
  if (!m) return undefined;
  const channelId = cleanChannel(m[3] ?? "");
  const tenantId = targetsByChannel.get(channelId);
  if (!tenantId) return undefined;
  const tags = ircTags(m[1] ?? "");
  const username = (m[2] ?? "").trim().toLowerCase();
  if (!username) return undefined;
  const badges = new Set((tags.badges ?? "").split(",").map((v) => v.split("/")[0]).filter(Boolean));
  const roles: Array<"broadcaster" | "moderator" | "member"> = ["member"];
  if (badges.has("broadcaster")) roles.unshift("broadcaster");
  else if (badges.has("moderator") || tags.mod === "1") roles.unshift("moderator");
  const sentTs = tags["tmi-sent-ts"];
  const occurredAt = sentTs && Number.isFinite(Number(sentTs)) ? new Date(Number(sentTs)).toISOString() : now.toISOString();
  return {
    schemaVersion: 1,
    tenantId,
    provider: "twitch",
    connectionId: KILL_SWITCH_ANONYMOUS_CONNECTION_ID,
    channelId,
    messageId: tags.id ?? `kill-switch-${now.getTime()}-${username}`,
    text: m[4] ?? "",
    occurredAt,
    actor: {
      providerUserId: tags["user-id"] ?? username,
      username,
      ...(tags["display-name"] ? { displayName: tags["display-name"] } : {}),
      isBot: badges.has("bot"),
      roles,
    },
    mentions: [],
  };
}

export class KillSwitchAnonymousListener {
  private readonly targetsByChannel = new Map<string, string>();
  private readonly socketFactory: KillSwitchSocketFactory;
  private readonly url: string;
  private readonly reconnectDelayMs: number;
  private readonly now: () => Date;
  private socket: KillSwitchSocketLike | undefined;
  private started = false;
  private intentionalClose = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private reconnectAttempts = 0;

  constructor(private readonly options: KillSwitchAnonymousListenerOptions) {
    for (const target of options.targets) {
      const channelId = cleanChannel(target.channelId);
      if (target.tenantId && channelId) this.targetsByChannel.set(channelId, target.tenantId);
    }
    this.socketFactory = options.socketFactory ?? defaultSocketFactory;
    this.url = options.url ?? KILL_SWITCH_IRC_URL;
    this.reconnectDelayMs = options.reconnectDelayMs ?? 5_000;
    this.now = options.now ?? (() => new Date());
  }

  get targetChannels(): string[] { return [...this.targetsByChannel.keys()]; }

  /** Idempotent: the runtime's reconcile cadence may call this on every
   * pass; only the first call connects. Degrade-don't-die throughout —
   * a dead listener logs and retries, it never throws into the caller. */
  start(): void {
    if (this.started) return;
    this.started = true;
    this.intentionalClose = false;
    if (this.targetsByChannel.size === 0) return;
    this.connect();
  }

  stop(): void {
    this.started = false;
    this.intentionalClose = true;
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = undefined; }
    const socket = this.socket;
    this.socket = undefined;
    if (socket) { try { socket.close(1000, "kill-switch listener stop"); } catch { /* already gone */ } }
  }

  private connect(): void {
    if (!this.started || this.socket) return;
    let socket: KillSwitchSocketLike;
    try {
      socket = this.socketFactory(this.url);
    } catch (error) {
      console.warn("[streamweaver] kill-switch listener could not open its anonymous connection; retrying:", error instanceof Error ? error.message : "unknown error");
      this.scheduleReconnect();
      return;
    }
    this.socket = socket;
    const nick = this.options.nick ?? `justinfan${Math.floor(10_000 + Math.random() * 89_999)}`;
    socket.addEventListener("open", () => {
      const attempts = this.reconnectAttempts;
      this.reconnectAttempts = 0;
      // Anonymous read-only login: a justinfan nick and NO password —
      // no account, no token, nothing that can expire or be revoked.
      socket.send("CAP REQ :twitch.tv/tags twitch.tv/commands\r\n");
      socket.send(`NICK ${nick}\r\n`);
      for (const channelId of this.targetsByChannel.keys()) socket.send(`JOIN #${channelId}\r\n`);
      // Server-side evidence only: a healthy ghost is otherwise silent,
      // so this one line is how the crew proves from the node's own logs
      // which channels the listener actually joined. It changes nothing
      // on the wire — the listener still sends only CAP, NICK, JOIN,
      // PONG, and never appears in any channel.
      console.info(`[streamweaver] kill-switch listener connected anonymously; listening on ${[...this.targetsByChannel.keys()].map((channelId) => `#${channelId}`).join(", ")}${attempts > 0 ? ` (reconnected after ${attempts} attempt${attempts === 1 ? "" : "s"})` : ""}`);
    });
    socket.addEventListener("message", (event) => {
      for (const line of socketText(event.data).split(/\r?\n/).filter(Boolean)) {
        if (line.startsWith("PING")) { socket.send(line.replace(/^PING/, "PONG") + "\r\n"); continue; }
        if (/ RECONNECT(?:\s|$)/.test(line)) { try { socket.close(); } catch { /* reconnect below */ } continue; }
        try {
          const message = parseKillSwitchChatLine(line, this.targetsByChannel, this.now());
          if (message) this.options.onMessage(message);
        } catch (error) {
          console.warn("[streamweaver] kill-switch listener dropped a message it could not read:", error instanceof Error ? error.message : "unknown error");
        }
      }
    });
    socket.addEventListener("error", () => {
      // The close event that follows drives the reconnect; an error on a
      // read-only listener is weather, not a state anyone must act on.
    });
    socket.addEventListener("close", () => {
      if (this.socket === socket) this.socket = undefined;
      if (!this.intentionalClose && this.started) {
        // The drop is part of the trail too (MT, 2026-12-29 05:27 CST):
        // the reconnect attempt and its landing (the connect line
        // above, marked as a reconnect) bracket every gap in hearing.
        console.info("[streamweaver] kill-switch listener connection dropped; reconnecting");
        this.scheduleReconnect();
      }
    });
  }

  private scheduleReconnect(): void {
    if (!this.started || this.intentionalClose || this.reconnectTimer) return;
    const delay = Math.min(this.reconnectDelayMs * 2 ** this.reconnectAttempts, 60_000);
    this.reconnectAttempts += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      this.connect();
    }, delay);
    (this.reconnectTimer as { unref?: () => void }).unref?.();
  }
}
