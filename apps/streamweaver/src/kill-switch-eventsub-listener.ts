import type { NormalizedChatMessageV1 } from "@spmt/contracts";

// Kill-switch listener (MT's settled design, restated and corrected by
// MT across the main chat, 2026-12-29 05:40–05:55 CST; build taken over
// by the main chat on his direct order, 06:16 CST).
//
// The switch's hear side is a Twitch EventSub subscription — a feed,
// not a seat in the room. This listener connects to the EventSub
// websocket signed in on the tenant broadcaster's own credential,
// drawn through the shared grant authority with the read-only
// "chat:listen" capability (user:read:chat and nothing else), and
// subscribes to channel.chat.message for the switch's written channel
// list. EventSub only delivers: this module contains no send path to
// chat at all — no PRIVMSG, no Send Chat Message call — so the
// listener can never speak, never appears in a viewer or member list,
// and gives a moderator nothing to ban, because it never enters the
// room. That is the invisibility the design always wanted, reached
// through the signed-in road instead of the anonymous one.
//
// This module REPLACES the anonymous justinfan ghost listener
// (kill-switch-listener.ts, PR #1076 and its trail follow-ups), which
// MT retired on 2026-12-29 05:49 CST: "It's not worth it to be
// anonymous" — an anonymous reader needs a rendered page and eyes to
// read it; a signed-in EventSub feed hands the messages over as data.
// The StreamWeaver chat BOT is a different thing entirely and does not
// cross this one (MT, 2026-12-29 03:27 CST).
//
// The shape follows the codebase's own EventSub client
// (twitch-eventsub.ts) and MT's donor EventSub service: one websocket
// per tenant, subscriptions created on the session welcome frame,
// reconnect on Twitch's request or on a dead keepalive, and
// degrade-don't-die throughout — a listener that cannot connect logs
// why and retries; it never throws into its caller.
//
// One hard exception to the retry rule (MT's rate-limit catch,
// 2026-12-29): a LOCAL failure — the tenant's grant not ready, a
// dropped socket, a dead keepalive — never touches Twitch, so it may
// keep the reconnect cadence. But once the listener actually knocks
// on Twitch and Twitch REFUSES it — a subscription-create HTTP
// error, an authorization refusal on the road to subscribing, or a
// revocation for a lost authorization — the listener PARKS: it
// writes the refusal and its reason to the trail and stops. It does
// not retry on any timer, because a fixed retry that keeps hitting
// a Twitch refusal can keep a rate-limit window alive on its own
// hits. A parked listener tries again only when something changes:
// a stop/start (a restart), never the sweep. Normal reconnect
// behavior after a successful subscription is untouched — the park
// applies to subscription-creation and authorization refusals only.

export const KILL_SWITCH_EVENTSUB_URL = "wss://eventsub.wss.twitch.tv/ws";
export const KILL_SWITCH_EVENTSUB_CONNECTION_ID = "kill-switch-eventsub";
export const KILL_SWITCH_LISTEN_CAPABILITY = "chat:listen";

export interface KillSwitchSocketEventLike { data?: unknown; code?: number; reason?: string; }
export interface KillSwitchSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "open" | "message" | "close" | "error", listener: (event: KillSwitchSocketEventLike) => void): void;
}
export type KillSwitchSocketFactory = (url: string) => KillSwitchSocketLike;

export interface KillSwitchChannelTargetV1 { tenantId: string; channelId: string; }

/** The slice of the shared grant authority the listener draws on. The
 * production source is SpmtStreamWeaverTwitchGrantSource; the result
 * is its ready grant for the tenant's broadcaster — the listener's
 * token is that credential, used read-only. */
export interface KillSwitchListenerGrantResultV1 {
  status: string;
  reason?: string;
  accessToken?: string;
  clientId?: string;
  broadcasterId?: string;
}
export interface KillSwitchListenerGrantSourceV1 {
  getGrant(input: { tenantId: string; capability: string }): Promise<KillSwitchListenerGrantResultV1>;
}

