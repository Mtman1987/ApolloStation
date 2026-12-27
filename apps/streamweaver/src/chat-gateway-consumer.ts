import type {StreamWeaverResearchConversation} from "./research-mode.js";
import { DatabaseSync } from "node:sqlite";
import type { AssistantMemoryPolicyV1, CommunityAssistantPresentationInputV1, ExecutionJobV1, NormalizedChatDeliveryV1, NormalizedChatMessageV1, OutboundChatMessageV1 } from "@spmt/contracts";
import { decideSister, isSisterName, markSisterBusy, sisterInstructions, type SisterName } from "./sister-personas.js";

export interface StreamWeaverPersonaConfigV1 {
  schemaVersion: 1;
  tenantId: string;
  personaId: string;
  displayName: string;
  aliases: string[];
  /** Full provider account names (e.g. Twitch @athenabot87): the only
   *  mention form that may summon this bot into another stream. */
  botAccountNames?: string[];
  ownerCanonicalUserId: string;
  homeChannelIds: string[];
  summonWindowMs: number;
  instructions: string;
  memoryPolicy: AssistantMemoryPolicyV1;
  /** Persona interests (legacy StreamWeaver setting): for the
   *  Athena/Stella sisters a clear topic match hands the reply
   *  to the sister whose interest it is. */
  interests?: string[];
}

export interface StreamWeaverPersonaInvocationV1 {
  schemaVersion: 1;
  tenantId: string;
  personaId: string;
  userId: string;
  message: string;
  surface: "stream";
  provider: NormalizedChatMessageV1["provider"];
  channelId: string;
  conversationId: string;
  idempotencyKey: string;
  occurredAt: string;
  presentation: CommunityAssistantPresentationInputV1;
}

export interface StreamWeaverPersonaRuntimeV1 {
  invoke(input: StreamWeaverPersonaInvocationV1): Promise<{ status: "accepted"; jobId: string } | { status: "unavailable"; reason: string } | {status:"reply";text:string}>;
}
export interface StreamWeaverChatEgressV1 { send(message: OutboundChatMessageV1): Promise<{ providerMessageId: string }>; }
export interface StreamWeaverPersonaConfigSourceV1 { get(tenantId: string): StreamWeaverPersonaConfigV1 | undefined | Promise<StreamWeaverPersonaConfigV1 | undefined>; }
export interface StreamWeaverPersonaMessageGateV1 { willHandle(message: NormalizedChatMessageV1): boolean; }
export interface StreamWeaverAssistantClientV1 {
  invokeCommunityAssistant(tenantId: string, input: { userId: string; message: string; surface: "stream"; conversationId: string; routingPreference: "automatic"; remember: boolean; presentation: CommunityAssistantPresentationInputV1;research?:import("@spmt/contracts").AssistantResearchRequestV1 }, idempotencyKey: string): Promise<{ status: "accepted"; jobId: string } | { status: "unavailable"; reason: string }>;
  getExecutionJob(tenantId: string, jobId: string): Promise<ExecutionJobV1>;
}

export interface StreamWeaverPersonaReplyV1 {
  schemaVersion: 1;
  tenantId: string;
  deliveryId: string;
  jobId: string;
  displayName: string;
  provider: NormalizedChatMessageV1["provider"];
  connectionId: string;
  channelId: string;
  replyToMessageId: string;
  createdAt: string;
  state: "pending" | "sent" | "failed";
  attempts: number;
  availableAt: string;
  lastError?: string;
  providerMessageId?: string;
  completedAt?: string;
}

export type StreamWeaverSummonAuthorityV1 = "owner" | "streamer";
export type StreamWeaverPersonaRouteV1 =
  | { kind: "ignored"; reason: "bot" | "not-addressed" | "outside-summon-window" | "blacklisted" }
  | { kind: "invoke"; invocation: StreamWeaverPersonaInvocationV1; openSummonUntil?: string }
  | { kind: "leave"; by: StreamWeaverSummonAuthorityV1; userId: string }
  | { kind: "unblacklist"; by: StreamWeaverSummonAuthorityV1; userId: string };

