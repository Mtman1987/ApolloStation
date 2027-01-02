import { YouTubeLiveChatDriver } from "./youtube-driver.js";
import type { OutboundChatMessageV1 } from "@spmt/contracts";
import type { NebulaDiscordDashboardPublishV1, NebulaDiscordDashboardResultV1 } from "@spmt/nebula-arcade";
import type { ChatProviderSenderV1, ProviderChatEnvelopeV1 } from "./index.js";
import { SHARED_DISCORD_CONNECTION_ID, type ProviderConnectionConfigV1, type ProviderConnectionDriverV1, type ProviderConnectionHandleV1 } from "./connection-supervisor.js";

export const TWITCH_IRC_WEBSOCKET_URL = "wss://irc-ws.chat.twitch.tv:443";
export const DISCORD_GATEWAY_URL = "wss://gateway.discord.gg/?v=10&encoding=json";
export const DISCORD_API_ORIGIN = "https://discord.com/api/v10";
export const KICK_PUSHER_APP_KEY = "32cbd69e4b950bf97679";
export const KICK_PUSHER_CLUSTER = "us2";
export const KICK_PUSHER_WEBSOCKET_URL = `wss://ws-${KICK_PUSHER_CLUSTER}.pusher.com/app/${KICK_PUSHER_APP_KEY}?protocol=7&client=js&version=8.4.0&flash=false`;
export const KICK_CHAT_API_URL = "https://api.kick.com/public/v1/chat";

export interface ChatWebSocketEventLike { data?: unknown; code?: number; reason?: string; }
export interface ChatWebSocketLike { readonly readyState: number; send(data: string): void; close(code?: number, reason?: string): void; addEventListener(type: "open" | "message" | "close" | "error", listener: (event: ChatWebSocketEventLike) => void): void; }
export type ChatWebSocketFactory = (url: string) => ChatWebSocketLike;
export interface ProviderHttpResponseLike { readonly ok: boolean; readonly status: number; json(): Promise<unknown>; text(): Promise<string>; }
export type ProviderFetchLike = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => Promise<ProviderHttpResponseLike>;
export interface ProviderDriverDependencies { websocketFactory?: ChatWebSocketFactory; fetch?: ProviderFetchLike; handshakeTimeoutMs?: number; now?: () => Date; }
interface ActiveConnection { connection: ProviderConnectionConfigV1; socket: ChatWebSocketLike; accessToken: string; grantMetadata: Record<string, string>; channelBindings?: Map<string, string>; }
type DriverOpenInput = Parameters<ProviderConnectionDriverV1["open"]>[0];

export class TwitchIrcProviderDriver implements ProviderConnectionDriverV1, ChatProviderSenderV1 {
  readonly provider = "twitch" as const;
  private readonly active = new Map<string, ActiveConnection>();
  private readonly desiredChannels = new Map<string, Map<string, string>>();
  private readonly websocketFactory: ChatWebSocketFactory;
  private readonly timeoutMs: number;
  private readonly now: () => Date;
  constructor(deps: ProviderDriverDependencies = {}) { this.websocketFactory = deps.websocketFactory ?? defaultWebSocketFactory; this.timeoutMs = timeout(deps.handshakeTimeoutMs); this.now = deps.now ?? (() => new Date()); }

  /** Update the channels watched by one authenticated bot session. Each channel keeps
   * its own logical connection id for Nebula routing, while all IRC traffic shares
   * the single authenticated socket owned by the anchor connection. */
  setChannels(tenantId: string, anchorConnectionId: string, channels: Array<{ connectionId: string; channelId: string }>): Array<{ connectionId: string; channelId: string }> {
    const key = `${tenantId}:twitch:${anchorConnectionId}`;
    const active = this.active.get(key);
    const currentBindings = active?.channelBindings ?? new Map<string, string>();
    const wanted = new Map<string, string>();
    for (const item of channels) {
      const channelId = twitchChannel(item.channelId);
      if (!item.connectionId || item.connectionId.length > 300) continue;
      wanted.set(channelId, item.connectionId);
    }
    const anchorChannel = active ? twitchChannel(active.connection.channelId) : undefined;
    if (anchorChannel) wanted.set(anchorChannel, active!.connection.connectionId);
    this.desiredChannels.set(key, wanted);
    if (!active || active.socket.readyState !== 1) return [...wanted.entries()].map(([channelId, connectionId]) => ({ connectionId, channelId }));
    for (const channelId of currentBindings.keys()) {
      if (!wanted.has(channelId)) active.socket.send(`PART #${channelId}\r\n`);
    }
    for (const channelId of wanted.keys()) {
      if (!currentBindings.has(channelId)) active.socket.send(`JOIN #${channelId}\r\n`);
    }
    active.channelBindings = wanted;
    return [...wanted.entries()].map(([channelId, connectionId]) => ({ connectionId, channelId }));
  }

