import {createHash} from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import {
  normalizeCommlinkProviderMutation, type CommlinkProviderMutationV1,
  SPMT_SIMULATION_ROOM_EVENT,
  assertAppModuleManifestV1,
  assertNormalizedChatMessageV1,
  createAppCatalogRegistrationV1,
  type AppCatalogRegistrationV1,
  type AppModuleManifestV1,
  type ChatProviderV1,
  type NormalizedChatDeliveryV1,
  type NormalizedChatMessageV1,
  type OutboundChatMessageV1,
} from "@spmt/contracts";
export * from "./connection-supervisor.js";
export * from "./provider-drivers.js";
export * from "./lounge-commands.js";
export * from "./lounge-pokemon.js";

/** @deprecated Use the shared SPMT simulation-room contract. */
export const SHADOW_CHAT_EGRESS_EVENT = SPMT_SIMULATION_ROOM_EVENT;

export const manifest = assertAppModuleManifestV1({
  schemaVersion: 1,
  manifestVersion: "spmt.app-manifest/v1",
  id: "chat-gateway",
  name: "Chat Gateway",
  description: "Provider-neutral Twitch, Discord, and Kick chat connections, normalization, replay protection, and scoped delivery.",
  capabilities: ["chat-ingress", "chat-egress", "provider-presence", "reconnect", "replay"],
  surfaces: ["standalone"],
  requiredScopes: ["identity:read", "events:write", "chat:read", "chat:write", "runtime:write"],
  eventTypes: ["spmt.chat.message.received.v1", "spmt.chat.message.mutated.v1", "spmt.chat.provider.lifecycle.v1", SHADOW_CHAT_EGRESS_EVENT],
  integration: { identity: "connected", events: "native", runtime: "connected" },
  workers: [
    { id: "twitch-chat", role: "twitch-connection", execution: "leased", canonicalAuthority: false },
    { id: "discord-chat", role: "discord-connection", execution: "anchored", canonicalAuthority: false },
    { id: "kick-chat", role: "kick-connection", execution: "leased", canonicalAuthority: false },
  ],
} satisfies AppModuleManifestV1);

export function chatGatewayCatalogRegistration(launchUrl: string): AppCatalogRegistrationV1 {
  return createAppCatalogRegistrationV1(manifest, {
    version: "0.1.0-green",
    launchUrl,
    allowedScopes: ["providers:grant", "commlink:live:write", "events:write", "runtime:write"],
    surfaces: ["standalone"],
  });
}

export interface ProviderChatEnvelopeV1 {
  guildId?:string;
  rich?:NormalizedChatMessageV1["rich"];
  supportEvent?:import("@spmt/contracts").NebulaProviderSupportEventV1;
  schemaVersion: 1;
  tenantId: string;
  provider: ChatProviderV1;
  connectionId: string;
  channelId: string;
  sourceChannelId?: string;
  messageId: string;
  text: string;
  occurredAt: string;
  providerUserId: string;
  canonicalUserId?: string;
  username: string;
  displayName?: string;
  avatarUrl?: string;
  isBot?: boolean;
  roles?: Array<"broadcaster" | "moderator" | "member">;
  mentions?: Array<{ token: string; providerUserId: string; canonicalUserId?: string; username: string }>;
  replyTo?: NormalizedChatMessageV1["replyTo"];
}

export interface ChatGatewayConsumerV1 {
  id: string;
  accepts(message: NormalizedChatMessageV1): boolean;
  deliver(delivery: NormalizedChatDeliveryV1): void | Promise<void>;
}

export interface ChatProviderSenderV1 {
  provider: ChatProviderV1;
  send(message: OutboundChatMessageV1): Promise<{ providerMessageId: string }>;
}
export interface ChatGatewayMessageObserverV1 { id: string; observe(message: NormalizedChatMessageV1): void | Promise<void>; }