export class SqliteStreamWeaverSummonStore {
  private readonly db: DatabaseSync;
  constructor(path: string) {
    if (!path) throw new Error("StreamWeaver summon database path is required");
    this.db = new DatabaseSync(path, { timeout: 5_000 });
    this.db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;");
    this.db.exec("CREATE TABLE IF NOT EXISTS persona_summons(tenant_id TEXT NOT NULL,provider TEXT NOT NULL,channel_id TEXT NOT NULL,persona_id TEXT NOT NULL,opened_by_user_id TEXT NOT NULL,expires_at TEXT NOT NULL,body TEXT NOT NULL,PRIMARY KEY(tenant_id,provider,channel_id,persona_id)) STRICT;");
    this.db.exec("CREATE TABLE IF NOT EXISTS persona_channel_blacklist(tenant_id TEXT NOT NULL,provider TEXT NOT NULL,channel_id TEXT NOT NULL,persona_id TEXT NOT NULL,blacklisted_by_role TEXT NOT NULL CHECK(blacklisted_by_role IN ('owner','streamer')),blacklisted_by_user_id TEXT NOT NULL,created_at TEXT NOT NULL,body TEXT NOT NULL,PRIMARY KEY(tenant_id,provider,channel_id,persona_id)) STRICT;");
    this.db.exec("CREATE TABLE IF NOT EXISTS persona_reply_outbox(delivery_id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,job_id TEXT NOT NULL,state TEXT NOT NULL CHECK(state IN ('pending','sent','failed')),attempts INTEGER NOT NULL,available_at TEXT NOT NULL,last_error TEXT,provider_message_id TEXT,completed_at TEXT,body TEXT NOT NULL) STRICT; CREATE INDEX IF NOT EXISTS persona_reply_outbox_pending ON persona_reply_outbox(state,available_at,tenant_id);");
  }
  close(): void { this.db.close(); }
  get(tenantId: string, provider: string, channelId: string, personaId: string): { expiresAt: string } | undefined {
    return this.db.prepare("SELECT expires_at AS expiresAt FROM persona_summons WHERE tenant_id=? AND provider=? AND channel_id=? AND persona_id=?").get(tenantId, provider, channelId, personaId) as { expiresAt: string } | undefined;
  }
  open(input: { tenantId: string; provider: string; channelId: string; personaId: string; openedByUserId: string; expiresAt: string }): void {
    this.db.prepare("INSERT INTO persona_summons(tenant_id,provider,channel_id,persona_id,opened_by_user_id,expires_at,body) VALUES(?,?,?,?,?,?,?) ON CONFLICT(tenant_id,provider,channel_id,persona_id) DO UPDATE SET opened_by_user_id=excluded.opened_by_user_id,expires_at=excluded.expires_at,body=excluded.body").run(input.tenantId, input.provider, input.channelId, input.personaId, input.openedByUserId, input.expiresAt, JSON.stringify(input));
  }
  closeSummon(tenantId: string, provider: string, channelId: string, personaId: string): void {
    this.db.prepare("DELETE FROM persona_summons WHERE tenant_id=? AND provider=? AND channel_id=? AND persona_id=?").run(tenantId, provider, channelId, personaId);
  }
  getBlacklist(tenantId: string, provider: string, channelId: string, personaId: string): { byRole: StreamWeaverSummonAuthorityV1; byUserId: string; createdAt: string } | undefined {
    return this.db.prepare("SELECT blacklisted_by_role AS byRole,blacklisted_by_user_id AS byUserId,created_at AS createdAt FROM persona_channel_blacklist WHERE tenant_id=? AND provider=? AND channel_id=? AND persona_id=?").get(tenantId, provider, channelId, personaId) as { byRole: StreamWeaverSummonAuthorityV1; byUserId: string; createdAt: string } | undefined;
  }
  /** First blacklist wins: whoever set it (bot owner or that channel's
   *  streamer) is the authority who can lift it, so neither can undo
   *  the other's call. Returns true when this call set it. */
  blacklist(input: { tenantId: string; provider: string; channelId: string; personaId: string; byRole: StreamWeaverSummonAuthorityV1; byUserId: string; createdAt: string }): boolean {
    const changed = Number(this.db.prepare("INSERT INTO persona_channel_blacklist(tenant_id,provider,channel_id,persona_id,blacklisted_by_role,blacklisted_by_user_id,created_at,body) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(tenant_id,provider,channel_id,persona_id) DO NOTHING").run(input.tenantId, input.provider, input.channelId, input.personaId, input.byRole, input.byUserId, timestamp(input.createdAt, "createdAt"), JSON.stringify(input)).changes);
    this.closeSummon(input.tenantId, input.provider, input.channelId, input.personaId);
    return changed > 0;
  }
  unblacklist(tenantId: string, provider: string, channelId: string, personaId: string): boolean {
    return Number(this.db.prepare("DELETE FROM persona_channel_blacklist WHERE tenant_id=? AND provider=? AND channel_id=? AND persona_id=?").run(tenantId, provider, channelId, personaId).changes) > 0;
  }
  enqueueReply(input: Omit<StreamWeaverPersonaReplyV1, "state" | "attempts" | "availableAt">): { duplicate: boolean; reply: StreamWeaverPersonaReplyV1 } {
    const body = replyBody(input);
    const encoded = JSON.stringify(body);
    const inserted = Number(this.db.prepare("INSERT INTO persona_reply_outbox(delivery_id,tenant_id,job_id,state,attempts,available_at,body) VALUES(?,?,?,'pending',0,?,?) ON CONFLICT(delivery_id) DO NOTHING").run(body.deliveryId, body.tenantId, body.jobId, body.createdAt, encoded).changes);
    const reply = this.getReply(body.deliveryId);
    if (!reply) throw new Error("StreamWeaver reply outbox did not persist the accepted job");
    if (JSON.stringify(replyBody(reply)) !== encoded) throw new Error("StreamWeaver reply delivery was reused for a different job");
    return { duplicate: inserted === 0, reply };
  }
  getReply(deliveryId: string): StreamWeaverPersonaReplyV1 | undefined {
    const row = this.db.prepare("SELECT body,state,attempts,available_at AS availableAt,last_error AS lastError,provider_message_id AS providerMessageId,completed_at AS completedAt FROM persona_reply_outbox WHERE delivery_id=?").get(required(deliveryId, "deliveryId")) as ReplyRow | undefined;
    return row ? hydrateReply(row) : undefined;
  }
  listPendingReplies(now: string, tenantId?: string, limit = 100): StreamWeaverPersonaReplyV1[] {
    const at = timestamp(now, "now");
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) throw new Error("reply limit must be from 1 to 500");
    const rows = tenantId
      ? this.db.prepare("SELECT body,state,attempts,available_at AS availableAt,last_error AS lastError,provider_message_id AS providerMessageId,completed_at AS completedAt FROM persona_reply_outbox WHERE state='pending' AND available_at<=? AND tenant_id=? ORDER BY rowid LIMIT ?").all(at, required(tenantId, "tenantId"), limit)
      : this.db.prepare("SELECT body,state,attempts,available_at AS availableAt,last_error AS lastError,provider_message_id AS providerMessageId,completed_at AS completedAt FROM persona_reply_outbox WHERE state='pending' AND available_at<=? ORDER BY rowid LIMIT ?").all(at, limit);
    return (rows as unknown as ReplyRow[]).map(hydrateReply);
  }
  deferReply(deliveryId: string, availableAt: string, error?: string): void {
    this.db.prepare("UPDATE persona_reply_outbox SET attempts=attempts+1,available_at=?,last_error=? WHERE delivery_id=? AND state='pending'").run(timestamp(availableAt, "availableAt"), error ? safeError(error) : null, required(deliveryId, "deliveryId"));
  }
  completeReply(deliveryId: string, providerMessageId: string, completedAt: string): void {
    this.db.prepare("UPDATE persona_reply_outbox SET state='sent',provider_message_id=?,completed_at=?,last_error=NULL WHERE delivery_id=? AND state='pending'").run(required(providerMessageId, "providerMessageId"), timestamp(completedAt, "completedAt"), required(deliveryId, "deliveryId"));
  }
  failReply(deliveryId: string, error: string, completedAt: string): void {
    this.db.prepare("UPDATE persona_reply_outbox SET state='failed',last_error=?,completed_at=? WHERE delivery_id=? AND state='pending'").run(safeError(error), timestamp(completedAt, "completedAt"), required(deliveryId, "deliveryId"));
  }
}