  async open(input: DriverOpenInput): Promise<ProviderConnectionHandleV1> {
    const socket = this.websocketFactory(TWITCH_IRC_WEBSOCKET_URL), key = connectionKey(input.connection), channel = twitchChannel(input.connection.channelId), username = metadata(input.grantMetadata.username ?? input.connection.providerAccountId, "Twitch username").toLowerCase();
    let intentional = false, settled = false;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => finish(new Error("Twitch IRC handshake timed out")), this.timeoutMs);
      const finish = (error?: Error) => { if (settled) return; settled = true; clearTimeout(timer); error ? reject(error) : resolve(); };
      socket.addEventListener("open", () => { socket.send("CAP REQ :twitch.tv/tags twitch.tv/commands twitch.tv/membership\r\n"); socket.send(`PASS oauth:${oauth(input.accessToken)}\r\n`); socket.send(`NICK ${username}\r\n`); socket.send(`JOIN #${channel}\r\n`); });
      socket.addEventListener("message", (event) => { for (const line of socketText(event.data).split(/\r?\n/).filter(Boolean)) { if (line.startsWith("PING")) { socket.send(line.replace(/^PING/, "PONG") + "\r\n"); continue; } if (/ NOTICE [^ ]+ :.*(?:authentication failed|improperly formatted auth|login unsuccessful)/i.test(line)) { finish(new Error("Twitch authorization rejected")); return; } if (/ (?:001|GLOBALUSERSTATE) /.test(` ${line} `) || line.includes(" GLOBALUSERSTATE ")) finish(); const envelope = parseTwitch(line, input.connection, this.now()); if (envelope) { const channelKey = twitchChannel(envelope.channelId); const binding = this.active.get(key)?.channelBindings?.get(channelKey); if (binding) envelope.connectionId = binding; input.onCursor(envelope.messageId); void Promise.resolve(input.onEnvelope(envelope)).catch(() => undefined); } } });
      socket.addEventListener("error", () => finish(new Error("Twitch IRC transport failed during handshake")));
      socket.addEventListener("close", (event) => { this.active.delete(key); if (!settled) finish(new Error("Twitch IRC closed during handshake")); if (!intentional && settled) input.onDisconnect({ kind: event.code === 1008 || event.code === 4001 ? "authentication" : "transport", reason: closeReason("Twitch IRC", event) }); });
    });
    this.active.set(key, { connection: input.connection, socket, accessToken: input.accessToken, grantMetadata: input.grantMetadata, channelBindings: new Map([[channel, input.connection.connectionId]]) });
    const pending = this.desiredChannels.get(key);
    if (pending) this.setChannels(input.connection.tenantId, input.connection.connectionId, [...pending.entries()].map(([channelId, connectionId]) => ({ channelId, connectionId })));
    return { close: () => { intentional = true; this.active.delete(key); safeClose(socket); } };
  }

  async send(message: OutboundChatMessageV1): Promise<{ providerMessageId: string }> {
    const targetChannel = twitchChannel(message.channelId);
    const active = [...this.active.values()].find(item => item.connection.tenantId === message.tenantId && item.channelBindings?.has(targetChannel) && item.socket.readyState === 1);
    if (!active) throw new Error(`Twitch shared bot session is not watching #${targetChannel}`);
    const reply = message.replyToMessageId ? `@reply-parent-msg-id=${message.replyToMessageId} ` : "";
    active.socket.send(`${reply}PRIVMSG #${targetChannel} :${chatText(message.text)}\r\n`);
    return { providerMessageId: `twitch:${message.idempotencyKey}` };
  }
}
export class DiscordGatewayProviderDriver implements ProviderConnectionDriverV1, ChatProviderSenderV1 {
  readonly provider = "discord" as const;
  private readonly active = new Map<string, ActiveConnection>();
  private readonly webhooks = new Map<string, { id: string; token: string; name: string }>();
  /** Last presence payload per connection, re-sent after READY/RESUMED
   * so a reconnect does not silently drop the bot's presence. */
  private readonly presenceByKey = new Map<string, string>();
  private readonly presenceSentAt = new Map<string, number>();
  private readonly websocketFactory: ChatWebSocketFactory;
  private readonly fetchImpl: ProviderFetchLike;
  private readonly timeoutMs: number;
  private readonly now: () => Date;
  constructor(deps: ProviderDriverDependencies = {}) { this.websocketFactory = deps.websocketFactory ?? defaultWebSocketFactory; this.fetchImpl = deps.fetch ?? defaultFetch; this.timeoutMs = timeout(deps.handshakeTimeoutMs); this.now = deps.now ?? (() => new Date()); }
  async open(input: DriverOpenInput): Promise<ProviderConnectionHandleV1> {
    const resume = decodeDiscordCursor(input.resumeCursor), socket = this.websocketFactory(resume?.resumeGatewayUrl ? `${stripQuery(resume.resumeGatewayUrl)}/?v=10&encoding=json` : DISCORD_GATEWAY_URL), key = connectionKey(input.connection);
    let intentional = false, settled = false, disconnected = false, heartbeat: ReturnType<typeof setInterval> | undefined, sequence: number | null = resume?.seq ?? null, sessionId = resume?.sessionId, resumeGatewayUrl = resume?.resumeGatewayUrl;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => finish(new Error("Discord Gateway handshake timed out")), this.timeoutMs);
      const finish = (error?: Error) => { if (settled) return; settled = true; clearTimeout(timer); error ? reject(error) : resolve(); };
      socket.addEventListener("message", (event) => { if (disconnected) return; const p = json(socketText(event.data)); if (!p) return; const op = numberValue(p.op), seq = numberValue(p.s); if (seq !== undefined) sequence = seq; if (op === 10) { const hello = record(p.d), interval = numberValue(hello?.heartbeat_interval) ?? 45_000; if (heartbeat) clearInterval(heartbeat); heartbeat = setInterval(() => socket.send(JSON.stringify({ op: 1, d: sequence })), Math.max(1_000, interval)); socket.send(JSON.stringify(resume?.sessionId && resume.seq !== undefined ? { op: 6, d: { token: input.accessToken, session_id: resume.sessionId, seq: resume.seq } } : { op: 2, d: { token: input.accessToken, intents: 37_377, properties: { os: "linux", browser: "spmt-chat-gateway", device: "spmt-chat-gateway" } } })); return; } if (op === 1) { socket.send(JSON.stringify({ op: 1, d: sequence })); return; } if (op === 7 || op === 9) {
        // Reconnect (7) keeps the resume cursor; invalid session (9) must
        // clear it or every retry resumes the dead session and loops.
        // Either way this socket is finished: stop its heartbeat, close it,
        // and ignore anything else it emits so it cannot ingest beside the
        // replacement connection the supervisor opens after onDisconnect.
        disconnected = true; intentional = true;
        if (heartbeat) clearInterval(heartbeat);
        this.active.delete(key);
        if (op === 9) { sessionId = undefined; sequence = null; resumeGatewayUrl = undefined; input.onCursor(""); }
        safeClose(socket);
        if (!settled) finish(new Error(op === 7 ? "Discord requested reconnect during handshake" : "Discord session became invalid during handshake"));
        input.onDisconnect({ kind: "transport", reason: op === 7 ? "Discord requested reconnect" : "Discord session became invalid" });
        return;
      } if (op !== 0) return; const type = stringValue(p.t); if (type === "READY") { const ready = record(p.d); sessionId = stringValue(ready?.session_id) ?? sessionId; resumeGatewayUrl = stringValue(ready?.resume_gateway_url) ?? resumeGatewayUrl; saveCursor(); const savedPresence = this.presenceByKey.get(key); if (savedPresence) socket.send(savedPresence); finish(); return; } if (type === "RESUMED") { const savedPresence = this.presenceByKey.get(key); if (savedPresence) socket.send(savedPresence); finish(); return; } saveCursor(); if(type&&["MESSAGE_UPDATE","MESSAGE_DELETE","MESSAGE_DELETE_BULK"].includes(type)){for(const mutation of parseDiscordMutations(type,p.d,input.connection))void Promise.resolve(input.onMutation?.(mutation)).catch(()=>undefined);} if (type === "MESSAGE_CREATE") { const envelope = parseDiscordChatEnvelope(p.d, input.connection); if (envelope) void Promise.resolve(input.onEnvelope(envelope)).catch(() => undefined); } function saveCursor() { if (sessionId && sequence !== null) input.onCursor(encodeDiscordCursor({ sessionId, seq: sequence, ...(resumeGatewayUrl ? { resumeGatewayUrl } : {}) })); } });
      socket.addEventListener("error", () => finish(new Error("Discord Gateway transport failed during handshake")));
      socket.addEventListener("close", (event) => { if (heartbeat) clearInterval(heartbeat); this.active.delete(key); if (!settled) finish(new Error("Discord Gateway closed during handshake")); if (!intentional && settled) input.onDisconnect({ kind: [4003,4004,4013,4014].includes(event.code ?? 0) ? "authentication" : "transport", reason: closeReason("Discord Gateway", event) }); });
    });
    this.active.set(key, { connection: input.connection, socket, accessToken: input.accessToken, grantMetadata: input.grantMetadata });
    return { close: () => { intentional = true; if (heartbeat) clearInterval(heartbeat); this.active.delete(key); safeClose(socket); } };
  }
  async send(message: OutboundChatMessageV1): Promise<{ providerMessageId: string }> { const active = this.active.get(connectionKey(message)); if (!active) throw new Error("Discord chat connection is unavailable"); const body: Record<string, unknown> = { content: chatText(message.text), nonce: message.idempotencyKey, enforce_nonce: true }; if (message.replyToMessageId) body.message_reference = { message_id: message.replyToMessageId, channel_id: message.channelId, fail_if_not_exists: false }; const response = await this.fetchImpl(`${DISCORD_API_ORIGIN}/channels/${encodeURIComponent(message.channelId)}/messages`, { method: "POST", headers: { Authorization: `Bot ${active.accessToken}`, "Content-Type": "application/json" }, body: JSON.stringify(body) }); if (!response.ok) throw new Error(`Discord chat send failed with status ${response.status}`); const id = stringValue(record(await response.json())?.id); if (!id) throw new Error("Discord chat send returned no message id"); return { providerMessageId: id }; }

  /**
   * Keeps one app-owned dashboard message current. The connected Discord grant
   * stays inside Chat Gateway; Nebula supplies only presentation and identity.
   */
  async upsertDiscordDashboard(message: NebulaDiscordDashboardPublishV1): Promise<NebulaDiscordDashboardResultV1> {
    if (message.schemaVersion !== 1 || !/^\d{5,30}$/.test(message.channelId) || (message.threadId !== undefined && !/^\d{5,30}$/.test(message.threadId))) throw new Error("Nebula Discord dashboard target is invalid");
    const active = this.active.get(connectionKey({ tenantId: message.tenantId, provider: "discord", connectionId: message.connectionId }));
    if (!active || !discordTargetAllowed(active, message.channelId)) throw new Error("Discord dashboard connection is unavailable");
    const targetChannelId = message.threadId ?? message.channelId;
    if (message.threadId) await this.assertForumThreadTarget(active, message.channelId, message.threadId);
    const threadQuery = message.threadId ? `?thread_id=${encodeURIComponent(message.threadId)}` : "";
    const webhookName = cleanDiscordWebhookName(message.webhookName);
    const avatarUrl = message.avatarUrl ? cleanHttpsUrl(message.avatarUrl, "Discord dashboard avatar") : undefined;
    const prior = message.previousMessageId && /^\d{5,30}$/.test(message.previousMessageId) ? message.previousMessageId : undefined;
    if (prior && (message.previousTransport === "webhook" || message.previousTransport === undefined)) {
      const webhook = await this.getOrCreateWebhook(active, webhookName, message.channelId).catch(() => undefined);
      if (webhook) {
        const response = await this.fetchImpl(`${DISCORD_API_ORIGIN}/webhooks/${webhook.id}/${webhook.token}/messages/${prior}${threadQuery}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: webhookName, ...(avatarUrl ? { avatar_url: avatarUrl } : {}), ...message.payload }) });
        if (response.ok) return { providerMessageId: prior, transport: "webhook" };
        if (response.status !== 404) throw new Error(`Discord message update failed (${response.status})`);
      }
    }
    if (prior && (message.previousTransport === "bot" || message.previousTransport === undefined)) {
      const response = await this.fetchImpl(`${DISCORD_API_ORIGIN}/channels/${targetChannelId}/messages/${prior}`, { method: "PATCH", headers: { Authorization: `Bot ${active.accessToken}`, "Content-Type": "application/json" }, body: JSON.stringify(message.payload) });
      if (response.ok) return { providerMessageId: prior, transport: "bot" };
      if (response.status !== 404) throw new Error(`Discord message update failed (${response.status})`);
    }
    const webhook = await this.getOrCreateWebhook(active, webhookName, message.channelId).catch(() => undefined);
    if (webhook) {
      const response = await this.fetchImpl(`${DISCORD_API_ORIGIN}/webhooks/${webhook.id}/${webhook.token}?wait=true${message.threadId ? `&thread_id=${encodeURIComponent(message.threadId)}` : ""}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: webhookName, ...(avatarUrl ? { avatar_url: avatarUrl } : {}), ...message.payload }) });
      if (response.ok) {
        const id = scalarString(record(await response.json())?.id);
        if (id) return { providerMessageId: id, transport: "webhook" };
      } else await response.text().catch(() => "");
    }
    const fallback = await this.fetchImpl(`${DISCORD_API_ORIGIN}/channels/${targetChannelId}/messages`, { method: "POST", headers: { Authorization: `Bot ${active.accessToken}`, "Content-Type": "application/json" }, body: JSON.stringify(message.payload) });
    if (!fallback.ok) throw new Error(`Discord dashboard send failed with status ${fallback.status}`);
    const id = scalarString(record(await fallback.json())?.id);
    if (!id) throw new Error("Discord dashboard send returned no message id");
    return { providerMessageId: id, transport: "bot" };
  }

  /**
   * Updates the bot's presence on the live gateway socket (opcode 3;
   * Discord has no REST presence road). The payload is remembered per
   * connection and re-sent after READY/RESUMED, matching the donor's
   * discord.js setPresence surviving reconnects. Discord allows 5
   * presence updates per 20 seconds, so a faster repeat fails plainly
   * instead of being silently dropped by the gateway.
   */
  async updateDiscordPresence(input: { tenantId: string; connectionId: string; status: string; activityName?: string; activityType?: number }): Promise<void> {
    if (!["online", "idle", "dnd", "invisible"].includes(input.status)) throw new Error("Discord presence status must be online, idle, dnd, or invisible.");
    const activityName = input.activityName?.trim();
    const activityType = input.activityType ?? 0;
    if (activityName && (!Number.isInteger(activityType) || activityType < 0 || activityType > 5 || activityType === 4)) throw new Error("Discord presence activity type is not a bot activity type.");
    const key = connectionKey({ ...input, provider: "discord" });
    const active = this.active.get(key);
    if (!active || active.socket.readyState !== 1) throw new Error("Discord gateway connection is unavailable, so presence was not updated.");
    const nowMs = this.now().getTime();
    const lastSent = this.presenceSentAt.get(key);
    if (lastSent !== undefined && nowMs - lastSent < 4_000) throw new Error("Discord presence updates are rate limited to 5 per 20 seconds; wait a few seconds and retry.");
    const payload = JSON.stringify({ op: 3, d: { since: input.status === "idle" ? nowMs : null, activities: activityName ? [{ name: activityName, type: activityType }] : [], status: input.status, afk: input.status === "idle" } });
    active.socket.send(payload);
    this.presenceByKey.set(key, payload);
    this.presenceSentAt.set(key, nowMs);
  }

  async createDiscordForumThread(input:{tenantId:string;connectionId:string;channelId:string;name:string;content:string;idempotencyMarker?:string}):Promise<{threadId:string;messageId:string}>{
    if(!/^[0-9]{5,30}$/.test(input.channelId))throw new Error("Discord forum parent channel is invalid");
    const active=this.active.get(connectionKey({...input,provider:"discord"}));
    if(!active||!discordTargetAllowed(active,input.channelId))throw new Error("Discord forum connection is unavailable");
    const parentResponse=await this.fetchImpl(DISCORD_API_ORIGIN+"/channels/"+encodeURIComponent(input.channelId),{method:"GET",headers:{Authorization:"Bot "+active.accessToken}});
    if(!parentResponse.ok)throw new Error("Discord forum parent lookup failed ("+parentResponse.status+")");
    const parent=record(await parentResponse.json());
    if(![15,16].includes(numberValue(parent?.type)??-1))throw new Error("Configured destination is not a Discord forum or media channel");
    const name=String(input.name??"").trim().slice(0,100),content=String(input.content??"").trim().slice(0,1900);
    if(!name||!content)throw new Error("Discord forum thread name and starter content are required");
    const marker=input.idempotencyMarker?.trim();
    if(marker){
      const token=marker.startsWith("||SPMT egress key: ")&&marker.endsWith("||")?marker.slice(19,-2):"";
      if(!/^[a-f0-9]{24}$/.test(token)||!content.includes(marker))throw new Error("Discord forum idempotency marker is invalid");
      const guildId=scalarString(parent?.guild_id);if(!guildId)throw new Error("Discord forum parent has no valid guild ID for recovery");
      const recovered=await this.findDiscordForumThreadByMarker(active,input.channelId,guildId,marker);
      if(recovered)return recovered;
    }
    const response=await this.fetchImpl(DISCORD_API_ORIGIN+"/channels/"+encodeURIComponent(input.channelId)+"/threads",{method:"POST",headers:{Authorization:"Bot "+active.accessToken,"Content-Type":"application/json"},body:JSON.stringify({name,auto_archive_duration:1440,message:{content,allowed_mentions:{parse:[]}}})});
    if(!response.ok)throw new Error("Discord forum thread creation failed ("+response.status+")");
    const created=record(await response.json()),threadId=scalarString(created?.id),messageId=scalarString(record(created?.message)?.id);
    if(!threadId||!messageId)throw new Error("Discord forum thread creation returned incomplete identifiers");
    return{threadId,messageId};
  }

  /** Bounded exact-parent scan for a prior uncertain forum create. */
  private async findDiscordForumThreadByMarker(active:ActiveConnection,parentId:string,guildId:string,marker:string):Promise<{threadId:string;messageId:string}|undefined>{
    if(!/^[0-9]{5,30}$/.test(guildId))throw new Error("Discord forum parent has no valid guild ID for recovery");
    const headers={Authorization:"Bot "+active.accessToken};
    const activeResponse=await this.fetchImpl(DISCORD_API_ORIGIN+"/guilds/"+encodeURIComponent(guildId)+"/threads/active",{method:"GET",headers});
    if(!activeResponse.ok)throw new Error("Discord active forum thread recovery failed ("+activeResponse.status+")");
    const activeBody=record(await activeResponse.json()),threads:Record<string,unknown>[]=[];
    if(Array.isArray(activeBody?.threads))for(const item of activeBody.threads){const thread=record(item);if(scalarString(thread?.parent_id)===parentId&&scalarString(thread?.id))threads.push(thread!);}
    let before:string|undefined;
    for(let page=0;page<10;page++){
      const query=new URLSearchParams({limit:"100"});if(before)query.set("before",before);
      const response=await this.fetchImpl(DISCORD_API_ORIGIN+"/channels/"+encodeURIComponent(parentId)+"/threads/archived/public?"+query.toString(),{method:"GET",headers});
      if(!response.ok)throw new Error("Discord archived forum thread recovery failed ("+response.status+")");
      const body=record(await response.json()),rows=Array.isArray(body?.threads)?body.threads:[];
      for(const item of rows){const thread=record(item);if(scalarString(thread?.parent_id)===parentId&&scalarString(thread?.id))threads.push(thread!);}
      if(!body?.has_more||!rows.length)break;
      const last=record(rows[rows.length-1]),next=scalarString(record(last?.thread_metadata)?.archive_timestamp);
      if(!next||next===before)throw new Error("Discord archived forum recovery cursor did not advance");
      before=next;if(page===9)throw new Error("Discord archived forum recovery exceeded its safe scan limit");
    }
    const seen=new Set<string>();
    for(const thread of threads){
      const threadId=scalarString(thread.id);if(!threadId||seen.has(threadId))continue;seen.add(threadId);
      const response=await this.fetchImpl(DISCORD_API_ORIGIN+"/channels/"+encodeURIComponent(threadId)+"/messages/"+encodeURIComponent(threadId),{method:"GET",headers});
      if(response.status===404)continue;
      if(!response.ok)throw new Error("Discord forum starter recovery failed ("+response.status+")");
      const starter=record(await response.json()),messageId=scalarString(starter?.id);
      if(messageId&&typeof starter?.content==="string"&&starter.content.includes(marker))return{threadId,messageId};
    }
    return undefined;
  }

  async setDiscordForumThreadArchived(input:{tenantId:string;connectionId:string;channelId:string;threadId:string;archived:boolean}):Promise<void>{
    if(!/^\\d{5,30}$/.test(input.channelId)||!/^\\d{5,30}$/.test(input.threadId))throw new Error("Discord forum archive target is invalid");
    const active=this.active.get(connectionKey({...input,provider:"discord"}));
    if(!active||!discordTargetAllowed(active,input.channelId))throw new Error("Discord forum connection is unavailable");
    await this.assertForumThreadTarget(active,input.channelId,input.threadId);
    const response=await this.fetchImpl(`${DISCORD_API_ORIGIN}/channels/${encodeURIComponent(input.threadId)}`,{method:"PATCH",headers:{Authorization:`Bot ${active.accessToken}`,"Content-Type":"application/json"},body:JSON.stringify({archived:input.archived})});
    if(!response.ok)throw new Error(`Discord forum thread archive update failed (${response.status})`);
  }

  async deleteDiscordMessage(input:{tenantId:string;connectionId:string;channelId:string;threadId?:string;messageId:string;transport:"webhook"|"bot"}){
    if(!/^\d{5,30}$/.test(input.messageId)||!/^\d{5,30}$/.test(input.channelId)||(input.threadId!==undefined&&!/^\d{5,30}$/.test(input.threadId)))throw new Error("Invalid Discord media message");
    const active=this.active.get(connectionKey({...input,provider:"discord"}));if(!active||!discordTargetAllowed(active,input.channelId))throw new Error("Discord connection unavailable");
    if(input.threadId)await this.assertForumThreadTarget(active,input.channelId,input.threadId);
    const targetChannelId=input.threadId??input.channelId;
    const webhook=input.transport==="webhook"?await this.getOrCreateWebhook(active,"Nebula Arcade",input.channelId):undefined;
    const url=webhook?`${DISCORD_API_ORIGIN}/webhooks/${webhook.id}/${webhook.token}/messages/${input.messageId}${input.threadId?`?thread_id=${encodeURIComponent(input.threadId)}`:""}`:`${DISCORD_API_ORIGIN}/channels/${targetChannelId}/messages/${input.messageId}`;
    let response=await this.fetchImpl(url,{method:"DELETE",headers:webhook?{}:{Authorization:`Bot ${active.accessToken}`}});
    if(webhook&&response.status===404)response=await this.fetchImpl(`${DISCORD_API_ORIGIN}/channels/${targetChannelId}/messages/${input.messageId}`,{method:"DELETE",headers:{Authorization:`Bot ${active.accessToken}`}});
    if(!response.ok&&response.status!==404)throw new Error(`Discord media cleanup failed (${response.status})`);
  }
  private async assertForumThreadTarget(active: ActiveConnection, parentChannelId: string, threadId: string): Promise<void> {
    const response = await this.fetchImpl(`${DISCORD_API_ORIGIN}/channels/${encodeURIComponent(threadId)}`, { method: "GET", headers: { Authorization: `Bot ${active.accessToken}` } });
    if (!response.ok) throw new Error(`Discord forum thread lookup failed (${response.status})`);
    const thread = record(await response.json());
    if (stringValue(thread?.parent_id) !== parentChannelId || ![10, 11, 12].includes(numberValue(thread?.type) ?? -1)) throw new Error("Discord thread is not beneath the configured parent channel");
  }
  private async getOrCreateWebhook(active: ActiveConnection, webhookName: string, channelId = active.connection.channelId) {
    const key = connectionKey(active.connection) + "\0" + channelId;
    const cached = this.webhooks.get(key);
    if (cached?.name === webhookName) return cached;
    const headers = { Authorization: `Bot ${active.accessToken}`, "Content-Type": "application/json" };
    const listed = await this.fetchImpl(`${DISCORD_API_ORIGIN}/channels/${encodeURIComponent(channelId)}/webhooks`, { method: "GET", headers });
    if (listed.ok) {
      const values = await listed.json();
      const candidates = Array.isArray(values) ? values : [];
      const legacyWebhookName = ["Chat", "Tag"].join(" ");
      const existing = candidates.map(record).find((item) => item && (stringValue(item.name) === webhookName || stringValue(item.name) === legacyWebhookName) && scalarString(item.id) && stringValue(item.token));
      if (existing) {
        const value = { id: scalarString(existing.id)!, token: stringValue(existing.token)!, name: webhookName };
        this.webhooks.set(key, value); return value;
      }
    } else await listed.text().catch(() => "");
    const created = await this.fetchImpl(`${DISCORD_API_ORIGIN}/channels/${encodeURIComponent(channelId)}/webhooks`, { method: "POST", headers, body: JSON.stringify({ name: webhookName }) });
    if (!created.ok) throw new Error(`Discord webhook provisioning failed with status ${created.status}`);
    const body = record(await created.json()), id = scalarString(body?.id), token = stringValue(body?.token);
    if (!id || !token) throw new Error("Discord webhook provisioning returned no execution credential");
    const value = { id, token, name: webhookName }; this.webhooks.set(key, value); return value;
  }
}