export interface KillSwitchEventSubListenerOptions {
  targets: KillSwitchChannelTargetV1[];
  grantSource: KillSwitchListenerGrantSourceV1;
  onMessage: (message: NormalizedChatMessageV1) => void | Promise<void>;
  /** Listener life and subscription outcomes, for the trail. Chat
   * hearing itself is trailed by the runtime's write path. */
  onStatus?: (event: { tenantId: string; channelId?: string; text: string }) => void;
  socketFactory?: KillSwitchSocketFactory;
  fetchImpl?: typeof fetch;
  url?: string;
  reconnectDelayMs?: number;
  now?: () => Date;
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

interface EventSubFrame {
  metadata?: { message_id?: string; message_type?: string; message_timestamp?: string };
  payload?: {
    session?: { id?: string; keepalive_timeout_seconds?: number; reconnect_url?: string };
    subscription?: { type?: string; status?: string };
    event?: Record<string, unknown>;
  };
}

function parseFrame(data: unknown): EventSubFrame | undefined {
  try {
    const parsed = JSON.parse(socketText(data)) as EventSubFrame;
    return parsed && typeof parsed === "object" ? parsed : undefined;
  } catch { return undefined; }
}

/** Map one channel.chat.message notification event into the normalized
 * message shape the trigger evaluator already speaks. The sender is
 * Twitch's own stamp on the event (chatter_user_login / chatter_user_id)
 * — a reader cannot forge another user's, which is the authorization
 * the design relies on. Events for channels outside the written target
 * list produce nothing. */
export function parseKillSwitchEventSubEvent(event: Record<string, unknown>, targetsByChannel: ReadonlyMap<string, string>, occurredAt: string): NormalizedChatMessageV1 | undefined {
  const channelId = cleanChannel(String(event.broadcaster_user_login ?? ""));
  const tenantId = targetsByChannel.get(channelId);
  if (!tenantId) return undefined;
  const username = String(event.chatter_user_login ?? "").trim().toLowerCase();
  if (!username) return undefined;
  const chatterId = String(event.chatter_user_id ?? "");
  const broadcasterId = String(event.broadcaster_user_id ?? "");
  const badges = Array.isArray(event.badges) ? event.badges as Array<{ set_id?: unknown }> : [];
  const badgeSets = new Set(badges.map((badge) => String(badge?.set_id ?? "")));
  const roles: Array<"broadcaster" | "moderator" | "member"> = ["member"];
  if ((broadcasterId && chatterId === broadcasterId) || badgeSets.has("broadcaster")) roles.unshift("broadcaster");
  else if (badgeSets.has("moderator")) roles.unshift("moderator");
  const message = (event.message && typeof event.message === "object" ? event.message : {}) as { text?: unknown };
  return {
    schemaVersion: 1,
    tenantId,
    provider: "twitch",
    connectionId: KILL_SWITCH_EVENTSUB_CONNECTION_ID,
    channelId,
    messageId: String(event.message_id ?? `kill-switch-eventsub-${username}-${occurredAt}`),
    text: String(message.text ?? ""),
    occurredAt,
    actor: {
      providerUserId: chatterId || username,
      username,
      ...(event.chatter_user_name ? { displayName: String(event.chatter_user_name) } : {}),
      isBot: badgeSets.has("bot"),
      roles,
    },
    mentions: [],
  };
}

interface TenantConnection {
  tenantId: string;
  socket: KillSwitchSocketLike | undefined;
  connecting: boolean;
  retryAt: number;
  reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  watchdog: ReturnType<typeof setInterval> | undefined;
  lastMessageAt: number;
  keepaliveMs: number;
  /** Set when Twitch has refused this tenant: the listener is
   * parked and no timer will retry it. Cleared only by stop() —
   * the restart road — never by the reconcile sweep. */
  parkedReason: string | undefined;
}

export class KillSwitchEventSubListener {
  private readonly targetsByTenant = new Map<string, Map<string, string>>();
  private readonly connections = new Map<string, TenantConnection>();
  private readonly socketFactory: KillSwitchSocketFactory;
  private readonly fetchImpl: typeof fetch;
  private readonly url: string;
  private readonly reconnectDelayMs: number;
  private readonly now: () => Date;
  private started = false;

  constructor(private readonly options: KillSwitchEventSubListenerOptions) {
    for (const target of options.targets) {
      const channelId = cleanChannel(target.channelId);
      if (!target.tenantId || !channelId) continue;
      let channels = this.targetsByTenant.get(target.tenantId);
      if (!channels) { channels = new Map(); this.targetsByTenant.set(target.tenantId, channels); }
      channels.set(channelId, target.tenantId);
    }
    this.socketFactory = options.socketFactory ?? defaultSocketFactory;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.url = options.url ?? KILL_SWITCH_EVENTSUB_URL;
    this.reconnectDelayMs = options.reconnectDelayMs ?? 10_000;
    this.now = options.now ?? (() => new Date());
  }