export class SpmtStreamWeaverPersonaRuntime implements StreamWeaverPersonaRuntimeV1 {
  constructor(private readonly client: Pick<StreamWeaverAssistantClientV1, "invokeCommunityAssistant">,private readonly research?:StreamWeaverResearchConversation) {}
  async invoke(input: StreamWeaverPersonaInvocationV1) {
    const prepared=this.research?.prepare(input);if(prepared?.reply)return {status:"reply" as const,text:prepared.reply};
    // Sisters: mark busy while answering so the other sister can
    // take over elsewhere instead of replies slowing to a trigger.
    const releaseSister=isSisterName(input.presentation.displayName)?markSisterBusy(input.presentation.displayName):undefined;
    try{return await this.client.invokeCommunityAssistant(input.tenantId, { userId: input.userId, message: input.message, surface: "stream", conversationId: input.conversationId, routingPreference: "automatic", remember: input.presentation.memoryPolicy === "conversation", presentation: presentationWithGestureHints(input.presentation),...(prepared?.research?{research:prepared.research}:{}) }, input.idempotencyKey);}finally{releaseSister?.()}
  }
}

export class StreamWeaverPersonaReplyReconciler {
  private readonly now: () => string;
  private readonly retryDelayMs: number;
  private readonly requesterAppId: string;
  constructor(private readonly store: SqliteStreamWeaverSummonStore, private readonly client: Pick<StreamWeaverAssistantClientV1, "getExecutionJob"> & { publishEvent?: (tenantId: string, type: string, payload: Record<string, unknown>, idempotencyKey: string) => Promise<unknown> }, private readonly egress: StreamWeaverChatEgressV1, options: { now?: () => string; retryDelayMs?: number; requesterAppId?: string } = {}) {
    this.now = options.now ?? (() => new Date().toISOString());
    this.retryDelayMs = options.retryDelayMs ?? 1_000;
    this.requesterAppId = options.requesterAppId ?? "streamweaver";
    if (!Number.isSafeInteger(this.retryDelayMs) || this.retryDelayMs < 100 || this.retryDelayMs > 60_000) throw new Error("StreamWeaver reply retry delay is invalid");
  }
  async runOnce(tenantId?: string, limit = 100) {
    const replies = this.store.listPendingReplies(this.now(), tenantId, limit);
    const report = { observed: replies.length, waiting: 0, sent: 0, deferred: 0, rejected: 0 };
    for (const reply of replies) {
      try {
        const job = await this.client.getExecutionJob(reply.tenantId, reply.jobId);
        if (!this.owns(reply, job)) { this.store.failReply(reply.deliveryId, "Accepted job no longer matches its StreamWeaver delivery", this.now()); report.rejected += 1; continue; }
        if (["queued", "leased", "running"].includes(job.state)) { this.defer(reply); report.waiting += 1; continue; }
        const result = terminalReply(reply, job);
        const sent = await this.egress.send({ schemaVersion: 1, tenantId: reply.tenantId, provider: reply.provider, connectionId: reply.connectionId, channelId: reply.channelId, text: result.text, idempotencyKey: `streamweaver-persona-result:${reply.deliveryId}`, replyToMessageId: reply.replyToMessageId });
        if (result.gesture && this.client.publishEvent) {
          await this.client.publishEvent(reply.tenantId, "streamweaver.avatar.updated.v1", { displayName: reply.displayName, gesture: result.gesture }, `streamweaver-avatar-gesture:${reply.deliveryId}`);
        }
        this.store.completeReply(reply.deliveryId, sent.providerMessageId, this.now());
        report.sent += 1;
      } catch (error) {
        this.defer(reply, error instanceof Error ? error.message : "StreamWeaver reply reconciliation failed");
        report.deferred += 1;
      }
    }
    return report;
  }
  async run(signal: AbortSignal, options: { tenantId?: string; pollMs?: number; limit?: number } = {}) {
    const pollMs = options.pollMs ?? 1_000;
    if (!Number.isSafeInteger(pollMs) || pollMs < 100 || pollMs > 60_000) throw new Error("StreamWeaver reply poll interval is invalid");
    while (!signal.aborted) { await this.runOnce(options.tenantId, options.limit); await pause(pollMs, signal); }
  }
  private owns(reply: StreamWeaverPersonaReplyV1, job: ExecutionJobV1) {
    return job.tenantId === reply.tenantId && job.id === reply.jobId && job.ownerAppId === "stellar-core" && job.capabilityId === "stellar-core.ai-chat.v1" && job.requestedByType === "service" && job.requestedById === this.requesterAppId && job.input.callerAppId === this.requesterAppId;
  }
  private defer(reply: StreamWeaverPersonaReplyV1, error?: string) { this.store.deferReply(reply.deliveryId, new Date(Date.parse(this.now()) + this.retryDelayMs).toISOString(), error); }
}