export class KickPusherProviderDriver implements ProviderConnectionDriverV1, ChatProviderSenderV1 {
  readonly provider = "kick" as const;
  private readonly active = new Map<string, ActiveConnection>();
  private readonly websocketFactory: ChatWebSocketFactory;
  private readonly fetchImpl: ProviderFetchLike;
  private readonly timeoutMs: number;
  private readonly now: () => Date;
  constructor(deps: ProviderDriverDependencies = {}) { this.websocketFactory = deps.websocketFactory ?? defaultWebSocketFactory; this.fetchImpl = deps.fetch ?? defaultFetch; this.timeoutMs = timeout(deps.handshakeTimeoutMs); this.now = deps.now ?? (() => new Date()); }
  async open(input: DriverOpenInput): Promise<ProviderConnectionHandleV1> {
    const socket = this.websocketFactory(KICK_PUSHER_WEBSOCKET_URL), key = connectionKey(input.connection), room = metadata(input.grantMetadata.chatroomId ?? input.grantMetadata.broadcasterUserId ?? input.connection.channelId, "Kick chatroom id"), channel = `chatrooms.${room}.v2`;
    let intentional = false, settled = false;
    await new Promise<void>((resolve, reject) => { const timer = setTimeout(() => finish(new Error("Kick Pusher handshake timed out")), this.timeoutMs); const finish = (error?: Error) => { if (settled) return; settled = true; clearTimeout(timer); error ? reject(error) : resolve(); }; socket.addEventListener("message", (event) => { const p = json(socketText(event.data)); if (!p) return; const name = stringValue(p.event); if (name === "pusher:connection_established") { socket.send(JSON.stringify({ event: "pusher:subscribe", data: { auth: "", channel } })); return; } if (name === "pusher:ping") { socket.send(JSON.stringify({ event: "pusher:pong", data: {} })); return; } if (name === "pusher:subscription_succeeded") { finish(); return; } if (name === "pusher:subscription_error") { const status = numberValue(record(parseData(p.data))?.status); finish(new Error(status === 401 || status === 403 ? "Kick authorization rejected" : "Kick chat subscription failed")); return; } if (name === "App\\Events\\ChatMessageEvent") { const envelope = parseKick(parseData(p.data), input.connection, this.now()); if (envelope) { input.onCursor(envelope.messageId); void Promise.resolve(input.onEnvelope(envelope)).catch(() => undefined); } } }); socket.addEventListener("error", () => finish(new Error("Kick Pusher transport failed during handshake"))); socket.addEventListener("close", (event) => { this.active.delete(key); if (!settled) finish(new Error("Kick Pusher closed during handshake")); if (!intentional && settled) input.onDisconnect({ kind: "transport", reason: closeReason("Kick Pusher", event) }); }); });
    this.active.set(key, { connection: input.connection, socket, accessToken: input.accessToken, grantMetadata: input.grantMetadata });
    return { close: () => { intentional = true; this.active.delete(key); safeClose(socket); } };
  }
  async send(message: OutboundChatMessageV1): Promise<{ providerMessageId: string }> { const active = this.active.get(connectionKey(message)); if (!active) throw new Error("Kick chat connection is unavailable"); const broadcaster = metadata(active.grantMetadata.broadcasterUserId ?? active.connection.providerAccountId, "Kick broadcaster user id"); const response = await this.fetchImpl(KICK_CHAT_API_URL, { method: "POST", headers: { Authorization: `Bearer ${active.accessToken}`, "Content-Type": "application/json" }, body: JSON.stringify({ content: chatText(message.text), type: "user", broadcaster_user_id: numericOrString(broadcaster) }) }); if (!response.ok) throw new Error(`Kick chat send failed with status ${response.status}`); let id = `kick:${message.idempotencyKey}`; try { const payload = record(await response.json()); id = scalarString(payload?.id) ?? scalarString(record(payload?.data)?.id) ?? id; } catch {} return { providerMessageId: id }; }
}

