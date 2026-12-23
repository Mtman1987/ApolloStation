import { DatabaseSync } from "node:sqlite";
import type { NormalizedChatDeliveryV1, NormalizedChatMessageV1, OutboundChatMessageV1 } from "@spmt/contracts";

// Bot Relay Telegram, wired per MT's 2026-12-22 decisions:
// - Senders are owner/streamer scoped only: a bot owner addressing their own
//   bot, or the broadcaster (streamer) in their own stream calling any bot.
//   Viewers and moderators cannot originate relays.
// - No DM-first requirement: first contact delivers straight into the
//   recipient's own home stream/channel, by the recipient's own bot. A relay
//   never posts in a third party's stream; if the recipient has not been seen
//   in their home recently, the sender is told so instead of the message
//   landing somewhere stale.
// - Links are stripped (no allowlist exists yet), mass mentions neutralized,
//   delivered text is inert, rate limits and recipient off/block apply.

export const STREAMWEAVER_RELAY_REPLY_TTL_MS = 10 * 60 * 1_000;
export const STREAMWEAVER_RELAY_PRESENCE_FRESH_MS = 10 * 60 * 1_000;
export const STREAMWEAVER_RELAY_MAX_CHARS = 450;

export interface StreamWeaverRelayRequestV1 {
  target: string;
  message: string;
  explicit: boolean;
}

export interface StreamWeaverRelayEgressV1 {
  send(message: OutboundChatMessageV1): Promise<{ providerMessageId: string }>;
}

export interface StreamWeaverRelayIdentityV1 {
  tenantId: string;
  provider: NormalizedChatMessageV1["provider"];
  connectionId: string;
  channelId: string;
  providerUserId: string;
  canonicalUserId?: string;
  username: string;
  displayName?: string;
  isBot: boolean;
  lastSeenAt: string;
}

/** Persona/tenant directory supplied by provider-runtime. Structural on
 * purpose so this module does not import persona-settings. */
export interface StreamWeaverRelayPersonaV1 {
  ownerCanonicalUserId: string;
  displayName: string;
  aliases: string[];
  botAccountNames?: string[];
  homeChannelIds: string[];
}

export interface StreamWeaverRelayHomeConnectionV1 {
  provider: NormalizedChatMessageV1["provider"];
  connectionId: string;
  channelId: string;
}

export interface StreamWeaverRelayDirectoryV1 {
  get(tenantId: string): StreamWeaverRelayPersonaV1 | undefined;
  listTenantIds(): string[];
  homeConnections(tenantId: string): StreamWeaverRelayHomeConnectionV1[];
}

interface RelayEndpointV1 {
  tenantId: string;
  provider: NormalizedChatMessageV1["provider"];
  connectionId: string;
  channelId: string;
  providerUserId: string;
  canonicalUserId?: string;
  username: string;
  displayName: string;
}

interface RelayThreadV1 {
  schemaVersion: 1;
  threadId: string;
  origin: RelayEndpointV1;
  recipient: RelayEndpointV1;
  turns: Array<{ from: string; text: string; at: string }>;
  createdAt: string;
  expiresAt: string;
  deliveryMessageId?: string;
}

/** Explicit triggers only. Bare "tell X ..." in normal chat never relays;
 * the sender must address a bot ("Athena, ask Scarlett to ask ...",
 * "Athena tell fatkid ...") or use !relay. */