export class StreamWeaverChatGatewayConsumer {
  readonly id = "streamweaver.persona" as const;
  constructor(private readonly summons: SqliteStreamWeaverSummonStore, private readonly configs: StreamWeaverPersonaConfigSourceV1, private readonly personas: StreamWeaverPersonaRuntimeV1, private readonly egress: StreamWeaverChatEgressV1, private readonly priorMessageGate?: StreamWeaverPersonaMessageGateV1,private readonly research?:StreamWeaverResearchConversation) {}
  accepts(message: NormalizedChatMessageV1): boolean { return !message.actor.isBot && !this.priorMessageGate?.willHandle(message); }
  async deliver(delivery: NormalizedChatDeliveryV1): Promise<void> {
    const config = await this.configs.get(delivery.message.tenantId);
    if (!config) return;
    const active = this.summons.get(config.tenantId, delivery.message.provider, delivery.message.channelId, config.personaId);
    const blacklist = this.summons.getBlacklist(config.tenantId, delivery.message.provider, delivery.message.channelId, config.personaId);
    const message=delivery.message,userId=message.actor.canonicalUserId??"provider:"+message.provider+":"+message.actor.providerUserId;
    const following=(this.research?.pending(message.tenantId,message.provider,message.channelId,userId)||this.research?.resumable(message.tenantId,message.provider,message.channelId,userId,"streamweaver-persona:"+delivery.deliveryId))&&!addressed(message.text,config.aliases);
    const route = planStreamWeaverPersonaRoute(following?{...delivery,message:{...message,text:config.aliases[0]+" "+message.text}}:delivery, config, active?.expiresAt, { blacklistedBy: blacklist?.byRole });
    if (route.kind === "ignored") return;
    if (route.kind === "leave" || route.kind === "unblacklist") {
      const changed = route.kind === "leave"
        ? this.summons.blacklist({ tenantId: config.tenantId, provider: message.provider, channelId: message.channelId, personaId: config.personaId, byRole: route.by, byUserId: route.userId, createdAt: message.occurredAt })
        : this.summons.unblacklist(config.tenantId, message.provider, message.channelId, config.personaId);
      if (changed) await this.egress.send({ schemaVersion: 1, tenantId: message.tenantId, provider: message.provider, connectionId: message.connectionId, channelId: message.channelId, text: route.kind === "leave" ? config.displayName + " is leaving this channel and will ignore it until told otherwise." : config.displayName + " may be summoned in this channel again.", idempotencyKey: "streamweaver-" + route.kind + ":" + delivery.deliveryId, replyToMessageId: message.messageId });
      return;
    }
    if (route.openSummonUntil) this.summons.open({ tenantId: config.tenantId, provider: delivery.message.provider, channelId: delivery.message.channelId, personaId: config.personaId, openedByUserId: route.invocation.userId, expiresAt: route.openSummonUntil });
    const result = await this.personas.invoke(route.invocation);
    if(result.status==="reply"){await this.egress.send({schemaVersion:1,tenantId:delivery.message.tenantId,provider:delivery.message.provider,connectionId:delivery.message.connectionId,channelId:delivery.message.channelId,text:result.text,idempotencyKey:"streamweaver-research-prompt:"+delivery.deliveryId,replyToMessageId:delivery.message.messageId});return;}
    if (result.status === "accepted") {
      this.summons.enqueueReply({ schemaVersion: 1, tenantId: delivery.message.tenantId, deliveryId: delivery.deliveryId, jobId: result.jobId, displayName: config.displayName, provider: delivery.message.provider, connectionId: delivery.message.connectionId, channelId: delivery.message.channelId, replyToMessageId: delivery.message.messageId, createdAt: delivery.message.occurredAt });
      return;
    }
    await this.egress.send({ schemaVersion: 1, tenantId: delivery.message.tenantId, provider: delivery.message.provider, connectionId: delivery.message.connectionId, channelId: delivery.message.channelId, text: config.displayName + " is unavailable: " + result.reason, idempotencyKey: "streamweaver-unavailable:" + delivery.deliveryId, replyToMessageId: delivery.message.messageId });
  }
}