export interface ChatGatewayDeliveryReportV1 { attempted: number; delivered: number; failed: number; }
export interface ChatGatewayIngestResultV1 { duplicate: boolean; message: NormalizedChatMessageV1; delivery: ChatGatewayDeliveryReportV1; }
export interface ShadowChatMessageV1 {
  schemaVersion: 1;
  id: string;
  providerMessageId: string;
  roomId: string;
  tenantId: string;
  provider: ChatProviderV1;
  connectionId: string;
  channelId: string;
  text: string;
  idempotencyKey: string;
  replyToMessageId?: string;
  createdAt: string;
}

export class SqliteChatGatewayStore {
  private readonly db: DatabaseSync;
  constructor(path: string) {
    if (!path) throw new Error("Chat Gateway database path is required");
    this.db = new DatabaseSync(path, { timeout: 5_000 });
    this.db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;");
    this.migrate();
    this.db.exec("CREATE TABLE IF NOT EXISTS chat_mutations(id TEXT PRIMARY KEY,body TEXT NOT NULL,sent INTEGER NOT NULL DEFAULT 0,last_error TEXT)");
  }
  close(): void { this.db.close(); }

  persist(message: NormalizedChatMessageV1, consumerIds: string[]): { duplicate: boolean } {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const id = messageKey(message);
      // Rows written before the channel-aware key keep the legacy colon id;
      // a replay of one of those is still a duplicate, verified field by
      // field because the legacy join itself can collide distinct tuples.
      const legacy = this.db.prepare("SELECT body FROM chat_messages WHERE id=?").get(legacyMessageKey(message)) as { body: string } | undefined;
      if (legacy) { const prior = JSON.parse(legacy.body) as NormalizedChatMessageV1; if (prior.tenantId === message.tenantId && prior.provider === message.provider && prior.connectionId === message.connectionId && prior.channelId === message.channelId && prior.messageId === message.messageId) { this.db.exec("COMMIT"); return { duplicate: true }; } }
      const inserted = Number(this.db.prepare("INSERT INTO chat_messages(id,tenant_id,provider,connection_id,message_id,occurred_at,body) VALUES(?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING").run(id, message.tenantId, message.provider, message.connectionId, message.messageId, message.occurredAt, JSON.stringify(message)).changes);
      if (inserted === 0) { this.db.exec("COMMIT"); return { duplicate: true }; }
      const delivery = this.db.prepare("INSERT INTO chat_deliveries(id,tenant_id,consumer_id,state,attempts,available_at,body) VALUES(?,?,?,'pending',0,?,?)");
      for (const consumerId of consumerIds) {
        const deliveryId = createHash("sha256").update(JSON.stringify([id, consumerId])).digest("hex");
        delivery.run(deliveryId, message.tenantId, consumerId, message.occurredAt, JSON.stringify({ schemaVersion: 1, deliveryId, consumerId, message, attempts: 0 } satisfies NormalizedChatDeliveryV1));
      }
      this.db.exec("COMMIT");
      return { duplicate: false };
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }

  persistMutation(input:CommlinkProviderMutationV1){const value=normalizeCommlinkProviderMutation(input),key={...value,...(value.operation==="delete"?{occurredAt:""}:{})},id=createHash("sha256").update(JSON.stringify(key)).digest("hex");this.db.prepare("INSERT OR IGNORE INTO chat_mutations(id,body) VALUES(?,?)").run(id,JSON.stringify(value));}
  pendingMutations(){return this.db.prepare("SELECT id,body FROM chat_mutations WHERE sent=0 ORDER BY rowid LIMIT 100").all().map(r=>({id:String(r.id),value:JSON.parse(String(r.body)) as CommlinkProviderMutationV1}));}
  completeMutation(id:string){this.db.prepare("UPDATE chat_mutations SET sent=1,last_error=NULL WHERE id=?").run(id);}
  failMutation(id:string,error:string){this.db.prepare("UPDATE chat_mutations SET last_error=? WHERE id=?").run(redact(error),id);}