export function detectBotRelayRequest(text: string): StreamWeaverRelayRequestV1 | undefined {
  const value = text.trim();
  if (!value || value.length > 8_000) return undefined;
  const patterns: Array<{ pattern: RegExp; explicit: boolean }> = [
    { pattern: /^!relay\s+@?([a-z0-9][a-z0-9_.-]{0,63})\s*[:,]?\s+([\s\S]+)$/i, explicit: true },
    { pattern: /^(?:hey\s+)?([a-z0-9_.-]{1,32})[,:]?\s+ask\s+@?([a-z0-9][a-z0-9_.-]{0,63})\s+to\s+ask\s+(?:them\s+|him\s+|her\s+)?([\s\S]+)$/i, explicit: false },
    { pattern: /^ask\s+@?([a-z0-9][a-z0-9_.-]{0,63})\s+to\s+ask\s+(?:them\s+|him\s+|her\s+)?([\s\S]+)$/i, explicit: false },
    { pattern: /^(?:hey\s+)?([a-z0-9_.-]{1,32})[,:]?\s+(?:send|pass|relay)(?:\s+(?:a\s+)?message)?\s+to\s+@?([a-z0-9][a-z0-9_.-]{0,63})\s*(?:[:,]\s*|\s+)([\s\S]+)$/i, explicit: false },
    { pattern: /^(?:hey\s+)?([a-z0-9_.-]{1,32})[,:]?\s+(?:tell|ask|message|notify)\s+@?([a-z0-9][a-z0-9_.-]{0,63})\s*(?:[:,]\s*|\s+)([\s\S]+)$/i, explicit: false },
  ];
  for (const { pattern, explicit } of patterns) {
    const match = pattern.exec(value);
    if (!match) continue;
    const addressed = match.length > 3 ? normalizeHandle(match[1] ?? "") : "";
    if (addressed && new Set(["i", "you", "we", "he", "she", "they", "it", "me", "us", "him", "her", "them"]).has(addressed)) continue;
    const target = normalizeHandle(match[match.length - 2] ?? "");
    const message = (match[match.length - 1] ?? "").trim();
    if (!target || isRelayStopWord(target) || !message) return undefined;
    return { target, message, explicit };
  }
  return undefined;
}