export function planStreamWeaverPersonaRoute(delivery: NormalizedChatDeliveryV1, config: StreamWeaverPersonaConfigV1, activeSummonExpiresAt?: string, state: { blacklistedBy?: StreamWeaverSummonAuthorityV1 | undefined } = {}): StreamWeaverPersonaRouteV1 {
  assertConfig(config);
  const message = delivery.message;
  if (message.actor.isBot) return { kind: "ignored", reason: "bot" };
  // Trigger rules (MT 2026-12-22, corrected same day; donor pattern
  // reaffirmed by MT 2026-12-27). aliases[0] is the bot NAME; the rest
  // are extra aliases, capped at 3, owner/admin only outside the home
  // stream. Home stream / home server / DM use MT's donor pattern
  // "(?i).*@?athena.*" (with the configured name in place of "athena"):
  // case-insensitive, an optional @, and the name anywhere in the
  // message with NO word boundaries — beginning, middle, end, or
  // inside surrounding characters ("isn't that right Athena?").
  // Cross-stream Twitch is the strict one: casual
  // name/alias NEVER summons — only the full @botaccount mention or a
  // reply to the bot, and only from the bot owner or that stream's
  // streamer; inside the 10-minute summon window the name must be up
  // front. Each window interaction refreshes it, then the bot leaves.
  // (!ignore @botname is a later command suppressing name/alias for
  // that user; full @account and reply always still work.)
  const name = (config.displayName || config.aliases[0] || "").toLowerCase();
  const aliases = config.aliases.slice(1, 4).map((a) => a.toLowerCase());
  const accountNames = [...(config.botAccountNames ?? []),
    ...config.aliases.filter((a) => /[0-9_]/.test(a))].map((a) => a.toLowerCase().replace(/^@/, ""));
  const owner = message.actor.canonicalUserId === config.ownerCanonicalUserId;
  const streamer = message.actor.roles.includes("broadcaster");
  const admin = owner || message.actor.roles.includes("moderator");
  const home = config.homeChannelIds.includes(message.channelId);
  const now = Date.parse(message.occurredAt);
  const active = Boolean(activeSummonExpiresAt && Number.isFinite(Date.parse(activeSummonExpiresAt)) && Date.parse(activeSummonExpiresAt) > now);
  const fullMention = accountNames.some((a) => mentioned(message.text, [a]));
  const replyToBot = Boolean(message.replyTo?.authorUsername
    && [...accountNames, name, ...aliases].includes(message.replyTo.authorUsername.toLowerCase().replace(/^@/, "")));
  const nameAddressed = addressed(message.text, [name, ...config.aliases.slice(0, 1)], home);
  const aliasAddressed = aliases.length > 0 && addressed(message.text, aliases, home);
  const summon = fullMention || replyToBot;
  const authority: StreamWeaverSummonAuthorityV1 | undefined = owner ? "owner" : streamer ? "streamer" : undefined;
  const userId = message.actor.canonicalUserId ?? "provider:" + message.provider + ":" + message.actor.providerUserId;
  const leave = channelCommand(message.text, [...accountNames, name, ...aliases], ["leave", "go away", "get out"], replyToBot);
  const unblacklist = channelCommand(message.text, [...accountNames, name, ...aliases], ["unblacklist", "come back", "you can come back"], replyToBot);
  if (leave || unblacklist) {
    if (home || !authority) return { kind: "ignored", reason: "not-addressed" };
    if (leave) return { kind: "leave", by: authority, userId };
    // Only the authority who set the blacklist lifts it: a streamer-set
    // blacklist is the streamer's call, an owner-set one is the owner's.
    // Someone who is both may lift either.
    const mayLift = state.blacklistedBy !== undefined && ((state.blacklistedBy === "owner" && owner) || (state.blacklistedBy === "streamer" && streamer));
    return mayLift ? { kind: "unblacklist", by: authority, userId } : { kind: "ignored", reason: state.blacklistedBy ? "blacklisted" : "not-addressed" };
  }
  if (!home && state.blacklistedBy) return { kind: "ignored", reason: "blacklisted" };
  let invoke = false;
  if (home) invoke = summon || nameAddressed || aliasAddressed;
  else if (active) invoke = summon || nameAddressed || (aliasAddressed && admin);
  else if (summon && (owner || streamer)) invoke = true;
  if (!invoke) {
    return { kind: "ignored", reason: !home && !active && (nameAddressed || aliasAddressed || summon)
      ? "outside-summon-window" : "not-addressed" };
  }
  // Sisters (MT 2026-12-22): Athena/Stella share one central
  // storage; interest handoff + busy takeover may switch who
  // answers, with royal-We / light-jab sister instructions.
  const sisterDecision=isSisterName(config.displayName)
    ? decideSister(config.displayName, message.text, config.displayName==="Athena"?{athenaInterests:config.interests}:{stellaInterests:config.interests})
    : undefined;
  const answeringName:SisterName=sisterDecision?.persona??(config.displayName as SisterName);
  const presentation:CommunityAssistantPresentationInputV1={personaId:config.personaId,displayName:answeringName,instructions:sisterDecision?config.instructions+"\n"+sisterInstructions(answeringName,"public",sisterDecision,config.displayName==="Athena"?{athenaInterests:config.interests}:{stellaInterests:config.interests}):config.instructions,memoryPolicy:config.memoryPolicy};
  const invocation: StreamWeaverPersonaInvocationV1 = { schemaVersion: 1, tenantId: config.tenantId, personaId: config.personaId, userId, message: stripAddress(message.text, [...accountNames, ...config.aliases]), surface: "stream", provider: message.provider, channelId: message.channelId, conversationId: "streamweaver:" + config.personaId + ":chat:" + message.provider + ":" + message.channelId, idempotencyKey: "streamweaver-persona:" + delivery.deliveryId, occurredAt: message.occurredAt, presentation };
  const openSummonUntil = !home ? new Date(now + 10 * 60 * 1000).toISOString() : undefined;
  return { kind: "invoke", invocation, ...(openSummonUntil ? { openSummonUntil } : {}) };
}
/** "@botaccount leave", "!leave @botaccount", or a reply to the bot
 *  saying "leave" (same shapes for unblacklist / come back). */