  listPending(tenantId: string, consumerId?: string, limit = 100): NormalizedChatDeliveryV1[] {
    requireId(tenantId, "tenantId");
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) throw new Error("limit must be from 1 to 500");
    const rows = consumerId
      ? this.db.prepare("SELECT body FROM chat_deliveries WHERE tenant_id=? AND consumer_id=? AND state='pending' ORDER BY rowid LIMIT ?").all(tenantId, consumerId, limit)
      : this.db.prepare("SELECT body FROM chat_deliveries WHERE tenant_id=? AND state='pending' ORDER BY rowid LIMIT ?").all(tenantId, limit);
    return (rows as Array<{ body: string }>).map((row) => JSON.parse(row.body) as NormalizedChatDeliveryV1);
  }

  listPendingTenants(limit = 500): string[] {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 5_000) throw new Error("tenant limit is invalid");
    return (this.db.prepare("SELECT DISTINCT tenant_id AS tenantId FROM chat_deliveries WHERE state='pending' ORDER BY tenant_id LIMIT ?").all(limit) as Array<{ tenantId: string }>).map((row) => row.tenantId);
  }

  complete(deliveryId: string): void { requireId(deliveryId, "deliveryId"); this.db.prepare("UPDATE chat_deliveries SET state='delivered',last_error=NULL WHERE id=?").run(deliveryId); }
  fail(deliveryId: string, error: string): void {
    requireId(deliveryId, "deliveryId");
    const row = this.db.prepare("SELECT body FROM chat_deliveries WHERE id=?").get(deliveryId) as { body: string } | undefined;
    if (!row) return;
    const delivery = JSON.parse(row.body) as NormalizedChatDeliveryV1;
    const next = { ...delivery, attempts: delivery.attempts + 1 };
    this.db.prepare("UPDATE chat_deliveries SET attempts=attempts+1,last_error=?,body=? WHERE id=?").run(redact(error), JSON.stringify(next), deliveryId);
  }
  countMessages(tenantId: string): number { return Number((this.db.prepare("SELECT COUNT(*) AS count FROM chat_messages WHERE tenant_id=?").get(tenantId) as { count: number | bigint }).count); }

  recordShadow(message: OutboundChatMessageV1, now = new Date().toISOString()): { duplicate: boolean; message: ShadowChatMessageV1 } {
    assertOutbound(message);
    const id = [message.tenantId, message.provider, message.connectionId, message.channelId, message.idempotencyKey].join(":");
    const providerMessageId = `shadow:${message.provider}:${message.idempotencyKey}`;
    const body: ShadowChatMessageV1 = { schemaVersion: 1, id, providerMessageId, roomId: `${message.provider}:${message.connectionId}:${message.channelId}`, tenantId: message.tenantId, provider: message.provider, connectionId: message.connectionId, channelId: message.channelId, text: message.text, idempotencyKey: message.idempotencyKey, ...(message.replyToMessageId ? { replyToMessageId: message.replyToMessageId } : {}), createdAt: new Date(now).toISOString() };
    const inserted = Number(this.db.prepare("INSERT INTO shadow_chat_messages(id,tenant_id,provider,connection_id,channel_id,idempotency_key,created_at,body) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING").run(id, message.tenantId, message.provider, message.connectionId, message.channelId, message.idempotencyKey, body.createdAt, JSON.stringify(body)).changes);
    if (inserted) return { duplicate: false, message: body };
    const existing = this.db.prepare("SELECT body FROM shadow_chat_messages WHERE id=?").get(id) as { body: string };
    return { duplicate: true, message: JSON.parse(existing.body) as ShadowChatMessageV1 };
  }

  listShadowMessages(tenantId: string, limit = 200): ShadowChatMessageV1[] {
    requireId(tenantId, "tenantId");
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1_000) throw new Error("shadow message limit is invalid");
    return (this.db.prepare("SELECT body FROM shadow_chat_messages WHERE tenant_id=? ORDER BY rowid DESC LIMIT ?").all(tenantId, limit) as Array<{ body: string }>).map((row) => JSON.parse(row.body) as ShadowChatMessageV1);
  }

  countShadowMessages(tenantId?: string): number {
    const row = tenantId
      ? (requireId(tenantId, "tenantId"), this.db.prepare("SELECT COUNT(*) AS count FROM shadow_chat_messages WHERE tenant_id=?").get(tenantId))
      : this.db.prepare("SELECT COUNT(*) AS count FROM shadow_chat_messages").get();
    return Number((row as { count: number | bigint }).count);
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS chat_messages(id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,provider TEXT NOT NULL,connection_id TEXT NOT NULL,message_id TEXT NOT NULL,occurred_at TEXT NOT NULL,body TEXT NOT NULL) STRICT;
      CREATE INDEX IF NOT EXISTS chat_messages_tenant_time ON chat_messages(tenant_id,occurred_at);
      CREATE TABLE IF NOT EXISTS chat_deliveries(id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,consumer_id TEXT NOT NULL,state TEXT NOT NULL,attempts INTEGER NOT NULL,available_at TEXT NOT NULL,last_error TEXT,body TEXT NOT NULL) STRICT;
      CREATE INDEX IF NOT EXISTS chat_deliveries_pending ON chat_deliveries(tenant_id,consumer_id,state,available_at);
      CREATE TABLE IF NOT EXISTS shadow_chat_messages(id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,provider TEXT NOT NULL,connection_id TEXT NOT NULL,channel_id TEXT NOT NULL,idempotency_key TEXT NOT NULL,created_at TEXT NOT NULL,body TEXT NOT NULL) STRICT;
      CREATE INDEX IF NOT EXISTS shadow_chat_messages_room ON shadow_chat_messages(tenant_id,provider,connection_id,channel_id,created_at DESC);
    `);
  }
}

export class ChatGatewayRuntime {
  private readonly consumers = new Map<string, ChatGatewayConsumerV1>();
  private readonly senders = new Map<ChatProviderV1, ChatProviderSenderV1>();
  private readonly observers = new Map<string, ChatGatewayMessageObserverV1>();
  constructor(private readonly store: SqliteChatGatewayStore, consumers: ChatGatewayConsumerV1[] = [], senders: ChatProviderSenderV1[] = [], observers: ChatGatewayMessageObserverV1[] = [], private readonly mutationSink?:(mutation:CommlinkProviderMutationV1)=>Promise<unknown>) {
    for (const consumer of consumers) { requireId(consumer.id, "consumer id"); if (this.consumers.has(consumer.id)) throw new Error("Duplicate chat consumer id"); this.consumers.set(consumer.id, consumer); }
    for (const sender of senders) { if (this.senders.has(sender.provider)) throw new Error("Duplicate provider sender"); this.senders.set(sender.provider, sender); }
    for (const observer of observers) { requireId(observer.id, "observer id"); if (this.observers.has(observer.id)) throw new Error("Duplicate chat observer id"); this.observers.set(observer.id, observer); }
  }

  consumerIds(): string[] { return [...this.consumers.keys()].sort(); }

  async ingest(envelope: ProviderChatEnvelopeV1): Promise<ChatGatewayIngestResultV1> {
    const message = normalizeProviderChatEnvelope(envelope);
    const consumerIds = [...this.consumers.values()].filter((consumer) => consumer.accepts(message)).map((consumer) => consumer.id);
    const persisted = this.store.persist(message, consumerIds);
    if (!persisted.duplicate) for (const observer of this.observers.values()) await Promise.resolve(observer.observe(message)).catch(() => undefined);
    const delivery = persisted.duplicate ? { attempted: 0, delivered: 0, failed: 0 } : await this.flush(message.tenantId);
    return { duplicate: persisted.duplicate, message, delivery };
  }

  async flush(tenantId: string, limit = 100): Promise<ChatGatewayDeliveryReportV1> {
    const pending = this.store.listPending(tenantId, undefined, limit);
    const report = { attempted: pending.length, delivered: 0, failed: 0 };
    for (const delivery of pending) {
      const consumer = this.consumers.get(delivery.consumerId);
      if (!consumer) { this.store.fail(delivery.deliveryId, "Consumer is not registered"); report.failed += 1; continue; }
      try { await consumer.deliver(delivery); this.store.complete(delivery.deliveryId); report.delivered += 1; }
      catch (error) { this.store.fail(delivery.deliveryId, error instanceof Error ? error.message : String(error)); report.failed += 1; }
    }
    return report;
  }

  async mutate(input:CommlinkProviderMutationV1){this.store.persistMutation(input);return this.flushMutations();}
  async flushMutations(){const report={attempted:0,delivered:0,failed:0};if(!this.mutationSink)return report;for(const item of this.store.pendingMutations()){report.attempted++;try{await this.mutationSink(item.value);this.store.completeMutation(item.id);report.delivered++;}catch(error){this.store.failMutation(item.id,error instanceof Error?error.message:"Chat correction failed");report.failed++;}}return report;}

  async send(message: OutboundChatMessageV1): Promise<{ providerMessageId: string }> {
    assertOutbound(message);
    const sender = this.senders.get(message.provider);
    if (!sender) throw new Error(`No ${message.provider} sender is connected`);
    return sender.send(message);
  }
}

export function createShadowChatProviderSenders(store: SqliteChatGatewayStore, onMessage?: (message: ShadowChatMessageV1) => void | Promise<void>): ChatProviderSenderV1[] {
  return (["twitch", "discord", "kick", "youtube"] as const).map((provider) => ({
    provider,
    async send(message: OutboundChatMessageV1) {
      if (message.provider !== provider) throw new Error("Shadow sender received the wrong provider");
      const recorded = store.recordShadow(message);
      if (!recorded.duplicate) await onMessage?.(recorded.message);
      return { providerMessageId: recorded.message.providerMessageId };
    },
  }));
}

export function normalizeProviderChatEnvelope(envelope: ProviderChatEnvelopeV1): NormalizedChatMessageV1 {
  if (envelope.schemaVersion !== 1) throw new Error("Unsupported provider chat envelope version");
  const message: NormalizedChatMessageV1 = {
    schemaVersion: 1,
    tenantId: envelope.tenantId,
    provider: envelope.provider,
    connectionId: envelope.connectionId,
    channelId: envelope.channelId,
    ...(envelope.sourceChannelId ? { sourceChannelId: envelope.sourceChannelId } : {}),
    ...(envelope.guildId?{guildId:envelope.guildId}:{}),
    messageId: envelope.messageId,
    text: envelope.text,
    ...(envelope.rich?{rich:envelope.rich}:{}),
    ...(envelope.supportEvent?{supportEvent:envelope.supportEvent}:{}),
    occurredAt: envelope.occurredAt,
    actor: {
      providerUserId: envelope.providerUserId,
      ...(envelope.canonicalUserId ? { canonicalUserId: envelope.canonicalUserId } : {}),
      username: envelope.username,
      ...(envelope.displayName ? { displayName: envelope.displayName } : {}),
      ...(envelope.avatarUrl ? { avatarUrl: envelope.avatarUrl } : {}),
      isBot: envelope.isBot ?? false,
      roles: [...new Set(envelope.roles ?? (["member"] as const))],
    },
    mentions: (envelope.mentions ?? []).map((mention) => ({ ...mention })),
    ...(envelope.replyTo ? { replyTo: { ...envelope.replyTo } } : {}),
  };
  return assertNormalizedChatMessageV1(message);
}

function assertOutbound(message: OutboundChatMessageV1): void {
  if (message.schemaVersion !== 1 || !message.text || message.text.length > 8_000) throw new Error("Outbound chat message is invalid");
  for (const [value, name] of [[message.tenantId, "tenantId"], [message.connectionId, "connectionId"], [message.channelId, "channelId"], [message.idempotencyKey, "idempotencyKey"]] as Array<[string, string]>) requireId(value, name);
}
function messageKey(message: NormalizedChatMessageV1): string { return JSON.stringify([message.tenantId, message.provider, message.connectionId, message.channelId, message.messageId]); }
function legacyMessageKey(message: NormalizedChatMessageV1): string { return [message.tenantId, message.provider, message.connectionId, message.messageId].join(":"); }
function requireId(value: string, name: string): void { if (!value || value.trim() !== value || value.length > 300 || !/^[A-Za-z0-9._:@/-]+$/.test(value)) throw new Error(`${name} is invalid`); }
function redact(value: string): string { return value.replace(/\bBearer\s+\S+/gi, "Bearer [REDACTED]").replace(/((?:token|secret|password|authorization)\s*[:=]\s*)\S+/gi, "$1[REDACTED]").slice(0, 1_000); }

export * from "./spmt-provider-grants.js";