export function extractRelayQuotedSegments(text: string): string[] {
  return [...text.matchAll(/"[^"\r\n]*"|'[^'\r\n]*'|“[^”\r\n]*”|‘[^’\r\n]*’/g)].map((match) => match[0]);
}

export function preserveRelayQuotedSegments(source: string, candidate: string): string {
  const quoted = extractRelayQuotedSegments(source);
  if (!quoted.length) return candidate;
  const candidateQuoted = extractRelayQuotedSegments(candidate);
  return quoted.every((value, index) => candidateQuoted[index] === value) ? candidate : source;
}

/** Links stripped until a recipient allowlist exists; mass mentions and
 * leading command markers neutralized so delivered text stays inert. */
export function sanitizeRelayText(text: string): string {
  let out = text
    .replace(/https?:\/\/\S+/gi, "[link removed]")
    .replace(/@(everyone|here)\b/gi, "@\u200b$1")
    .replace(/\s+/g, " ")
    .trim();
  if (out.startsWith("!")) out = "\u200b" + out;
  return out.slice(0, STREAMWEAVER_RELAY_MAX_CHARS);
}

export function extractRelayReplyCommand(text: string): { kind: "reply"; message: string } | { kind: "close" } | undefined {
  const value = text.trim();
  if (/^!relay\s+close[.!]?$/i.test(value) || /^no[.!]?$/i.test(value)) return { kind: "close" };
  const bang = /^!reply\s+([\s\S]+)$/i.exec(value);
  if (bang) return { kind: "reply", message: bang[1]!.trim() };
  const match = /^(?:reply|yes)\b[\s,:-]*(.*)$/is.exec(value);
  if (!match) return undefined;
  const message = match[1]?.trim() ?? "";
  return message ? { kind: "reply", message } : undefined;
}

export function extractRelayControlCommand(text: string): { kind: "off" } | { kind: "on" } | { kind: "block"; target: string } | { kind: "unblock"; target: string } | undefined {
  const value = text.trim();
  if (/^!relay\s+off[.!]?$/i.test(value)) return { kind: "off" };
  if (/^!relay\s+on[.!]?$/i.test(value)) return { kind: "on" };
  const match = /^!relay\s+(block|unblock)\s+@?([a-z0-9][a-z0-9_.-]{0,63})[.!]?$/i.exec(value);
  if (match) return { kind: match[1]!.toLowerCase() as "block" | "unblock", target: normalizeHandle(match[2]!) };
  return undefined;
}

export function buildRelayReplyInstructions(expiresAt: string): string {
  return `Reply within 10 minutes with \u201c!reply <message>\u201d. Send \u201c!relay close\u201d to close. Expires ${expiresAt}.`;
}

export class SqliteStreamWeaverBotRelayStore {
  private readonly db: DatabaseSync;
  constructor(path: string, private readonly now: () => string = () => new Date().toISOString()) {
    if (!path) throw new Error("StreamWeaver relay database path is required");
    this.db = new DatabaseSync(path, { timeout: 5_000 });
    this.db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS streamweaver_relay_identities(
        tenant_id TEXT NOT NULL, provider TEXT NOT NULL, provider_user_id TEXT NOT NULL,
        username_key TEXT NOT NULL, canonical_user_id TEXT, last_seen_at TEXT NOT NULL, body TEXT NOT NULL,
        PRIMARY KEY(tenant_id,provider,provider_user_id)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS streamweaver_relay_identity_name ON streamweaver_relay_identities(username_key,last_seen_at);
      CREATE TABLE IF NOT EXISTS streamweaver_botshare(
        tenant_id TEXT PRIMARY KEY, enabled INTEGER NOT NULL CHECK(enabled IN (0,1)), updated_at TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS streamweaver_relay_threads(
        thread_id TEXT PRIMARY KEY, recipient_key TEXT NOT NULL, expires_at TEXT NOT NULL, body TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS streamweaver_relay_thread_recipient ON streamweaver_relay_threads(recipient_key,expires_at);
      CREATE TABLE IF NOT EXISTS streamweaver_relay_policy(
        recipient_key TEXT PRIMARY KEY, relay_off INTEGER NOT NULL DEFAULT 0, blocked TEXT NOT NULL DEFAULT '[]', updated_at TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS streamweaver_relay_history(
        sender_key TEXT NOT NULL, recipient_key TEXT NOT NULL, at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS streamweaver_relay_history_at ON streamweaver_relay_history(at);
    `);
  }

  close(): void { this.db.close(); }

  observe(message: NormalizedChatMessageV1): StreamWeaverRelayIdentityV1 {
    const identity: StreamWeaverRelayIdentityV1 = {
      tenantId: message.tenantId, provider: message.provider, connectionId: message.connectionId,
      channelId: message.channelId, providerUserId: message.actor.providerUserId,
      ...(message.actor.canonicalUserId ? { canonicalUserId: message.actor.canonicalUserId } : {}),
      username: message.actor.username,
      ...(message.actor.displayName ? { displayName: message.actor.displayName } : {}),
      isBot: message.actor.isBot, lastSeenAt: timestamp(message.occurredAt, "occurredAt"),
    };
    this.db.prepare("INSERT INTO streamweaver_relay_identities(tenant_id,provider,provider_user_id,username_key,canonical_user_id,last_seen_at,body) VALUES(?,?,?,?,?,?,?) ON CONFLICT(tenant_id,provider,provider_user_id) DO UPDATE SET username_key=excluded.username_key,canonical_user_id=excluded.canonical_user_id,last_seen_at=excluded.last_seen_at,body=excluded.body")
      .run(identity.tenantId, identity.provider, identity.providerUserId, normalizeHandle(identity.username), identity.canonicalUserId ?? null, identity.lastSeenAt, JSON.stringify(identity));
    return identity;
  }

  setBotShare(tenantId: string, enabled: boolean, at = this.now()): void {
    this.db.prepare("INSERT INTO streamweaver_botshare(tenant_id,enabled,updated_at) VALUES(?,?,?) ON CONFLICT(tenant_id) DO UPDATE SET enabled=excluded.enabled,updated_at=excluded.updated_at")
      .run(id(tenantId, "tenantId"), enabled ? 1 : 0, timestamp(at, "updatedAt"));
  }

  botShareEnabled(tenantId: string): boolean {
    const row = this.db.prepare("SELECT enabled FROM streamweaver_botshare WHERE tenant_id=?").get(id(tenantId, "tenantId")) as { enabled?: number | bigint } | undefined;
    return Number(row?.enabled ?? 0) === 1;
  }

  canAutonomousRelay(sourceTenantId: string, targetTenantId: string): boolean {
    return this.botShareEnabled(sourceTenantId) && this.botShareEnabled(targetTenantId);
  }

  knownTenantIds(): string[] {
    const rows = this.db.prepare("SELECT DISTINCT tenant_id FROM streamweaver_relay_identities").all() as Array<{ tenant_id: string }>;
    return rows.map((row) => row.tenant_id);
  }

  identitiesByUsername(handle: string): StreamWeaverRelayIdentityV1[] {
    const rows = this.db.prepare("SELECT body FROM streamweaver_relay_identities WHERE username_key=? ORDER BY last_seen_at DESC LIMIT 10")
      .all(normalizeHandle(handle)) as Array<{ body: string }>;
    return rows.map((row) => JSON.parse(row.body) as StreamWeaverRelayIdentityV1);
  }

  identitiesByCanonical(canonicalUserId: string): StreamWeaverRelayIdentityV1[] {
    const rows = this.db.prepare("SELECT body FROM streamweaver_relay_identities WHERE canonical_user_id=? ORDER BY last_seen_at DESC LIMIT 10")
      .all(canonicalUserId) as Array<{ body: string }>;
    return rows.map((row) => JSON.parse(row.body) as StreamWeaverRelayIdentityV1);
  }

  resolveTarget(handle: string, source: NormalizedChatMessageV1): StreamWeaverRelayIdentityV1 | undefined {
    const key = normalizeHandle(handle);
    const rows = this.db.prepare("SELECT body FROM streamweaver_relay_identities WHERE username_key=? ORDER BY CASE WHEN tenant_id=? THEN 0 ELSE 1 END,last_seen_at DESC LIMIT 3")
      .all(key, source.tenantId) as Array<{ body: string }>;
    const identities = rows.map((row) => JSON.parse(row.body) as StreamWeaverRelayIdentityV1)
      .filter((identity) => !(identity.provider === source.provider && identity.providerUserId === source.actor.providerUserId));
    if (!identities.length) {
      const mention = source.mentions.find((item) => normalizeHandle(item.username) === key || normalizeHandle(item.token) === key);
      if (!mention) return undefined;
      return {
        tenantId: source.tenantId, provider: source.provider, connectionId: source.connectionId,
        channelId: source.channelId, providerUserId: mention.providerUserId,
        ...(mention.canonicalUserId ? { canonicalUserId: mention.canonicalUserId } : {}),
        username: mention.username, isBot: false, lastSeenAt: source.occurredAt,
      };
    }
    const distinct = new Set(identities.map((item) => item.canonicalUserId ?? `${item.provider}:${item.providerUserId}`));
    if (distinct.size > 1 && identities[0]?.tenantId !== source.tenantId) return undefined;
    return identities[0];
  }

  relayPolicy(recipientKey: string): { relayOff: boolean; blocked: string[] } {
    const row = this.db.prepare("SELECT relay_off,blocked FROM streamweaver_relay_policy WHERE recipient_key=?").get(recipientKey) as { relay_off?: number | bigint; blocked?: string } | undefined;
    let blocked: string[] = [];
    try { const parsed = JSON.parse(row?.blocked ?? "[]"); if (Array.isArray(parsed)) blocked = parsed.filter((item) => typeof item === "string"); } catch { blocked = []; }
    return { relayOff: Number(row?.relay_off ?? 0) === 1, blocked };
  }

  setRelayOff(recipientKey: string, off: boolean, at = this.now()): void {
    const policy = this.relayPolicy(recipientKey);
    this.putPolicy(recipientKey, off, policy.blocked, at);
  }

  setRelayBlocked(recipientKey: string, senderKey: string, blocked: boolean, at = this.now()): void {
    const policy = this.relayPolicy(recipientKey);
    const next = blocked ? [...new Set([...policy.blocked, senderKey])] : policy.blocked.filter((item) => item !== senderKey);
    this.putPolicy(recipientKey, policy.relayOff, next, at);
  }

  private putPolicy(recipientKey: string, relayOff: boolean, blocked: string[], at: string): void {
    this.db.prepare("INSERT INTO streamweaver_relay_policy(recipient_key,relay_off,blocked,updated_at) VALUES(?,?,?,?) ON CONFLICT(recipient_key) DO UPDATE SET relay_off=excluded.relay_off,blocked=excluded.blocked,updated_at=excluded.updated_at")
      .run(recipientKey, relayOff ? 1 : 0, JSON.stringify(blocked), timestamp(at, "updatedAt"));
  }

  recordRelayHistory(senderKey: string, recipientKey: string, at: string): void {
    this.db.prepare("INSERT INTO streamweaver_relay_history(sender_key,recipient_key,at) VALUES(?,?,?)").run(senderKey, recipientKey, timestamp(at, "occurredAt"));
    this.db.prepare("DELETE FROM streamweaver_relay_history WHERE at<?").run(new Date(Date.parse(at) - 24 * 60 * 60 * 1_000).toISOString());
  }

  relayHistoryCounts(senderKey: string, recipientKey: string, at: string): { sentLastHour: number; receivedLastHour: number } {
    const since = new Date(Date.parse(at) - 60 * 60 * 1_000).toISOString();
    const sent = this.db.prepare("SELECT COUNT(*) AS n FROM streamweaver_relay_history WHERE sender_key=? AND at>?").get(senderKey, since) as { n?: number | bigint };
    const received = this.db.prepare("SELECT COUNT(*) AS n FROM streamweaver_relay_history WHERE recipient_key=? AND at>?").get(recipientKey, since) as { n?: number | bigint };
    return { sentLastHour: Number(sent.n ?? 0), receivedLastHour: Number(received.n ?? 0) };
  }

  openThread(source: NormalizedChatMessageV1, recipient: RelayEndpointV1, text: string, deliveryMessageId?: string): RelayThreadV1 {
    const createdAt = timestamp(source.occurredAt, "occurredAt");
    const origin = endpoint(source);
    // One open thread per pair: a second relay while one is open continues the
    // same thread instead of creating an ambiguous parallel one.
    const pair = [endpointKey(origin), endpointKey(recipient)].sort().join("|");
    const existing = this.getThread(`relay:pair:${pair}`);
    const thread: RelayThreadV1 = {
      schemaVersion: 1,
      threadId: `relay:pair:${pair}`,
      origin, recipient,
      turns: [...(existing && Date.parse(existing.expiresAt) > Date.parse(createdAt) ? existing.turns : []), { from: endpointKey(origin), text, at: createdAt }].slice(-20),
      createdAt: existing?.createdAt ?? createdAt,
      expiresAt: new Date(Date.parse(createdAt) + STREAMWEAVER_RELAY_REPLY_TTL_MS).toISOString(),
      ...(deliveryMessageId ? { deliveryMessageId } : {}),
    };
    this.putThread(thread);
    return thread;
  }

  updateDelivery(threadId: string, providerMessageId: string): void {
    const thread = this.getThread(threadId);
    if (thread) this.putThread({ ...thread, deliveryMessageId: id(providerMessageId, "providerMessageId") });
  }

  pendingReply(message: NormalizedChatMessageV1): RelayThreadV1 | undefined {
    const keys = messageIdentityKeys(message);
    const at = timestamp(message.occurredAt, "occurredAt");
    let best: RelayThreadV1 | undefined;
    for (const key of keys) {
      const rows = this.db.prepare("SELECT body FROM streamweaver_relay_threads WHERE recipient_key=? AND expires_at>? ORDER BY expires_at DESC LIMIT 1").all(key, at) as Array<{ body: string }>;
      if (rows.length === 1) {
        const thread = JSON.parse(rows[0]!.body) as RelayThreadV1;
        if (!best || Date.parse(thread.expiresAt) > Date.parse(best.expiresAt)) best = thread;
      }
    }
    return best;
  }

  closeThread(threadId: string): void { this.db.prepare("DELETE FROM streamweaver_relay_threads WHERE thread_id=?").run(threadId); }

  continueThread(thread: RelayThreadV1, text: string, at: string): RelayThreadV1 {
    const next: RelayThreadV1 = {
      ...thread,
      origin: thread.recipient,
      recipient: thread.origin,
      turns: [...thread.turns, { from: endpointKey(thread.recipient), text, at: timestamp(at, "occurredAt") }].slice(-20),
      expiresAt: new Date(Date.parse(at) + STREAMWEAVER_RELAY_REPLY_TTL_MS).toISOString(),
    };
    this.putThread(next);
    return next;
  }

  private getThread(threadId: string): RelayThreadV1 | undefined {
    const row = this.db.prepare("SELECT body FROM streamweaver_relay_threads WHERE thread_id=?").get(threadId) as { body?: string } | undefined;
    return row?.body ? JSON.parse(row.body) as RelayThreadV1 : undefined;
  }

  private putThread(thread: RelayThreadV1): void {
    this.db.prepare("INSERT INTO streamweaver_relay_threads(thread_id,recipient_key,expires_at,body) VALUES(?,?,?,?) ON CONFLICT(thread_id) DO UPDATE SET recipient_key=excluded.recipient_key,expires_at=excluded.expires_at,body=excluded.body")
      .run(thread.threadId, endpointKey(thread.recipient), thread.expiresAt, JSON.stringify(thread));
  }
}

export class StreamWeaverBotRelayConsumer {
  readonly id = "streamweaver.bot-relay" as const;
  constructor(
    private readonly store: SqliteStreamWeaverBotRelayStore,
    private readonly egress: StreamWeaverRelayEgressV1,
    private readonly directory?: StreamWeaverRelayDirectoryV1,
  ) {}

  /** Owner/streamer scope: the broadcaster in their own stream, or the bot
   * owner (canonical match against this tenant's persona) addressing their
   * own bot. Nobody else originates a relay. */
  senderAuthorized(message: NormalizedChatMessageV1): boolean {
    if (message.actor.isBot) return false;
    if (message.actor.roles.includes("broadcaster")) return true;
    const owner = this.directory?.get(message.tenantId)?.ownerCanonicalUserId;
    return Boolean(owner && message.actor.canonicalUserId && message.actor.canonicalUserId === owner);
  }

  accepts(message: NormalizedChatMessageV1): boolean { return this.willHandle(message); }
  willHandle(message: NormalizedChatMessageV1): boolean {
    if (extractRelayControlCommand(message.text)) return this.senderAuthorized(message);
    const request = detectBotRelayRequest(message.text);
    if (request) return request.explicit || this.senderAuthorized(message) || message.actor.isBot;
    return Boolean(this.store.pendingReply(message) && extractRelayReplyCommand(message.text));
  }

  async deliver(delivery: NormalizedChatDeliveryV1): Promise<void> {
    const source = delivery.message;
    this.store.observe(source);

    const control = extractRelayControlCommand(source.text);
    if (control && this.senderAuthorized(source)) {
      const recipientKey = messageIdentityKeys(source)[0]!;
      if (control.kind === "off" || control.kind === "on") {
        this.store.setRelayOff(recipientKey, control.kind === "off", source.occurredAt);
        await this.egress.send(outboundToMessage(source, source, control.kind === "off" ? "Relay inbox off. Owners and streamers can no longer relay to you." : "Relay inbox on.", `streamweaver-relay-control:${delivery.deliveryId}`));
      } else {
        const target = this.store.resolveTarget(control.target, source);
        if (!target) {
          await this.egress.send(outboundToMessage(source, source, `I could not resolve @${control.target} to one known chat identity.`, `streamweaver-relay-control-missing:${delivery.deliveryId}`));
          return;
        }
        this.store.setRelayBlocked(recipientKey, identityKey(target), control.kind === "block", source.occurredAt);
        await this.egress.send(outboundToMessage(source, source, control.kind === "block" ? `Blocked @${target.username} from relaying to you.` : `Unblocked @${target.username}.`, `streamweaver-relay-control:${delivery.deliveryId}`));
      }
      return;
    }

    const pending = this.store.pendingReply(source);
    const reply = pending ? extractRelayReplyCommand(source.text) : undefined;
    if (pending && reply) {
      if (reply.kind === "close") {
        this.store.closeThread(pending.threadId);
        await this.egress.send(outboundToMessage(source, source, "Relay conversation closed.", `streamweaver-relay-close:${delivery.deliveryId}`));
        return;
      }
      const text = sanitizeRelayText(preserveRelayQuotedSegments(source.text, reply.message));
      const next = this.store.continueThread(pending, text, source.occurredAt);
      const sent = await this.egress.send(outboundToEndpoint(source, next.recipient, compactRelayCard(source, text, next.expiresAt), `streamweaver-relay-reply:${delivery.deliveryId}`));
      this.store.updateDelivery(next.threadId, sent.providerMessageId);
      return;
    }

    const request = detectBotRelayRequest(source.text);
    if (!request) return;

    if (!source.actor.isBot && !this.senderAuthorized(source)) {
      if (request.explicit) {
        await this.egress.send(outboundToMessage(source, source, "Only a bot owner or the streamer in their own stream can start a relay.", `streamweaver-relay-denied:${delivery.deliveryId}`));
      }
      return;
    }

    const resolved = this.resolveRecipient(request.target, source);
    if (!resolved) {
      await this.egress.send(outboundToMessage(source, source, `I could not resolve @${request.target} to one known streamer or bot.`, `streamweaver-relay-missing:${delivery.deliveryId}`));
      return;
    }
    const { recipient, home } = resolved;

    if (source.actor.isBot && !this.store.canAutonomousRelay(source.tenantId, recipient.tenantId)) {
      await this.egress.send(outboundToMessage(source, source, "Autonomous bot relay requires BotShare to be enabled by both communities.", `streamweaver-relay-denied:${delivery.deliveryId}`));
      return;
    }

    const senderKey = messageIdentityKeys(source)[0]!;
    const recipientKey = endpointKey(recipient);
    const policy = this.store.relayPolicy(recipientKey);
    if (policy.relayOff || policy.blocked.includes(senderKey)) {
      await this.egress.send(outboundToMessage(source, source, `@${recipient.username} is not accepting relays right now.`, `streamweaver-relay-policy:${delivery.deliveryId}`));
      return;
    }
    const counts = this.store.relayHistoryCounts(senderKey, recipientKey, source.occurredAt);
    if (counts.sentLastHour >= 3 || counts.receivedLastHour >= 10) {
      await this.egress.send(outboundToMessage(source, source, "Relay rate limit reached for this hour.", `streamweaver-relay-rate:${delivery.deliveryId}`));
      return;
    }

    if (!home) {
      // No fresh home presence: never post in a third party's stream or a
      // stale channel. First contact is not DM-gated, but it still only
      // lands in the recipient's own home.
      await this.egress.send(outboundToMessage(source, source, `@${recipient.username} has not been seen in their own stream or home channel recently, so the relay was not sent.`, `streamweaver-relay-away:${delivery.deliveryId}`));
      return;
    }

    const text = sanitizeRelayText(request.message);
    const endpoint: RelayEndpointV1 = { ...recipient, provider: home.provider, connectionId: home.connectionId, channelId: home.channelId };
    const thread = this.store.openThread(source, endpoint, text);
    const sent = await this.egress.send(outboundToEndpoint(source, endpoint, compactRelayCard(source, text, thread.expiresAt), `streamweaver-relay:${delivery.deliveryId}`));
    this.store.updateDelivery(thread.threadId, sent.providerMessageId);
    this.store.recordRelayHistory(senderKey, recipientKey, source.occurredAt);
    if (!source.actor.isBot) await this.egress.send(outboundToMessage(source, source, `Relayed to @${recipient.username} in their own home channel.`, `streamweaver-relay-ack:${delivery.deliveryId}`));
  }

  /** Resolve a bot name/alias or streamer handle to the recipient streamer
   * and, when they have fresh home presence, the home endpoint their own
   * bot delivers into. Ambiguous handles refuse rather than guess. */
  private resolveRecipient(target: string, source: NormalizedChatMessageV1): { recipient: RelayEndpointV1; home?: StreamWeaverRelayHomeConnectionV1 } | undefined {
    const now = Date.parse(source.occurredAt);
    const fresh = (identity: StreamWeaverRelayIdentityV1) => now - Date.parse(identity.lastSeenAt) <= STREAMWEAVER_RELAY_PRESENCE_FRESH_MS;

    // Bot name / alias / bot account -> tenant -> owner streamer.
    if (this.directory) {
      const tenantIds = [...new Set([source.tenantId, ...this.directory.listTenantIds(), ...this.store.knownTenantIds()])];
      const matches = tenantIds.filter((tenantId) => {
        const persona = this.directory!.get(tenantId);
        if (!persona) return false;
        const names = [persona.displayName, ...persona.aliases, ...(persona.botAccountNames ?? [])].map(normalizeHandle);
        return names.includes(target);
      });
      if (matches.length > 1 && !matches.includes(source.tenantId)) return undefined;
      const tenantId = matches.includes(source.tenantId) && matches.length > 1 ? source.tenantId : matches[0];
      if (tenantId) {
        const persona = this.directory.get(tenantId)!;
        const ownerIdentities = this.store.identitiesByCanonical(persona.ownerCanonicalUserId)
          .filter((identity) => !(identity.provider === source.provider && identity.providerUserId === source.actor.providerUserId));
        const homeConnections = this.directory.homeConnections(tenantId);
        const homeChannelIds = new Set([...persona.homeChannelIds, ...homeConnections.map((connection) => connection.channelId)]);
        const owner = ownerIdentities.find((identity) => identity.tenantId === tenantId) ?? ownerIdentities[0];
        if (!owner) return undefined;
        const recipient = identityEndpoint(owner);
        recipient.tenantId = tenantId;
        // Fresh in their own home, or fresh anywhere while a home stream
        // connection exists (they are awake; delivery stays home).
        const homeIdentity = ownerIdentities.find((identity) => identity.tenantId === tenantId && homeChannelIds.has(identity.channelId) && fresh(identity));
        if (homeIdentity) return { recipient, home: { provider: homeIdentity.provider, connectionId: homeIdentity.connectionId, channelId: homeIdentity.channelId } };
        const awake = ownerIdentities.some((identity) => fresh(identity));
        const stream = homeConnections.find((connection) => connection.provider === "twitch") ?? homeConnections[0];
        if (awake && stream) return { recipient, home: stream };
        return { recipient };
      }
    }

    // Direct streamer handle: only deliver where they were just seen in the
    // tenant that identity belongs to, and only when that channel is a home
    // channel for that tenant (or no directory is wired, legacy behaviour
    // for same-tenant mentions).
    const identity = this.store.resolveTarget(target, source);
    if (!identity) return undefined;
    const recipient = identityEndpoint(identity);
    if (!fresh(identity)) return { recipient };
    if (this.directory) {
      const persona = this.directory.get(identity.tenantId);
      const homeChannelIds = new Set([...(persona?.homeChannelIds ?? []), ...this.directory.homeConnections(identity.tenantId).map((connection) => connection.channelId)]);
      const isOwner = persona && identity.canonicalUserId === persona.ownerCanonicalUserId;
      if (!isOwner || !homeChannelIds.has(identity.channelId)) return { recipient };
    }
    return { recipient, home: { provider: identity.provider, connectionId: identity.connectionId, channelId: identity.channelId } };
  }
}

function compactRelayCard(source: NormalizedChatMessageV1, text: string, expiresAt: string): string {
  const name = (source.actor.displayName || source.actor.username).replace(/[\r\n]/g, " ").slice(0, 120);
  return `📡 Relay from ${name} (${source.provider})\n${text}\n\n${buildRelayReplyInstructions(expiresAt)}`;
}
function outboundToEndpoint(source: NormalizedChatMessageV1, target: RelayEndpointV1, text: string, idempotencyKey: string): OutboundChatMessageV1 { return { schemaVersion: 1, tenantId: target.tenantId, provider: target.provider, connectionId: target.connectionId, channelId: target.channelId, text, idempotencyKey, ...(target.tenantId === source.tenantId && target.provider === source.provider && target.channelId === source.channelId ? { replyToMessageId: source.messageId } : {}) }; }
function outboundToMessage(source: NormalizedChatMessageV1, target: NormalizedChatMessageV1, text: string, idempotencyKey: string): OutboundChatMessageV1 { return { schemaVersion: 1, tenantId: target.tenantId, provider: target.provider, connectionId: target.connectionId, channelId: target.channelId, text, idempotencyKey, replyToMessageId: source.messageId }; }
function endpoint(message: NormalizedChatMessageV1): RelayEndpointV1 { return { tenantId: message.tenantId, provider: message.provider, connectionId: message.connectionId, channelId: message.channelId, providerUserId: message.actor.providerUserId, ...(message.actor.canonicalUserId ? { canonicalUserId: message.actor.canonicalUserId } : {}), username: message.actor.username, displayName: message.actor.displayName || message.actor.username }; }
function identityEndpoint(identity: StreamWeaverRelayIdentityV1): RelayEndpointV1 { return { tenantId: identity.tenantId, provider: identity.provider, connectionId: identity.connectionId, channelId: identity.channelId, providerUserId: identity.providerUserId, ...(identity.canonicalUserId ? { canonicalUserId: identity.canonicalUserId } : {}), username: identity.username, displayName: identity.displayName || identity.username }; }
function messageIdentityKeys(message: NormalizedChatMessageV1): string[] { return [...new Set([message.actor.canonicalUserId ? `canonical:${message.actor.canonicalUserId}` : "", `provider:${message.provider}:${message.actor.providerUserId}`].filter(Boolean))]; }
function endpointKey(value: RelayEndpointV1): string { return value.canonicalUserId ? `canonical:${value.canonicalUserId}` : `provider:${value.provider}:${value.providerUserId}`; }
function identityKey(value: StreamWeaverRelayIdentityV1): string { return value.canonicalUserId ? `canonical:${value.canonicalUserId}` : `provider:${value.provider}:${value.providerUserId}`; }
function normalizeHandle(value: string): string { return value.trim().replace(/^@/, "").toLowerCase(); }
function isRelayStopWord(value: string): boolean { return new Set(["me", "them", "him", "her", "it", "everyone", "everybody", "all", "chat"]).has(value); }
function id(value: string, name: string): string { if (!value || value.trim() !== value || value.length > 500 || !/^[A-Za-z0-9._:@/-]+$/.test(value)) throw new Error(`${name} is invalid`); return value; }
function timestamp(value: string, name: string): string { const parsed = Date.parse(value); if (!Number.isFinite(parsed)) throw new Error(`${name} is invalid`); return new Date(parsed).toISOString(); }