  get targetChannels(): string[] { return [...this.targetsByTenant.values()].flatMap((channels) => [...channels.keys()]); }

  /** Idempotent: the runtime's reconcile cadence may call this on
   * every pass; live connections are left alone and only missing or
   * retry-due tenants are (re)connected. */
  start(): void {
    this.started = true;
    for (const tenantId of this.targetsByTenant.keys()) {
      const connection = this.connection(tenantId);
      if (connection.parkedReason) continue;
      if (connection.socket || connection.connecting) continue;
      if (connection.retryAt > Date.now()) { this.scheduleRetry(connection); continue; }
      void this.connect(connection, this.url);
    }
  }

  stop(): void {
    this.started = false;
    for (const connection of this.connections.values()) {
      if (connection.reconnectTimer) { clearTimeout(connection.reconnectTimer); connection.reconnectTimer = undefined; }
      this.clearWatchdog(connection);
      // A stop/start cycle is the restart road: it is the one thing
      // that lifts a park, because a restart is a state change — a
      // new grant may have landed while the listener was down.
      connection.parkedReason = undefined;
      const socket = connection.socket;
      connection.socket = undefined;
      if (socket) { try { socket.close(1000, "kill-switch listener stop"); } catch { /* already gone */ } }
    }
  }

  private connection(tenantId: string): TenantConnection {
    let connection = this.connections.get(tenantId);
    if (!connection) {
      connection = { tenantId, socket: undefined, connecting: false, retryAt: 0, reconnectTimer: undefined, watchdog: undefined, lastMessageAt: 0, keepaliveMs: 10_000, parkedReason: undefined };
      this.connections.set(tenantId, connection);
    }
    return connection;
  }

  private status(tenantId: string, text: string, channelId?: string): void {
    console.info(`[streamweaver] kill-switch listener: ${text}`);
    try { this.options.onStatus?.({ tenantId, text, ...(channelId ? { channelId } : {}) }); } catch { /* the trail never breaks the listener */ }
  }

  private scheduleRetry(connection: TenantConnection): void {
    if (!this.started || connection.reconnectTimer || connection.parkedReason) return;
    const delay = Math.max(250, connection.retryAt - Date.now());
    connection.reconnectTimer = setTimeout(() => {
      connection.reconnectTimer = undefined;
      if (this.started && !connection.socket && !connection.connecting) void this.connect(connection, this.url);
    }, delay);
    (connection.reconnectTimer as { unref?: () => void }).unref?.();
  }

  private fail(connection: TenantConnection, socket: KillSwitchSocketLike | undefined, delayMs: number): void {
    this.clearWatchdog(connection);
    if (connection.socket === socket) connection.socket = undefined;
    connection.retryAt = Date.now() + delayMs;
    if (socket) { try { socket.close(); } catch { /* already gone */ } }
    this.scheduleRetry(connection);
  }

  /** Park a tenant after a Twitch refusal: record the refusal and
   * its reason on the trail (through the status road), tear the
   * session down, and schedule nothing. The reconcile sweep's
   * start() skips a parked tenant and scheduleRetry refuses one, so
   * no timer ever knocks on Twitch again for this tenant until a
   * stop/start lifts the park. */
  private park(connection: TenantConnection, socket: KillSwitchSocketLike | undefined, reason: string, channelId?: string): void {
    connection.parkedReason = reason;
    this.clearWatchdog(connection);
    if (connection.reconnectTimer) { clearTimeout(connection.reconnectTimer); connection.reconnectTimer = undefined; }
    if (connection.socket === socket) connection.socket = undefined;
    connection.connecting = false;
    this.status(connection.tenantId, reason, channelId);
    if (socket) { try { socket.close(1000, "kill-switch listener parked after a Twitch refusal"); } catch { /* already gone */ } }
  }

  private clearWatchdog(connection: TenantConnection): void {
    if (connection.watchdog) { clearInterval(connection.watchdog); connection.watchdog = undefined; }
  }