function channelCommand(text: string, names: string[], verbs: string[], replyToBot: boolean): boolean {
  const value = text.trim().toLowerCase();
  const verb = "(?:" + verbs.map(escapeRegex).join("|") + ")";
  const tail = "(?:\\s+(?:please|now|thanks))?\\s*[.!]*$";
  if (replyToBot && new RegExp("^!?" + verb + tail, "i").test(value)) return true;
  return names.some((n) => {
    const name = escapeRegex(n);
    return new RegExp("^!?" + verb + "\\s+@?" + name + tail, "i").test(value)
      || new RegExp("^@?" + name + "[,!:;\\s]+!?" + verb + tail, "i").test(value);
  });
}
function mentioned(text: string, aliases: string[]): boolean { return aliases.some((alias) => new RegExp("(^|\\s)@" + escapeRegex(alias) + "(?:\\b|$)", "i").test(text)); }
function addressed(text: string, aliases: string[], anywhere = true): boolean { return aliases.some((alias) => anywhere
  // MT's donor trigger, verbatim in shape: "(?i).*@?<name>.*" — the
  // name as a plain substring, case-insensitive, optional @, no word
  // boundaries, so natural chat phrasing always reaches the bot.
  ? new RegExp(".*@?" + escapeRegex(alias) + ".*", "i").test(text)
  : new RegExp("^(?:hey\\s+|yo\\s+|hi\\s+|hello\\s+)?[!@]?" + escapeRegex(alias) + "(?:[^a-z0-9_]|$)", "i").test(text.trim())); }