export function createFirstPartyChatProviderAdapters(deps: ProviderDriverDependencies = {}) { const youtube=new YouTubeLiveChatDriver(deps.fetch as typeof fetch|undefined), twitch = new TwitchIrcProviderDriver(deps), discord = new DiscordGatewayProviderDriver(deps), kick = new KickPusherProviderDriver(deps); return { drivers: [twitch, discord, kick, youtube] as ProviderConnectionDriverV1[], senders: [twitch, discord, kick, youtube] as ChatProviderSenderV1[], twitch, discord, kick }; }
export interface DiscordResumeCursorV1 { sessionId: string; seq: number; resumeGatewayUrl?: string; }
export function encodeDiscordCursor(cursor: DiscordResumeCursorV1): string { if (!cursor.sessionId || !Number.isSafeInteger(cursor.seq) || cursor.seq < 0) throw new Error("Discord resume cursor is invalid"); return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url"); }
export function decodeDiscordCursor(cursor?: string): DiscordResumeCursorV1 | undefined { if (!cursor) return undefined; try { const r = record(JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"))), sessionId = stringValue(r?.sessionId), seq = numberValue(r?.seq), url = stringValue(r?.resumeGatewayUrl); return sessionId && seq !== undefined && Number.isSafeInteger(seq) && seq >= 0 ? { sessionId, seq, ...(url ? { resumeGatewayUrl: url } : {}) } : undefined; } catch { return undefined; } }

function parseTwitch(line: string, c: ProviderConnectionConfigV1, now: Date): ProviderChatEnvelopeV1 | undefined { const m = /^(?:@([^ ]+) )?:([^! ]+)!.* PRIVMSG #([^ ]+) :(.*)$/.exec(line); if (!m) {const notice=/^@([^ ]+) :[^ ]+ USERNOTICE #([^ ]+)(?: :(.*))?$/.exec(line);if(!notice)return;const tags=ircTags(notice[1]!),kind=({sub:"subscription",resub:"resub",submysterygift:"gift-subscriptions",raid:"raid"} as const)[tags["msg-id"] as "sub"|"resub"|"submysterygift"|"raid"];if(!kind||!tags["user-id"]||!tags.login)return;return{schemaVersion:1,tenantId:c.tenantId,provider:"twitch",connectionId:c.connectionId,channelId:notice[2]!,messageId:tags.id||`notice-${now.getTime()}-${tags["user-id"]}`,text:notice[3]||`Provider ${kind}`,occurredAt:now.toISOString(),providerUserId:tags["user-id"],username:tags.login,roles:["member"],mentions:[],supportEvent:{kind,amount:Math.max(1,Math.floor(Number(tags["msg-param-mass-gift-count"]||tags["msg-param-viewerCount"]||1)))}};} const t = ircTags(m[1] ?? ""), username = m[2] ?? "", channel = m[3] ?? c.channelId, text = m[4] ?? "", providerUserId = t["user-id"] ?? username, messageId = t.id ?? `twitch-${now.getTime()}-${providerUserId}`, badges = new Set((t.badges ?? "").split(",").map(v => v.split("/")[0]).filter(Boolean)), roles: Array<"broadcaster"|"moderator"|"member"> = ["member"]; if (badges.has("broadcaster")) roles.unshift("broadcaster"); else if (badges.has("moderator") || t.mod === "1") roles.unshift("moderator"); const occurredAt = t["tmi-sent-ts"] && Number.isFinite(Number(t["tmi-sent-ts"])) ? new Date(Number(t["tmi-sent-ts"])).toISOString() : now.toISOString(); return { schemaVersion: 1, tenantId: c.tenantId, provider: "twitch", connectionId: c.connectionId, channelId: channel, ...(t["source-room-id"] ? { sourceChannelId: t["source-room-id"] } : {}), messageId, text, occurredAt, providerUserId, username, ...(t["display-name"] ? { displayName: t["display-name"] } : {}), isBot: badges.has("bot"), roles, mentions: [],...(t["reply-parent-msg-id"]?{replyTo:{messageId:t["reply-parent-msg-id"],...(t["reply-parent-user-id"]?{authorProviderUserId:t["reply-parent-user-id"]}:{}),...(t["reply-parent-user-login"]?{authorUsername:t["reply-parent-user-login"]}:{})}}:{}),...(Number(t.bits)>=100?{supportEvent:{kind:"cheer" as const,amount:Number(t.bits)}}:{}) }; }
export function safeDiscordMediaUrl(value:unknown):string|undefined{
 try{const url=new URL(String(value??""));return url.protocol==="https:"&&!url.username&&!url.password&&url.href.length<=2048?url.href:undefined;}catch{return undefined;}
}
function parseDiscordRich(message:Record<string,unknown>,eventType:"message"|"edit"){
 const attachments=Array.isArray(message.attachments)?message.attachments.slice(0,12).flatMap(value=>{const item=record(value),url=safeDiscordMediaUrl(item?.url);return url?[{url,name:String(item?.filename??"Attachment").slice(0,150),...(typeof item?.content_type==="string"?{contentType:item.content_type.slice(0,120)}:{}),...(Number.isSafeInteger(item?.size)&&Number(item?.size)>=0?{size:Number(item?.size)}:{})}]:[]}):eventType==="message"?[]:undefined;
 const embeds=Array.isArray(message.embeds)?message.embeds.slice(0,5).flatMap(value=>{const item=record(value);if(!item)return[];const imageUrl=safeDiscordMediaUrl(record(item.image)?.url),thumbnailUrl=safeDiscordMediaUrl(record(item.thumbnail)?.url),url=safeDiscordMediaUrl(item.url),title=stringValue(item.title)?.slice(0,256),description=stringValue(item.description)?.slice(0,1800);return title||description||imageUrl||thumbnailUrl||url?[{...(title?{title}:{}),...(description?{description}:{}),...(url?{url}:{}),...(imageUrl?{imageUrl}:{}),...(thumbnailUrl?{thumbnailUrl}:{})}]:[]}):undefined;
 return attachments!==undefined||embeds!==undefined?{source:"discord",eventType,...(attachments!==undefined?{attachments}:{}),...(embeds!==undefined?{embeds}:{})}:undefined;
}
function parseDiscordMutations(type:string,value:unknown,c:ProviderConnectionConfigV1,now=new Date()):import("@spmt/contracts").CommlinkProviderMutationV1[]{
 const m=record(value);const mutationChannelId=scalarString(m?.channel_id);if(!["MESSAGE_UPDATE","MESSAGE_DELETE","MESSAGE_DELETE_BULK"].includes(type)||!m||c.provider!=="discord"||!mutationChannelId||(mutationChannelId!==c.channelId&&scalarString(m.guild_id)!==c.channelId))return [];
 const operation=type==="MESSAGE_UPDATE"?"edit":"delete",ids=type==="MESSAGE_DELETE_BULK"&&Array.isArray(m.ids)?m.ids.slice(0,100):[m.id],rich=operation==="edit"?parseDiscordRich(m,"edit"):undefined;
 if(operation==="edit"&&typeof m.content!=="string"&&!rich)return [];
 const edited=typeof m.edited_timestamp==="string"&&Number.isFinite(Date.parse(m.edited_timestamp))?new Date(m.edited_timestamp).toISOString():now.toISOString();
 return ids.flatMap(id=>typeof id==="string"&&/^[0-9]{1,30}$/.test(id)?[{schemaVersion:1 as const,tenantId:c.tenantId,provider:"discord" as const,connectionId:c.connectionId,channelId:mutationChannelId,messageId:id,operation,occurredAt:edited,...(operation==="edit"&&typeof m.content==="string"?{text:m.content.slice(0,8000)}:{}),...(operation==="edit"&&rich?{rich}:{})}]:[]);
}
export function parseDiscordChatEnvelope(value: unknown, c: ProviderConnectionConfigV1): ProviderChatEnvelopeV1 | undefined {
  const m = record(value);
  if (!m) return;
  const guildId = scalarString(m.guild_id), channelId = scalarString(m.channel_id);
  const directMessage = !guildId && numberValue(m.channel_type) === 1;
  // Guild-wide shared connection: channelId is the guild marker, so any
  // channel in that guild is accepted on the one gateway session.
  if (!channelId || (directMessage ? !/^[0-9]{15,22}$/.test(channelId) : channelId !== c.channelId && guildId !== c.channelId)) return;
  const rich=parseDiscordRich(m,"message");
  const embedText=rich?.embeds?.slice(0,4).flatMap(item=>[item.title,item.description].filter(Boolean)).join("\n").slice(0,2000)??"";
  const content = stringValue(m.content)||embedText||((rich?.attachments?.length??0)?"[Attachment]":(rich?.embeds?.length??0)?"[Embed]":undefined), id = scalarString(m.id), author = record(m.author), providerUserId = scalarString(author?.id), username = stringValue(author?.username), timestamp = stringValue(m.timestamp);
  if (!content || !id || !providerUserId || !username || !timestamp || !Number.isFinite(Date.parse(timestamp))) return;
  const mentions = Array.isArray(m.mentions) ? m.mentions.flatMap(v => { const x = record(v), mid = scalarString(x?.id), name = stringValue(x?.username); return mid && name ? [{ token: `<@${mid}>`, providerUserId: mid, username: name }] : []; }) : [];
  // Discord mod abstraction: guild permission bits normalize to the same
  // moderator role Twitch badges produce, so command tables stay transport-
  // agnostic. ADMINISTRATOR=0x8, MANAGE_MESSAGES=0x2000, MODERATE_MEMBERS=1<<40.
  const member = record(m.member);
  let permissions = 0n;
  try { permissions = BigInt(scalarString(member?.permissions) ?? "0"); } catch { permissions = 0n; }
  const discordRoles: Array<"broadcaster"|"moderator"|"member"> = (permissions & 0x8n) !== 0n || (permissions & 0x2000n) !== 0n || (permissions & (1n << 40n)) !== 0n ? ["moderator", "member"] : ["member"];
  const referenced = record(m.referenced_message), refAuthor = record(referenced?.author);
  const replyParentId = scalarString(record(m.message_reference)?.message_id) ?? scalarString(referenced?.id);
  const replyTo = replyParentId ? { messageId: replyParentId,
    ...(scalarString(refAuthor?.id) ? { authorProviderUserId: scalarString(refAuthor?.id)! } : {}),
    ...(stringValue(refAuthor?.username) ? { authorUsername: stringValue(refAuthor?.username)! } : {}),
    ...(refAuthor ? { authorIsBot: refAuthor.bot === true } : {}) } : undefined;
  const avatarHash = stringValue(author?.avatar);
  const avatarUrl = avatarHash && /^[A-Za-z0-9_]+$/.test(avatarHash) ? `https://cdn.discordapp.com/avatars/${providerUserId}/${avatarHash}.${avatarHash.startsWith("a_") ? "gif" : "webp"}?size=256` : undefined;
  return { schemaVersion: 1, tenantId: c.tenantId, provider: "discord", connectionId: c.connectionId, channelId, ...(guildId?{guildId}:{}), messageId: id, text: content,...(rich?{rich}:{}), occurredAt: new Date(timestamp).toISOString(), providerUserId, username, ...(stringValue(author?.global_name) ? { displayName: stringValue(author?.global_name)! } : {}), ...(avatarUrl ? { avatarUrl } : {}), isBot: author?.bot === true, roles: discordRoles, mentions, ...(replyTo ? { replyTo } : {}) };
}
function discordTargetAllowed(active: ActiveConnection, channelId: string): boolean {
  return active.connection.channelId === channelId || active.connection.connectionId === SHARED_DISCORD_CONNECTION_ID;
}
function parseKick(value: unknown, c: ProviderConnectionConfigV1, now: Date): ProviderChatEnvelopeV1 | undefined { const m = record(value), sender = record(m?.sender), id = scalarString(m?.id), content = stringValue(m?.content), providerUserId = scalarString(sender?.id) ?? scalarString(sender?.user_id), username = stringValue(sender?.slug) ?? stringValue(sender?.username); if (!id || !content || !providerUserId || !username) return; const badges = new Set<string>(), identity = record(sender?.identity); if (Array.isArray(identity?.badges)) for (const b of identity.badges) { const type = stringValue(record(b)?.type); if (type) badges.add(type); } const roles: Array<"broadcaster"|"moderator"|"member"> = ["member"]; if (badges.has("broadcaster")) roles.unshift("broadcaster"); else if (badges.has("moderator")) roles.unshift("moderator"); const created = stringValue(m?.created_at), occurredAt = created && Number.isFinite(Date.parse(created)) ? new Date(created).toISOString() : now.toISOString(); const avatarCandidate = stringValue(sender?.profile_picture) ?? stringValue(sender?.profile_pic); let avatarUrl: string | undefined; try { if (avatarCandidate) avatarUrl = cleanHttpsUrl(avatarCandidate, "Kick sender avatar"); } catch {} return { schemaVersion: 1, tenantId: c.tenantId, provider: "kick", connectionId: c.connectionId, channelId: c.channelId, messageId: id, text: content, occurredAt, providerUserId, username, ...(stringValue(sender?.username) ? { displayName: stringValue(sender?.username)! } : {}), ...(avatarUrl ? { avatarUrl } : {}), isBot: badges.has("bot"), roles, mentions: [] }; }

function ircTags(raw: string): Record<string,string> { const out: Record<string,string> = {}; for (const f of raw.split(";")) { if (!f) continue; const i = f.indexOf("="); out[i < 0 ? f : f.slice(0,i)] = (i < 0 ? "" : f.slice(i+1)).replace(/\\s/g," ").replace(/\\:/g,";").replace(/\\r/g,"\r").replace(/\\n/g,"\n").replace(/\\\\/g,"\\"); } return out; }
function defaultWebSocketFactory(url: string): ChatWebSocketLike { const Ctor = (globalThis as unknown as { WebSocket?: new(url:string)=>ChatWebSocketLike }).WebSocket; if (!Ctor) throw new Error("WebSocket is unavailable in this runtime"); return new Ctor(url); }
async function defaultFetch(url: string, init?: { method?: string; headers?: Record<string,string>; body?: string }): Promise<ProviderHttpResponseLike> { const fn = (globalThis as unknown as { fetch?: ProviderFetchLike }).fetch; if (!fn) throw new Error("fetch is unavailable in this runtime"); return fn(url, init); }
function timeout(v?: number) { const n = v ?? 20_000; if (!Number.isSafeInteger(n) || n < 100 || n > 120_000) throw new Error("Provider handshake timeout is invalid"); return n; }
function connectionKey(v: Pick<ProviderConnectionConfigV1,"tenantId"|"provider"|"connectionId">) { return `${v.tenantId}:${v.provider}:${v.connectionId}`; }
function twitchChannel(v:string) { const x=v.replace(/^#/,"").trim().toLowerCase(); if (!/^[a-z0-9_]{1,50}$/.test(x)) throw new Error("Twitch channel is invalid"); return x; }
function oauth(v:string) { const x=v.replace(/^oauth:/i,""); if (!x || /[\r\n\s]/.test(x)) throw new Error("Twitch access token is invalid"); return x; }
function metadata(v:string|undefined,name:string) { if (!v || v.trim()!==v || v.length>300 || /[\r\n]/.test(v)) throw new Error(`${name} is invalid`); return v; }
function cleanDiscordWebhookName(v:string) { const result=String(v??"").replace(/[\r\n]/g," ").trim().slice(0,80);if(!result)throw new Error("Discord webhook name is invalid");return result; }
function cleanHttpsUrl(v:string,name:string) { const url=new URL(v);if(url.protocol!=="https:"||url.username||url.password)throw new Error(`${name} must use credential-free HTTPS`);return url.toString(); }
function chatText(v:string) { const x=v.replace(/[\r\n]+/g," ").trim(); if (!x) throw new Error("Chat text is empty"); return x.slice(0,8000); }
function socketText(v:unknown) { if (typeof v==="string") return v; if (v instanceof ArrayBuffer) return Buffer.from(v).toString("utf8"); if (ArrayBuffer.isView(v)) return Buffer.from(v.buffer,v.byteOffset,v.byteLength).toString("utf8"); return String(v??""); }
function json(v:string): Record<string,unknown>|undefined { try { return record(JSON.parse(v)); } catch { return; } }
function parseData(v:unknown): unknown { if (typeof v!=="string") return v; try { return JSON.parse(v); } catch { return v; } }
function record(v:unknown): Record<string,unknown>|undefined { return v && typeof v==="object" && !Array.isArray(v) ? v as Record<string,unknown> : undefined; }
function stringValue(v:unknown): string|undefined { return typeof v==="string" && v.length ? v : undefined; }
function scalarString(v:unknown): string|undefined { if (typeof v==="string" && v.length) return v; if (typeof v==="number" && Number.isSafeInteger(v) && v>=0) return String(v); return undefined; }
function numberValue(v:unknown): number|undefined { return typeof v==="number" && Number.isFinite(v) ? v : undefined; }
function numericOrString(v:string): number|string { const n=Number(v); return Number.isSafeInteger(n)&&n>0?n:v; }
function stripQuery(v:string) { return v.replace(/\?.*$/,"").replace(/[/?]+$/,""); }
function safeClose(s:ChatWebSocketLike) { try { s.close(1000,"supervisor stop"); } catch {} }
function closeReason(provider:string,e:ChatWebSocketEventLike) { return `${provider} closed (${e.code??1006}): ${typeof e.reason==="string"&&e.reason?e.reason.slice(0,200):"connection closed"}`; }