  private async connect(connection: TenantConnection, address: string): Promise<void> {
    if (!this.started || connection.socket || connection.connecting || connection.parkedReason) return;
    let parsed: URL;
    try { parsed = new URL(address); } catch { parsed = new URL(this.url); }
    if (parsed.protocol !== "wss:" || parsed.hostname !== "eventsub.wss.twitch.tv") {
      this.status(connection.tenantId, `refused a reconnect address that is not Twitch EventSub (${address})`);
      connection.retryAt = Date.now() + this.reconnectDelayMs;
      this.scheduleRetry(connection);
      return;
    }
    let socket: KillSwitchSocketLike;
    try { socket = this.socketFactory(address); }
    catch (error) {
      this.status(connection.tenantId, `could not open its EventSub connection; retrying: ${error instanceof Error ? error.message : "unknown error"}`);
      connection.retryAt = Date.now() + this.reconnectDelayMs;
      this.scheduleRetry(connection);
      return;
    }
    connection.connecting = true;
    connection.socket = socket;
    connection.lastMessageAt = Date.now();
    socket.addEventListener("message", (event) => { void this.onFrame(connection, socket, event.data); });
    socket.addEventListener("error", () => { /* the close that follows drives the reconnect */ });
    socket.addEventListener("close", () => {
      if (!this.started) return;
      if (connection.socket === socket) {
        this.clearWatchdog(connection);
        connection.socket = undefined;
        connection.retryAt = Date.now() + this.reconnectDelayMs;
        this.status(connection.tenantId, "EventSub connection dropped; reconnecting");
        this.scheduleRetry(connection);
      }
    });
  }

  private async onFrame(connection: TenantConnection, socket: KillSwitchSocketLike, data: unknown): Promise<void> {
    if (connection.socket !== socket) return;
    connection.lastMessageAt = Date.now();
    const frame = parseFrame(data);
    if (!frame) return;
    const type = frame.metadata?.message_type ?? "";
    try {
      if (type === "session_welcome") {
        connection.connecting = false;
        const session = frame.payload?.session;
        if (!session?.id) throw new Error("EventSub welcome frame carried no session id");
        connection.keepaliveMs = Math.max(10, Number(session.keepalive_timeout_seconds) || 10) * 1000;
        this.armWatchdog(connection, socket);
        await this.subscribe(connection, socket, String(session.id));
      } else if (type === "session_keepalive") {
        // Liveness only; the watchdog above measures it.
      } else if (type === "session_reconnect") {
        const next = frame.payload?.session?.reconnect_url;
        if (typeof next !== "string" || !next) throw new Error("EventSub reconnect frame carried no address");
        this.status(connection.tenantId, "Twitch asked for a reconnect; moving to the new EventSub session");
        connection.socket = undefined;
        this.clearWatchdog(connection);
        try { socket.close(); } catch { /* moving anyway */ }
        await this.connect(connection, next);
      } else if (type === "revocation") {
        const revoked = frame.payload?.subscription?.type ?? "a subscription";
        const revokedStatus = frame.payload?.subscription?.status ?? "";
        if (revokedStatus === "authorization_revoked" || revokedStatus === "user_removed" || revokedStatus === "moderator_removed") {
          // Twitch took the authorization itself away. Re-subscribing
          // would knock on the same refusal on the reconnect cadence
          // — park instead (MT's rate-limit catch, 2026-12-29).
          this.park(connection, socket, `Twitch revoked ${revoked} (${revokedStatus}) — parked: no timer retry after a Twitch refusal; the listener tries again only on a restart or a new grant`);
        } else {
          this.status(connection.tenantId, `Twitch revoked ${revoked}; reconnecting to re-subscribe`);
          this.fail(connection, socket, this.reconnectDelayMs);
        }
      } else if (type === "notification") {
        if (frame.payload?.subscription?.type !== "channel.chat.message") return;
        const event = frame.payload?.event;
        if (!event) return;
        const channels = this.targetsByTenant.get(connection.tenantId);
        if (!channels) return;
        const message = parseKillSwitchEventSubEvent(event, channels, frame.metadata?.message_timestamp ?? this.now().toISOString());
        if (message) await this.options.onMessage(message);
      }
    } catch (error) {
      console.warn("[streamweaver] kill-switch listener dropped a frame it could not use:", error instanceof Error ? error.message : "unknown error");
      if (type === "session_welcome") this.fail(connection, socket, this.reconnectDelayMs);
    }
  }