function stripAddress(text: string, aliases: string[]): string { let value = text.trim(); for (const alias of aliases) value = value.replace(new RegExp("^(?:hey\\s+)?[!@]?" + escapeRegex(alias) + "[,!:;\\s-]*", "i"), ""); return value.trim() || text.trim(); }
function escapeRegex(value: string): string { return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }
function assertConfig(config: StreamWeaverPersonaConfigV1): void { if (config.schemaVersion !== 1 || !config.tenantId || !config.personaId || !config.displayName || !config.ownerCanonicalUserId || !config.aliases.length || !Number.isSafeInteger(config.summonWindowMs) || config.summonWindowMs < 1 || !config.instructions.trim() || !["off","conversation"].includes(config.memoryPolicy)) throw new Error("StreamWeaver persona config is invalid"); }
type ReplyRow = { body: string; state: StreamWeaverPersonaReplyV1["state"]; attempts: number | bigint; availableAt: string; lastError?: string | null; providerMessageId?: string | null; completedAt?: string | null };
function hydrateReply(row: ReplyRow): StreamWeaverPersonaReplyV1 { const body = replyBody(JSON.parse(row.body) as StreamWeaverPersonaReplyV1); return { ...body, state: row.state, attempts: Number(row.attempts), availableAt: timestamp(row.availableAt, "availableAt"), ...(row.lastError ? { lastError: row.lastError } : {}), ...(row.providerMessageId ? { providerMessageId: row.providerMessageId } : {}), ...(row.completedAt ? { completedAt: timestamp(row.completedAt, "completedAt") } : {}) }; }
function replyBody(input: Omit<StreamWeaverPersonaReplyV1, "state" | "attempts" | "availableAt"> | StreamWeaverPersonaReplyV1) { return { schemaVersion: 1 as const, tenantId: required(input.tenantId, "tenantId"), deliveryId: required(input.deliveryId, "deliveryId"), jobId: required(input.jobId, "jobId"), displayName: label(input.displayName, "displayName"), provider: input.provider, connectionId: required(input.connectionId, "connectionId"), channelId: required(input.channelId, "channelId"), replyToMessageId: required(input.replyToMessageId, "replyToMessageId"), createdAt: timestamp(input.createdAt, "createdAt") }; }
const AVATAR_GESTURE_HINTS = "Answer factual questions fact-first, accurately, and plainly while keeping your established voice only as a light presentation layer. Do not invent census figures, current population, live status, dates, statistics, quotes, or other real-world facts as fictional lore. For live or private SpaceMountain/Apollo facts, use only verified data supplied in the conversation or connected runtime context; if unavailable, say you cannot verify it and explain what source is needed. Never substitute character backstory or roleplay for a factual answer. Optionally append one final avatar tag when it fits naturally: [wave_gesture], [blow_kiss_gesture], [spin_gesture], [playful_tilt_gesture], [laugh_gesture], [happy_gesture], [dance_gesture], [look_gesture], or [applaud_gesture]. Use sparingly; never include a tag mid-reply.";
const AVATAR_GESTURES = new Set(["wave_gesture","blow_kiss_gesture","spin_gesture","playful_tilt_gesture","laugh_gesture","happy_gesture","dance_gesture","look_gesture","applaud_gesture"]);
function presentationWithGestureHints(presentation: CommunityAssistantPresentationInputV1): CommunityAssistantPresentationInputV1 {
  if (presentation.instructions.length > 3_500) return presentation;
  return { ...presentation, instructions: presentation.instructions + "\n\n" + AVATAR_GESTURE_HINTS };
}
function terminalReply(reply: StreamWeaverPersonaReplyV1, job: ExecutionJobV1): { text: string; gesture?: string } {
  if (job.state === "succeeded") {
    const text = typeof job.result?.text === "string" ? job.result.text.trim() : "";
    if (job.result?.kind !== "stellar-chat-result.v1" || !text) return { text: `${reply.displayName} could not deliver a valid response.` };
    const match = text.match(/\[([a-z_]+_gesture)\]\s*$/i);
    const gesture = match?.[1]?.toLowerCase();
    if (gesture && AVATAR_GESTURES.has(gesture)) {
      const clean = text.slice(0, match!.index).trim();
      return { text: (clean || `${reply.displayName} is here.`).slice(0, 8_000), gesture };
    }
    return { text: text.slice(0, 8_000) };
  }
  if (job.state === "cancelled") return { text: `${reply.displayName}'s response was cancelled.` };
  if (job.state === "dead-letter") return { text: `${reply.displayName} could not complete that request after retries.` };
  return { text: `${reply.displayName} could not complete that request.` };
}
function required(value: string, name: string) { if (!value || value.trim() !== value || value.length > 500 || !/^[A-Za-z0-9._:@/-]+$/.test(value)) throw new Error(`${name} is invalid`); return value; }
function label(value: string, name: string) { const normalized = value.trim(); if (!normalized || normalized.length > 120 || /[\r\n]/.test(normalized)) throw new Error(`${name} is invalid`); return normalized; }
function timestamp(value: string, name: string) { const parsed = Date.parse(value); if (!Number.isFinite(parsed)) throw new Error(`${name} is invalid`); return new Date(parsed).toISOString(); }
function safeError(value: string) { return value.replace(/\bBearer\s+\S+/gi, "Bearer [REDACTED]").replace(/((?:token|secret|password|authorization)\s*[:=]\s*)\S+/gi, "$1[REDACTED]").replace(/[\r\n]+/g, " ").slice(0, 1_000); }
function pause(ms: number, signal: AbortSignal) { return new Promise<void>((resolve) => { if (signal.aborted) return resolve(); const timer = setTimeout(resolve, ms); signal.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true }); }); }