  private armWatchdog(connection: TenantConnection, socket: KillSwitchSocketLike): void {
    this.clearWatchdog(connection);
    connection.watchdog = setInterval(() => {
      if (connection.socket !== socket) { this.clearWatchdog(connection); return; }
      if (Date.now() - connection.lastMessageAt > connection.keepaliveMs + 10_000) {
        this.status(connection.tenantId, "EventSub keepalive went silent; reconnecting");
        this.fail(connection, socket, 1_000);
      }
    }, 5_000);
    (connection.watchdog as { unref?: () => void }).unref?.();
  }

  /** On the welcome frame: draw the tenant's read grant and create one
   * channel.chat.message subscription per written target channel. The
   * subscription's user is the grant's own broadcaster — Twitch's rule
   * for this subscription type is that the token's user must be a
   * moderator in the channel, and the broadcaster always qualifies in
   * their own. A grant that is not ready is a LOCAL denial — it never
   * reached Twitch — and keeps the reconnect cadence. A refusal FROM
   * Twitch (a subscription-create error, or an authorization refusal
   * on the user lookup that precedes it) parks the tenant instead:
   * the refusal is trailed with Twitch's own words and no timer
   * retries it (MT's rate-limit catch, 2026-12-29). */
  private async subscribe(connection: TenantConnection, socket: KillSwitchSocketLike, sessionId: string): Promise<void> {
    const channels = this.targetsByTenant.get(connection.tenantId);
    if (!channels) return;
    const grant = await this.options.grantSource.getGrant({ tenantId: connection.tenantId, capability: KILL_SWITCH_LISTEN_CAPABILITY });
    if (grant.status !== "ready" || !grant.accessToken || !grant.clientId || !grant.broadcasterId) {
      this.status(connection.tenantId, `cannot listen yet: ${grant.reason ?? "the tenant's Twitch grant is not ready"} — retrying on the reconnect cadence`);
      this.fail(connection, socket, Math.max(this.reconnectDelayMs, 30_000));
      return;
    }
    const headers = { authorization: `Bearer ${grant.accessToken}`, "client-id": grant.clientId, "content-type": "application/json" };
    for (const channelId of channels.keys()) {
      if (connection.socket !== socket) return;
      const resolved = await this.resolveUserId(headers, channelId);
      if (resolved.refusedStatus) {
        this.park(connection, socket, `Twitch refused authorization (${resolved.refusedStatus}) while resolving #${channelId} for the chat subscription — parked: no timer retry after a Twitch refusal; the listener tries again only on a restart or a new grant`, channelId);
        return;
      }
      if (!resolved.id) {
        this.status(connection.tenantId, `could not resolve the Twitch user for #${channelId}; subscription skipped this session`, channelId);
        continue;
      }
      const broadcasterId = resolved.id;
      const response = await this.fetchImpl("https://api.twitch.tv/helix/eventsub/subscriptions", {
        method: "POST",
        headers,
        body: JSON.stringify({
          type: "channel.chat.message",
          version: "1",
          condition: { broadcaster_user_id: broadcasterId, user_id: grant.broadcasterId },
          transport: { method: "websocket", session_id: sessionId },
        }),
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
      });
      if (response.ok || response.status === 409) {
        this.status(connection.tenantId, `listening on #${channelId} (EventSub, signed in, receive-only)`, channelId);
      } else {
        const words = await response.text().catch(() => "");
        this.park(connection, socket, `Twitch refused the chat subscription for #${channelId} (${response.status})${words ? `: ${words.slice(0, 300)}` : ""} — the token's user must be a moderator in that channel — parked: no timer retry after a Twitch refusal; the listener tries again only on a restart or a new grant`, channelId);
        return;
      }
    }
  }

  private async resolveUserId(headers: Record<string, string>, login: string): Promise<{ id?: string; refusedStatus?: number }> {
    const response = await this.fetchImpl(`https://api.twitch.tv/helix/users?login=${encodeURIComponent(login)}`, { headers, redirect: "error", signal: AbortSignal.timeout(15_000) });
    if (!response.ok) return response.status === 401 || response.status === 403 ? { refusedStatus: response.status } : {};
    const body = await response.json().catch(() => undefined) as { data?: Array<{ id?: unknown }> } | undefined;
    const id = body?.data?.[0]?.id;
    return typeof id === "string" && id ? { id } : {};
  }
}
