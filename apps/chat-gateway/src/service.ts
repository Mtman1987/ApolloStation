import {TikTokLiveIngestor,createTikTokConnection} from "./tiktok-live.js";
import {StreamWeaverTikTokStore} from "@spmt/streamweaver";
import { basename, isAbsolute, dirname, join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { createSpmtCommlinkLiveChatConsumer } from "@spmt/commlink-core";
import { SpmtClient } from "@spmt/sdk";
import { DiscordDmAdultModeAssistant, parsePublicDiscordTrigger } from "./discord-dm-adult-mode.js";
import { PollinationsStreamWeaverImageProvider, CloudflareStreamWeaverImageProvider, EdenStreamWeaverImageProvider, StreamWeaverGenerationStore, AsyncStreamWeaverGenerationStore, NodeSeaArtCommandRunner, SeaArtCliProvider, StreamWeaverImageGenerationService, StreamWeaverImageWorker, StreamWeaverProviderRuntime, StreamWeaverSuiteActionJobExecutor, StreamWeaverAvatarWorker, BlenderAvatarGeometry, StreamWeaverRuntimeSettingsStore, type StreamWeaverBotActionExecutorV1 } from "@spmt/streamweaver";
import { NebulaArcadeProviderRuntime, loadNebulaArcadeProviderConfig, type NebulaArcadeProviderConfigV1, type NebulaDiscordDashboardEgressV1 } from "@spmt/nebula-arcade";
import { ChatGatewayRuntime, SqliteChatGatewayStore, createShadowChatProviderSenders, type ChatGatewayConsumerV1, type ChatProviderSenderV1 } from "./index.js";
import { createLoungeCommandConsumer } from "./lounge-commands.js";
import { LoungeSongUnavailableRoute, startLoungeSongUnavailableServer } from "./lounge-song-unavailable-route.js";
import { ChatProviderConnectionSupervisor, SHARED_DISCORD_CONNECTION_ID, SqliteProviderConnectionStore, type ProviderConnectionConfigV1, type ProviderGrantResultV1 } from "./connection-supervisor.js";
import { createFirstPartyChatProviderAdapters } from "./provider-drivers.js";
import { SpmtChatProviderGrantSource } from "./spmt-provider-grants.js";
import { parseExecutionTargetV1, spmtSuiteActionDescriptor, type ExecutionTargetV1, type SpmtOperationModeV1 } from "@spmt/contracts";

/** The kill switch's enrolled channels (MT's word, main chat, 2026-12-29
 * 05:21 CST: "All I want is to try it on mtman1987 channel"). The
 * listener's other target rules derive from desired Twitch connections,
 * but tonight no Twitch connection reaches this composition at all —
 * CHAT_GATEWAY_CONNECTIONS is not provisioned on Node 2 and the shared-bot
 * bootstrap's TWITCH_BOT_TOKEN is absent from its env (both verified by
 * name against the live app env, 2026-12-29) — so the derived set came up
 * empty and the listener connected to nothing, not even the namesake
 * channel. Explicit enrollment is the runtime's designed road for exactly
 * this, and because it lives in the deployed code it survives folder
 * deploys and store wipes that connection-derived targets do not. The two
 * channels are the owner's own pair under his tenant: spacemountainlive
 * (the switch's namesake channel) and mtman1987 (his own channel, where
 * he asked to run the test). Enrollment widens only where the listener
 * listens; it is an EventSub feed, signed in and receive-only by
 * construction (MT's settled design, 2026-12-29 05:52 CST). */
const killSwitchListenerChannels = [
  { tenantId: "spacemountainlive", channelId: "spacemountainlive" },
  { tenantId: "spacemountainlive", channelId: "mtman1987" },
];

export interface ChatGatewayWorkerEnvironmentV1 {
  runtimeMode: "production" | "sandbox";
  operationMode: SpmtOperationModeV1;
  liveIngressEnabled: boolean;
  spmtOrigin: string;
  databasePath: string;
  credential: string;
  workerId: string;
  executionTarget?: ExecutionTargetV1;
  connections: ProviderConnectionConfigV1[];
  reconcileMs: number;
  streamweaver?: { databasePath: string; credential: string; image?: { token: string; modelNo: string; modelVerNo: string; binary: string; executionTarget: ExecutionTargetV1; edenKey?:string;edenModel?:string;cloudflareAccountId?:string;cloudflareToken?:string;pollinationsToken?:string };avatar?:{outboundEnabled:boolean;blenderBinary:string;geometryScriptPath:string};restreamControl?:{origin:string;credential:string} };
  nebulaArcade?: { databasePath: string; credential: string; configPath: string; config: NebulaArcadeProviderConfigV1; publicOrigin?: string; gameplayOrigin?: string; webhookName: string; avatarUrl?: string };
}

export function validateChatGatewayWorkerEnvironment(environment: NodeJS.ProcessEnv): ChatGatewayWorkerEnvironmentV1 {
  const runtimeMode = environment.SPMT_RUNTIME_MODE === "sandbox" ? "sandbox" : "production";
  const executionTarget = parseExecutionTargetV1(environment.STELLAR_EXECUTION_TARGET, "sprite", "STELLAR_EXECUTION_TARGET");
  const operationMode: SpmtOperationModeV1 = environment.SPMT_OUTBOUND_MODE === "disabled" ? "read-only" : "active";
  const liveIngressEnabled = environment.SPMT_LIVE_INGRESS_MODE === "enabled";
  const spmtOrigin = loopbackOrigin(environment.SPMT_ORIGIN ?? "");
  const databasePath = environment.CHAT_GATEWAY_DATABASE_PATH ?? "";
  if (!databasePath || !isAbsolute(databasePath)) throw new Error("CHAT_GATEWAY_DATABASE_PATH must be absolute");
  const credential = environment.CHAT_GATEWAY_WORKER_CREDENTIAL ?? "";
  if (credential.length < 32) throw new Error("A 32+ character CHAT_GATEWAY_WORKER_CREDENTIAL is required");
  const connections = parseChatGatewayConnections(environment.CHAT_GATEWAY_CONNECTIONS);
  // Bootstrap the one shared SpaceMountain Twitch bot identity when
  // SPMT has not provisioned its connection record.
  const sharedTwitchToken = environment.TWITCH_BOT_TOKEN?.trim();
  const sharedBotChannel = (environment.SPACEMOUNTAIN_TWITCH_CHANNEL || "mtman1987").trim().toLowerCase().replace(/^#/, "");
  const hasSharedBot = connections.some((connection) => connection.provider === "twitch" && connection.desired && connection.channelId.replace(/^#/, "").toLowerCase() === sharedBotChannel);
  if (sharedTwitchToken && !hasSharedBot && /^[a-z0-9_]{1,25}$/.test(sharedBotChannel)) {
    connections.push({ schemaVersion: 1, tenantId: environment.NEBULA_ARCADE_TENANT_ID || "spacemountainlive", provider: "twitch", connectionId: "apollo-shared-spacemountain-bot", channelId: sharedBotChannel, providerAccountId: environment.TWITCH_BOT_USERNAME || "spacemountainlive", desired: true });
    console.info("[chat-gateway] Bootstrapping shared SpaceMountain Twitch bot transport.");
  }
  // Bootstrap the one shared Discord bot session guild-wide when SPMT has
  // not provisioned a Discord connection for the tenant (Nebula
  // Discord-forward; Twitch above stays optional). channelId is the guild
  // marker. Sandbox never bootstraps a live session.
  const sharedDiscordToken = environment.DISCORD_BOT_TOKEN?.trim();
  const sharedDiscordGuildId = /^\d{5,30}$/.test(environment.DISCORD_GUILD_ID ?? "") ? environment.DISCORD_GUILD_ID! : "";
  const sharedDiscordTenantId = environment.NEBULA_ARCADE_TENANT_ID || "spacemountainlive";
  if (runtimeMode !== "sandbox" && sharedDiscordToken && sharedDiscordGuildId &&
      !connections.some((connection) => connection.provider === "discord" && connection.desired && connection.tenantId === sharedDiscordTenantId)) {
    connections.push({ schemaVersion: 1, tenantId: sharedDiscordTenantId, provider: "discord", connectionId: SHARED_DISCORD_CONNECTION_ID, channelId: sharedDiscordGuildId, providerAccountId: /^\d{5,30}$/.test(environment.DISCORD_CLIENT_ID ?? "") ? environment.DISCORD_CLIENT_ID! : sharedDiscordGuildId, desired: true });
    console.info("[chat-gateway] Bootstrapping shared Discord bot transport (guild-wide).");
  }
  if (runtimeMode === "sandbox") {
    if (environment.SPMT_OUTBOUND_MODE !== "disabled") throw new Error("Sandbox Chat Gateway requires SPMT_OUTBOUND_MODE=disabled");
    if (!basename(databasePath).toLowerCase().includes("sandbox")) throw new Error("Sandbox Chat Gateway requires a sandbox-named database");
    if (connections.length && !liveIngressEnabled) throw new Error("Sandbox Chat Gateway rejects live provider connections unless SPMT_LIVE_INGRESS_MODE=enabled");
  }
  if (liveIngressEnabled && operationMode !== "read-only") throw new Error("Live ingress requires SPMT_OUTBOUND_MODE=disabled");
  const reconcileMs = environment.CHAT_GATEWAY_RECONCILE_MS === undefined ? 1_000 : Number(environment.CHAT_GATEWAY_RECONCILE_MS);
  if (!Number.isSafeInteger(reconcileMs) || reconcileMs < 250 || reconcileMs > 60_000) throw new Error("CHAT_GATEWAY_RECONCILE_MS is invalid");
  const workerId = environment.CHAT_GATEWAY_WORKER_ID ?? `chat-gateway-${process.pid}`;
  requireId(workerId, "CHAT_GATEWAY_WORKER_ID");
  const streamweaverEnabled = environment.STREAMWEAVER_PROVIDER_RUNTIME_ENABLED === "1";
  const streamweaverCredential = environment.STREAMWEAVER_WORKER_CREDENTIAL;
  const streamweaverDatabasePath = environment.STREAMWEAVER_DATABASE_PATH;
  const restreamOriginValue = environment.STREAMWEAVER_RESTREAM_CONTROL_ORIGIN;
  const restreamCredential = environment.STREAMWEAVER_RESTREAM_CONTROL_CREDENTIAL;
  if (Boolean(restreamOriginValue) !== Boolean(restreamCredential)) throw new Error("StreamWeaver Restream control origin and credential must be configured together");
  if (runtimeMode === "sandbox" && (restreamOriginValue || restreamCredential)) throw new Error("Sandbox StreamWeaver rejects live Restream control");
  if (!streamweaverEnabled && (streamweaverCredential || streamweaverDatabasePath || restreamOriginValue || restreamCredential)) throw new Error("StreamWeaver provider runtime settings require STREAMWEAVER_PROVIDER_RUNTIME_ENABLED=1");
  let streamweaver: ChatGatewayWorkerEnvironmentV1["streamweaver"];
  if (streamweaverEnabled) {
    if (!streamweaverCredential || streamweaverCredential.length < 32) throw new Error("A 32+ character STREAMWEAVER_WORKER_CREDENTIAL is required");
    if (!streamweaverDatabasePath || !isAbsolute(streamweaverDatabasePath)) throw new Error("STREAMWEAVER_DATABASE_PATH must be absolute");
    if (runtimeMode === "sandbox" && !basename(streamweaverDatabasePath).toLowerCase().includes("sandbox")) throw new Error("Sandbox StreamWeaver requires a sandbox-named database");
    const imageExecutionTarget=parseExecutionTargetV1(environment.STREAMWEAVER_IMAGE_EXECUTION_TARGET, executionTarget, "STREAMWEAVER_IMAGE_EXECUTION_TARGET");
    const imageValues=[environment.STREAMWEAVER_SEAART_CLI_TOKEN,environment.STREAMWEAVER_SEAART_MODEL_NO,environment.STREAMWEAVER_SEAART_MODEL_VER_NO].filter(Boolean);
    if(imageValues.length!==0&&imageValues.length!==3)throw new Error("StreamWeaver SeaArt token, model, and model version must be configured together");
    if(runtimeMode==="sandbox"&&imageValues.length)throw new Error("Sandbox StreamWeaver rejects external image generation");
    const edenKey=environment.STREAMWEAVER_EDENAI_IMAGE_KEY;
    if(runtimeMode==="sandbox"&&edenKey)throw new Error("Sandbox StreamWeaver rejects external image generation");
    const cloudflareAccountId=environment.STREAMWEAVER_CLOUDFLARE_ACCOUNT_ID,cloudflareToken=environment.STREAMWEAVER_CLOUDFLARE_API_TOKEN;
    if(Boolean(cloudflareAccountId)!==Boolean(cloudflareToken)||cloudflareAccountId&&!/^[a-f0-9]{32}$/i.test(cloudflareAccountId))throw Error("Configure a valid Cloudflare account ID and API token together");
    if(runtimeMode==="sandbox"&&cloudflareToken)throw Error("Sandbox StreamWeaver rejects external image generation");
    let image:NonNullable<NonNullable<ChatGatewayWorkerEnvironmentV1["streamweaver"]>["image"]>|undefined=imageValues.length?{token:String(environment.STREAMWEAVER_SEAART_CLI_TOKEN),modelNo:modelIdentifier(environment.STREAMWEAVER_SEAART_MODEL_NO,"STREAMWEAVER_SEAART_MODEL_NO"),modelVerNo:modelIdentifier(environment.STREAMWEAVER_SEAART_MODEL_VER_NO,"STREAMWEAVER_SEAART_MODEL_VER_NO"),binary:environment.STREAMWEAVER_SEAART_CLI_BINARY||"seaart",executionTarget:imageExecutionTarget,...(edenKey?{edenKey,edenModel:environment.STREAMWEAVER_EDENAI_IMAGE_MODEL||"image/generation/stabilityai"}:{})}:edenKey?{token:"",modelNo:"",modelVerNo:"",binary:"seaart",executionTarget:imageExecutionTarget,edenKey,edenModel:environment.STREAMWEAVER_EDENAI_IMAGE_MODEL||"image/generation/stabilityai"}:undefined;
    if(image)image.executionTarget=imageExecutionTarget;
    if(cloudflareAccountId&&cloudflareToken){image??={token:"",modelNo:"",modelVerNo:"",binary:"seaart",executionTarget:imageExecutionTarget};image.cloudflareAccountId=cloudflareAccountId;image.cloudflareToken=cloudflareToken;}
    const pollinationsToken=environment.STREAMWEAVER_POLLINATIONS_API_KEY;
    if(runtimeMode==="sandbox"&&pollinationsToken)throw Error("Sandbox StreamWeaver rejects external image generation");
    if(pollinationsToken){image??={token:"",modelNo:"",modelVerNo:"",binary:"seaart",executionTarget:imageExecutionTarget};image.pollinationsToken=pollinationsToken;}
    const avatarRiggingEnabled=environment.STREAMWEAVER_AVATAR_RIGGING_ENABLED==="1";
    const sandboxAvatarOutbound=environment.SPMT_AVATAR_AI_OUTBOUND_MODE==="enabled";
    if(sandboxAvatarOutbound&&runtimeMode!=="sandbox")throw Error("SPMT_AVATAR_AI_OUTBOUND_MODE is a sandbox-only exception");
    if(!avatarRiggingEnabled&&(environment.STREAMWEAVER_AVATAR_GEOMETRY_SCRIPT||environment.STREAMWEAVER_BLENDER_BINARY))throw Error("Avatar geometry settings require STREAMWEAVER_AVATAR_RIGGING_ENABLED=1");
    if(sandboxAvatarOutbound&&!avatarRiggingEnabled)throw Error("Sandbox avatar rigging requires STREAMWEAVER_AVATAR_RIGGING_ENABLED=1");
    if(runtimeMode==="sandbox"&&avatarRiggingEnabled&&!sandboxAvatarOutbound)throw Error("Sandbox StreamWeaver rejects avatar rigging without the dedicated avatar AI exception");
    let avatar:NonNullable<NonNullable<ChatGatewayWorkerEnvironmentV1["streamweaver"]>["avatar"]>|undefined;
    if(avatarRiggingEnabled){const geometryScriptPath=environment.STREAMWEAVER_AVATAR_GEOMETRY_SCRIPT??resolve("apps/streamweaver/scripts/avatar_geometry.py");if(!isAbsolute(geometryScriptPath))throw Error("Avatar geometry script path must be absolute");avatar={outboundEnabled:operationMode==="active"||sandboxAvatarOutbound,geometryScriptPath,blenderBinary:environment.STREAMWEAVER_BLENDER_BINARY||"blender"};}
    const restreamControl = restreamOriginValue && restreamCredential ? { origin: httpsOrigin(restreamOriginValue, "STREAMWEAVER_RESTREAM_CONTROL_ORIGIN"), credential: restreamCredential } : undefined;
    if (restreamControl && restreamCredential!.length < 32) throw new Error("A 32+ character STREAMWEAVER_RESTREAM_CONTROL_CREDENTIAL is required");
    streamweaver = { databasePath: streamweaverDatabasePath, credential: streamweaverCredential, ...(image?{image}:{}),...(avatar?{avatar}:{}),...(restreamControl?{restreamControl}:{}) };
  }
  const nebulaEnabled = environment.NEBULA_ARCADE_PROVIDER_RUNTIME_ENABLED === "1";
  const nebulaCredential = environment.NEBULA_ARCADE_WORKER_CREDENTIAL;
  const nebulaDatabasePath = environment.NEBULA_ARCADE_DATABASE_PATH;
  const nebulaConfigPath = environment.NEBULA_ARCADE_RUNTIME_CONFIG_PATH;
  // The shared SPMT public origin is not a Nebula setting. Only inherit it when
  // Nebula is enabled; otherwise it must not make an intentionally absent
  // Nebula runtime look partially configured and crash the shared gateway.
  const nebulaPublicOriginValue = nebulaEnabled ? (environment.NEBULA_ARCADE_PUBLIC_ORIGIN ?? environment.SPMT_PUBLIC_ORIGIN) : undefined;
  const nebulaGameplayOriginValue = environment.NEBULA_GAMEPLAY_PUBLIC_ORIGIN;
  const legacyTagKey = ["CHAT", "TAG"].join("_");
  const nebulaAvatarValue = environment.NEBULA_ARCADE_AVATAR_URL ?? environment[`${legacyTagKey}_AVATAR_URL`] ?? environment[`DISCORD_${legacyTagKey}_AVATAR_URL`];
  const nebulaWebhookName = String(environment.NEBULA_ARCADE_WEBHOOK_NAME ?? environment[`${legacyTagKey}_WEBHOOK_NAME`] ?? "Nebula Arcade").replace(/[\r\n]/g, " ").trim().slice(0, 80);
  if (!nebulaEnabled && (nebulaCredential || nebulaDatabasePath || nebulaConfigPath || nebulaPublicOriginValue || nebulaGameplayOriginValue || nebulaAvatarValue)) throw new Error("Nebula Arcade provider runtime settings require NEBULA_ARCADE_PROVIDER_RUNTIME_ENABLED=1");
  let nebulaArcade: ChatGatewayWorkerEnvironmentV1["nebulaArcade"];
  if (nebulaEnabled) {
    if (!nebulaCredential || nebulaCredential.length < 32) throw new Error("A 32+ character NEBULA_ARCADE_WORKER_CREDENTIAL is required");
    if (!nebulaDatabasePath || !isAbsolute(nebulaDatabasePath)) throw new Error("NEBULA_ARCADE_DATABASE_PATH must be absolute");
    if (!nebulaConfigPath || !isAbsolute(nebulaConfigPath)) throw new Error("NEBULA_ARCADE_RUNTIME_CONFIG_PATH must be absolute");
    const config = loadNebulaArcadeProviderConfig(nebulaConfigPath);
    const publicOrigin = nebulaPublicOriginValue ? httpsOrigin(nebulaPublicOriginValue, "NEBULA_ARCADE_PUBLIC_ORIGIN") : undefined;
    const gameplayOrigin = nebulaGameplayOriginValue ? httpsOrigin(nebulaGameplayOriginValue, "NEBULA_GAMEPLAY_PUBLIC_ORIGIN") : undefined;
    const avatarUrl = nebulaAvatarValue ? httpsAssetUrl(nebulaAvatarValue, "NEBULA_ARCADE_AVATAR_URL") : undefined;
    if (!nebulaWebhookName) throw new Error("NEBULA_ARCADE_WEBHOOK_NAME is invalid");
    if (runtimeMode === "sandbox") {
      if (!basename(nebulaDatabasePath).toLowerCase().includes("sandbox") || !basename(nebulaConfigPath).toLowerCase().includes("sandbox")) throw new Error("Sandbox Nebula Arcade requires sandbox-named database and config files");
      if (config.tenants.length && !liveIngressEnabled) throw new Error("Sandbox Nebula Arcade rejects live provider tenants unless shadow live ingress is enabled");
    }
    nebulaArcade = { databasePath: nebulaDatabasePath, credential: nebulaCredential, configPath: nebulaConfigPath, config, webhookName: nebulaWebhookName, ...(publicOrigin ? { publicOrigin } : {}), ...(gameplayOrigin ? { gameplayOrigin } : {}), ...(avatarUrl ? { avatarUrl } : {}) };
  }
  return { runtimeMode, operationMode, liveIngressEnabled, spmtOrigin, databasePath, credential, workerId, executionTarget, connections, reconcileMs, ...(streamweaver ? { streamweaver } : {}), ...(nebulaArcade ? { nebulaArcade } : {}) };
}

export function parseChatGatewayConnections(source: string | undefined): ProviderConnectionConfigV1[] {
  if (!source) return [];
  let parsed: unknown;
  try { parsed = JSON.parse(source); } catch { throw new Error("CHAT_GATEWAY_CONNECTIONS must be valid JSON"); }
  if (!Array.isArray(parsed) || parsed.length > 500) throw new Error("CHAT_GATEWAY_CONNECTIONS must be an array of at most 500 connections");
  const keys = new Set<string>();
  return parsed.map((value, index) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`CHAT_GATEWAY_CONNECTIONS[${index}] is invalid`);
    const item = value as Record<string, unknown>;
    if (item.schemaVersion !== 1 || !["twitch", "discord", "kick", "youtube"].includes(String(item.provider)) || typeof item.desired !== "boolean") throw new Error(`CHAT_GATEWAY_CONNECTIONS[${index}] is invalid`);
    const connection = item as unknown as ProviderConnectionConfigV1;
    for (const [field, name] of [[connection.tenantId, "tenantId"], [connection.connectionId, "connectionId"], [connection.channelId, "channelId"], [connection.providerAccountId, "providerAccountId"]] as const) requireId(field, name);
    const key = `${connection.tenantId}:${connection.provider}:${connection.connectionId}`;
    if (keys.has(key)) throw new Error("CHAT_GATEWAY_CONNECTIONS contains a duplicate connection");
    keys.add(key);
    return { ...connection };
  });
}

export function createInternalServiceTokenProvider(options: { spmtOrigin: string; serviceId: string; credential: string; fetchImpl?: typeof fetch }) {
  const origin = loopbackOrigin(options.spmtOrigin);
  requireId(options.serviceId, "serviceId");
  let cached: { token: string; expiresAt: number } | undefined;
  return async (forceRefresh = false) => {
    if (!forceRefresh && cached && cached.expiresAt - Date.now() > 60_000) return cached.token;
    const response = await (options.fetchImpl ?? fetch)(`${origin}/v1/auth/service-token`, { method: "POST", headers: { accept: "application/json", "content-type": "application/json" }, body: JSON.stringify({ serviceId: options.serviceId, credential: options.credential }), redirect: "manual", signal: AbortSignal.timeout(5_000) });
    if (!response.ok) throw new Error(`${options.serviceId} authentication failed (${response.status})`);
    const value = await response.json() as { accessToken?: unknown; accessExpiresAt?: unknown };
    if (typeof value.accessToken !== "string" || typeof value.accessExpiresAt !== "string") throw new Error("Chat Gateway authentication returned an invalid token");
    cached = { token: value.accessToken, expiresAt: Date.parse(value.accessExpiresAt) };
    return cached.token;
  };
}

export function createChatGatewayWorkerTokenProvider(options: { spmtOrigin: string; credential: string; fetchImpl?: typeof fetch }) { return createInternalServiceTokenProvider({ ...options, serviceId: "chat-gateway" }); }

export function createNebulaArcadeChatReplyEgress(options: { operationMode: SpmtOperationModeV1; liveIngressEnabled: boolean; senders: ChatProviderSenderV1[]; shadowSend: (message: Parameters<ChatProviderSenderV1["send"]>[0]) => Promise<{ providerMessageId: string }> }) {
  const senders = new Map(options.senders.map((sender) => [sender.provider, sender]));
  return {
    send: async (message: Parameters<ChatProviderSenderV1["send"]>[0]) => {
      // Read-only live ingress may emit Nebula's explicit command replies only.
      // All other Chat Gateway egress remains shadowed; outbound actions stay disabled.
      if (options.operationMode === "active" || (options.operationMode === "read-only" && options.liveIngressEnabled)) {
        const sender = senders.get(message.provider);
        if (!sender) throw new Error(`Nebula reply provider ${message.provider} is unavailable`);
        return sender.send(message);
      }
      return options.shadowSend(message);
    },
  };
}

export class SupervisedChatGatewayService {
  private readonly tiktok?:TikTokLiveIngestor;
  private readonly connectionClient:SpmtClient;
  private lastYouTubeSync=0;
  private lastTwitchBotSync=0;
  private nebulaDeploymentProofSent=false;
  private readonly startedAt = new Date().toISOString();
  private readonly chatStore: SqliteChatGatewayStore;
  private readonly connectionStore: SqliteProviderConnectionStore;
  private readonly supervisor: ChatProviderConnectionSupervisor;
  private readonly gateway: ChatGatewayRuntime;
  private readonly songUnavailableServer?: import("node:http").Server;
  private readonly tenants: string[];
  private readonly getAccessToken: () => Promise<string>;
  private readonly getStreamWeaverAccessToken?: () => Promise<string>;
  private readonly streamweaverClient?: SpmtClient;
  private readonly streamweaver?: StreamWeaverProviderRuntime;
  private readonly streamweaverImage?: StreamWeaverImageWorker;
  private readonly streamweaverAvatar?:StreamWeaverAvatarWorker;
  private readonly streamweaverAvatarSettings?:StreamWeaverRuntimeSettingsStore;
  private readonly generationSettings?:StreamWeaverGenerationStore|AsyncStreamWeaverGenerationStore;
  private readonly getNebulaArcadeAccessToken?: () => Promise<string>;
  private readonly nebulaArcade?: NebulaArcadeProviderRuntime;
  private readonly discordDashboard: NebulaDiscordDashboardEgressV1;
  private readonly discordDriver: ReturnType<typeof createFirstPartyChatProviderAdapters>["discord"];
  private discordDmAssistant?: DiscordDmAdultModeAssistant;
  private discordPublicAssistant?: DiscordDmAdultModeAssistant;
  constructor(private readonly options: ChatGatewayWorkerEnvironmentV1, fetchImpl?: typeof fetch) {
    this.getAccessToken = createChatGatewayWorkerTokenProvider({ spmtOrigin: options.spmtOrigin, credential: options.credential, ...(fetchImpl ? { fetchImpl } : {}) });
    const client = new SpmtClient({ baseUrl: options.spmtOrigin, appId: "chat-gateway", getAccessToken: this.getAccessToken, ...(fetchImpl ? { fetchImpl } : {}) });
    this.connectionClient=client;
    if(options.streamweaver)this.tiktok=new TikTokLiveIngestor(new StreamWeaverTikTokStore(options.streamweaver.databasePath),event=>client.ingestTikTokLiveEvent(event.tenantId,event),options.operationMode==="active",createTikTokConnection,Date.now,tenant=>client.getTikTokLiveAccess(tenant).then(value=>value.enabled));
    const adapters = createFirstPartyChatProviderAdapters(fetchImpl ? { fetch: async (url, init) => fetchImpl(url, init) } : {});
    this.discordDriver = adapters.discord;
    this.chatStore = new SqliteChatGatewayStore(options.databasePath);
    const egressMode = options.operationMode === "active" ? "provider" as const : "shadow" as const;
    const publishShadow = async (message: import("./index.js").ShadowChatMessageV1) => {
      await client.publishSimulationRoomEvent(message.tenantId, {
        roomId: message.roomId,
        lane: "chat",
        direction: "egress",
        title: `${message.provider} shadow output`,
        body: message.text,
        provider: message.provider,
        connectionId: message.connectionId,
        channelId: message.channelId,
        ...(message.replyToMessageId ? { replyToMessageId: message.replyToMessageId } : {}),
        data: { providerMessageId: message.providerMessageId },
        occurredAt: message.createdAt,
      }, `shadow-chat:${message.id}`).catch(() => undefined);
    };
    const senders = egressMode === "provider" ? adapters.senders : createShadowChatProviderSenders(this.chatStore, publishShadow);
    const shadowDashboard: NebulaDiscordDashboardEgressV1 = { upsertDiscordDashboard: async (message) => {
      const timestamp = message.payload.embeds[0]?.timestamp ?? new Date().toISOString();
      const recorded = this.chatStore.recordShadow({ schemaVersion: 1, tenantId: message.tenantId, provider: "discord", connectionId: message.connectionId, channelId: message.channelId, text: JSON.stringify(message.payload).slice(0, 8_000), idempotencyKey: `nebula-dashboard:${message.connectionId}:${message.channelId}:${timestamp}` });
      if (!recorded.duplicate) await publishShadow(recorded.message);
      return { providerMessageId: message.previousMessageId ?? String(Date.now()), transport: "bot" };
    } };
    const discordDashboard = egressMode === "provider" ? adapters.discord : shadowDashboard;
    this.discordDashboard = discordDashboard;
    this.connectionStore = new SqliteProviderConnectionStore(options.databasePath);
    const consumers: ChatGatewayConsumerV1[] = [createSpmtCommlinkLiveChatConsumer(client)];
    const observers: Array<{ id: string; observe(message: import("@spmt/contracts").NormalizedChatMessageV1): void | Promise<void> }> = [];
    let connectedGateway: ChatGatewayRuntime | undefined;
    if (options.streamweaver) {
      this.getStreamWeaverAccessToken = createInternalServiceTokenProvider({ spmtOrigin: options.spmtOrigin, serviceId: "streamweaver", credential: options.streamweaver.credential, ...(fetchImpl ? { fetchImpl } : {}) });
      const streamweaverClient = new SpmtClient({ baseUrl: options.spmtOrigin, appId: "streamweaver", getAccessToken: this.getStreamWeaverAccessToken, ...(fetchImpl ? { fetchImpl } : {}) });
      this.streamweaverClient = streamweaverClient;
      this.discordDmAssistant = new DiscordDmAdultModeAssistant({ client: streamweaverClient, databasePath: options.databasePath, sender: adapters.discord, ...(process.env.DISCORD_BOT_TOKEN?.trim() ? { discordBotToken: process.env.DISCORD_BOT_TOKEN.trim() } : {}), ...(fetchImpl ? { fetchImpl } : {}), sweepTenantId: process.env.NEBULA_ARCADE_TENANT_ID || "spacemountainlive", sweepConnectionId: SHARED_DISCORD_CONNECTION_ID });
      // Public guild listener (MT 2026-12-21): same embed engine, public
      // scope — instant MESSAGE_CREATE via the gateway consumer below
      // (no sweep; the 60s sweep stays DM-only), Stella persona, no
      // adult toggle, separate gallery/GIF/memory from the private DM.
      this.discordPublicAssistant = new DiscordDmAdultModeAssistant({ client: streamweaverClient, databasePath: options.databasePath, sender: adapters.discord, ...(process.env.DISCORD_BOT_TOKEN?.trim() ? { discordBotToken: process.env.DISCORD_BOT_TOKEN.trim() } : {}), ...(fetchImpl ? { fetchImpl } : {}), sweepTenantId: process.env.NEBULA_ARCADE_TENANT_ID || "spacemountainlive", sweepConnectionId: SHARED_DISCORD_CONNECTION_ID, scope: "public", ...(process.env.DISCORD_CLIENT_ID?.trim() ? { botDiscordUserId: process.env.DISCORD_CLIENT_ID.trim() } : {}) });
      const publicAssistant = this.discordPublicAssistant;
      // Alias triggers are owner/admin only (MT 2026-12-22); the sync
      // gate knows owner id + moderator role, handlePublic re-checks
      // against configured admin usernames from state.
      const aliasAllowedFor = (message: { actor: { providerUserId: string; roles: string[] } }) =>
        message.actor.providerUserId === (process.env.DEV_STORE_DISCORD_USER_ID || "767875979561009173")
        || message.actor.roles.includes("moderator");
      // Bot-to-bot pacing observer (MT 2026-12-22): sees every guild
      // message cheaply — humans seed/cancel/pause, bot messages may
      // only answer inside a seeded exchange after reading time.
      // The consumer below still owns human triggers; bots never
      // reach commands through either path.
      observers.push({
        id: "discord.bot-pacing",
        observe: (message) => {
          if (egressMode !== "provider" || message.provider !== "discord" || !message.guildId) return;
          publicAssistant.observePublic({
            schemaVersion: 1, tenantId: message.tenantId, provider: "discord",
            connectionId: message.connectionId, channelId: message.channelId,
            guildId: message.guildId,
            messageId: message.messageId, text: message.text,
            ...(message.rich ? { rich: message.rich } : {}),
            occurredAt: message.occurredAt,
            providerUserId: message.actor.providerUserId,
            username: message.actor.username,
            ...(message.actor.displayName ? { displayName: message.actor.displayName } : {}),
            isBot: message.actor.isBot, roles: message.actor.roles, mentions: message.mentions,
            ...(message.replyTo ? { replyTo: message.replyTo } : {}),
          });
        },
      });
      consumers.push({
        id: "discord.public-embed",
        accepts: (message) => egressMode === "provider" && message.provider === "discord"
          && Boolean(parsePublicDiscordTrigger(message, process.env.DISCORD_CLIENT_ID, publicAssistant.cachedAliases(), { aliasAllowed: aliasAllowedFor(message) })),
        deliver: async (delivery) => {
          const message = delivery.message;
          await publicAssistant.handlePublic({
            schemaVersion: 1, tenantId: message.tenantId, provider: "discord",
            connectionId: message.connectionId, channelId: message.channelId,
            ...(message.guildId ? { guildId: message.guildId } : {}),
            messageId: message.messageId, text: message.text,
            ...(message.rich ? { rich: message.rich } : {}),
            occurredAt: message.occurredAt,
            providerUserId: message.actor.providerUserId,
            username: message.actor.username,
            ...(message.actor.displayName ? { displayName: message.actor.displayName } : {}),
            isBot: message.actor.isBot, roles: message.actor.roles, mentions: message.mentions,
            ...(message.replyTo ? { replyTo: message.replyTo } : {}),
          });
        },
      } as ChatGatewayConsumerV1);
      const suiteActions = new StreamWeaverSuiteActionJobExecutor(streamweaverClient);
      const generationMode=options.operationMode==="active"?(process.env.STREAMWEAVER_GENERATION_STORE??"sqlite"):"sqlite";if(generationMode!=="sqlite"&&generationMode!=="turso"&&generationMode!=="dev-store")throw new Error("STREAMWEAVER_GENERATION_STORE must be sqlite, turso or dev-store");if(generationMode==="turso"&&(!process.env.STREAMWEAVER_TURSO_DATABASE_URL||!process.env.STREAMWEAVER_TURSO_AUTH_TOKEN))throw new Error("STREAMWEAVER_GENERATION_STORE=turso requires STREAMWEAVER_TURSO_DATABASE_URL and STREAMWEAVER_TURSO_AUTH_TOKEN");const generationSettings=this.generationSettings=generationMode!=="sqlite"?new AsyncStreamWeaverGenerationStore({mode:generationMode,url:process.env.STREAMWEAVER_TURSO_DATABASE_URL!,authToken:process.env.STREAMWEAVER_TURSO_AUTH_TOKEN!}):new StreamWeaverGenerationStore(options.streamweaver.databasePath);
      const guardedSuiteActions: StreamWeaverBotActionExecutorV1 = options.operationMode === "active" ? {execute:async(request,context)=>{if(request.action==="sw.image.generate"){const access=(await generationSettings.read(context.tenantId)).publicAccess;if(access==="off"||(access==="mods"&&!["owner","admin","moderator"].includes(context.actor.role)))return {response:"The streamer has restricted image generation."};}return suiteActions.execute(request,context);}} : { execute: async (request, context) => {
        const loungeMedia = context.source === "twitch" && request.action.startsWith("hmo.media.") && context.channelId.toLowerCase() === "spacemountainlive";
        if (loungeMedia) return suiteActions.execute({ ...request, args: { ...request.args, roomId: "system-spacemountainlive-lounge" } }, context);
        const descriptor = spmtSuiteActionDescriptor(request.action), roomId = `${context.source}:${context.connectionId ?? "chat"}:${context.channelId}`;
        const argumentList = Object.entries(request.args).map(([name, value]) => ({ name, value }));
        await streamweaverClient.publishSimulationRoomEvent(context.tenantId, {
          roomId,
          lane: "app",
          direction: "preview",
          title: `${request.action} shadow route`,
          body: `StreamWeaver recognized ${request.action} and routed it without provider egress.`,
          provider: context.source,
          ...(context.connectionId ? { connectionId: context.connectionId } : {}),
          channelId: context.channelId,
          data: { action: request.action, risk: descriptor.risk, phase: "routed", arguments: argumentList },
        }, `shadow-suite:${context.requestId}:routed`).catch(() => undefined);
        if (request.action === "sw.image.generate") return { response: "Image generation was previewed but not sent to an external provider in shadow mode." };
        try {
          const result = await suiteActions.execute(request, { ...context, simulation: true });
          await streamweaverClient.publishSimulationRoomEvent(context.tenantId, {
            roomId,
            lane: request.action.startsWith("hmo.") ? "app" : "chat",
            direction: "preview",
            title: `${request.action} shadow result`,
            body: result.response,
            provider: context.source,
            ...(context.connectionId ? { connectionId: context.connectionId } : {}),
            channelId: context.channelId,
            data: { action: request.action, risk: descriptor.risk, phase: "completed" },
          }, `shadow-suite:${context.requestId}:completed`).catch(() => undefined);
          return result;
        } catch (error) {
          const message = error instanceof Error ? error.message : `${request.action} could not be simulated`;
          await streamweaverClient.publishSimulationRoomEvent(context.tenantId, { roomId, lane: "app", direction: "preview", title: `${request.action} shadow failure`, body: message.slice(0, 8_000), provider: context.source, ...(context.connectionId ? { connectionId: context.connectionId } : {}), channelId: context.channelId, data: { action: request.action, risk: descriptor.risk, phase: "failed" } }, `shadow-suite:${context.requestId}:failed`).catch(() => undefined);
          return { response: message };
        }
      } };
      this.streamweaver = new StreamWeaverProviderRuntime({ databasePath: options.streamweaver.databasePath, client: streamweaverClient, connections:options.connections, allowTwitchMedia: options.runtimeMode !== "production", botActions: guardedSuiteActions, providerGrants:client, ...(options.streamweaver.restreamControl ? { restreamControl: options.streamweaver.restreamControl } : {}), ...(fetchImpl ? { providerFetch: fetchImpl } : {}),allowProviderWrites:egressMode==="provider",...(egressMode==="provider"?{killSwitchListener:{channels:killSwitchListenerChannels},discordPresence:(input:{tenantId:string;connectionId:string;status:string;activityName?:string;activityType?:number})=>adapters.discord.updateDiscordPresence(input)}:{}),allowAssistant: !options.liveIngressEnabled, ...(options.nebulaArcade ? { awardNebulaCheckinBonus: async (input: { tenantId:string; awardId:string; channel:string; userId:string; username:string; displayName:string }) => { if (!this.nebulaArcade) throw new Error("Nebula Arcade runtime is not ready"); return this.nebulaArcade.awardCheckinBonus(input); } } : {}), egress: { send: (message) => { if (!connectedGateway) throw new Error("Chat Gateway egress is not ready"); return connectedGateway.send(message); } } });
      if(options.streamweaver.image&&options.operationMode==="active") {
        const image=options.streamweaver.image,providers=[...(image.cloudflareAccountId&&image.cloudflareToken?[new CloudflareStreamWeaverImageProvider(image.cloudflareAccountId,image.cloudflareToken,fetchImpl)]:[]),...(image.token?[new SeaArtCliProvider(image.token,new NodeSeaArtCommandRunner(image.binary))]:[]),...(image.edenKey?[new EdenStreamWeaverImageProvider(image.edenKey,image.edenModel,fetchImpl)]:[]),...(image.pollinationsToken?[new PollinationsStreamWeaverImageProvider(image.pollinationsToken,fetchImpl)]:[])],tenantIds=[...new Set(options.connections.map(connection=>connection.tenantId))];
        const enhancer={enhance:async(prompt:string,input?:import("@spmt/streamweaver").SeaArtImageRequestV1)=>{
          if(!input?.tenantId||!input.userId) return prompt;
          const request=await streamweaverClient.invokeCommunityAssistant(input.tenantId,{userId:input.userId,message:`Rewrite this image prompt under 3000 characters. ${input.promptTemplate??"Preserve the intent; add clear composition and lighting."} Return only the prompt.\n\n${prompt}`,surface:"app",remember:false},`image-prompt:${input.requestId}`);
          if(request.status!=="accepted")return prompt;
          for(let i=0;i<90;i++){const job=await streamweaverClient.getExecutionJob(input.tenantId,request.jobId);if(job.state==="succeeded")return String(job.result?.text??prompt);if(["failed","cancelled","dead-letter"].includes(job.state))return prompt;await new Promise(resolve=>setTimeout(resolve,1000));}return prompt;
        }};
        this.streamweaverImage=new StreamWeaverImageWorker(streamweaverClient,new StreamWeaverImageGenerationService(providers,enhancer),{workerId:`${options.workerId}-image`,modelNo:image.modelNo,modelVerNo:image.modelVerNo,executionTarget:image.executionTarget,settings:generationSettings,...(fetchImpl?{fetchImpl}:{}),...(tenantIds.length?{tenantIds}:{})});
      }
      if(options.streamweaver.avatar?.outboundEnabled){
        const avatar=options.streamweaver.avatar,settings=this.streamweaverAvatarSettings=new StreamWeaverRuntimeSettingsStore(options.streamweaver.databasePath),tenantIds=[...new Set(options.connections.map(connection=>connection.tenantId))];
        this.streamweaverAvatar=new StreamWeaverAvatarWorker(streamweaverClient,new BlenderAvatarGeometry({binary:avatar.blenderBinary,scriptPath:avatar.geometryScriptPath}),{workerId:`${options.workerId}-avatar`,...(tenantIds.length?{tenantIds}:{}),executionTarget:options.executionTarget??parseExecutionTargetV1(process.env.STELLAR_EXECUTION_TARGET),activate:async(tenantId,value)=>{const current=settings.appearance(tenantId),appearance=settings.saveAppearance(tenantId,{...current,modelUrl:value.modelUrl,modelAssetId:value.modelAssetId,...(!current.avatarUrl&&value.previewUrl?{avatarUrl:value.previewUrl}:{})});await streamweaverClient.publishEvent(tenantId,"streamweaver.avatar.updated.v1",appearance,`streamweaver-avatar-active:${value.modelAssetId}`);}});
      }
      consumers.push(...this.streamweaver.consumers);
      observers.push(...this.streamweaver.messageObservers);
    }
    // Lounge parity Wave 1D command table (#17/#7/#9/#21): Discord guild
    // lane today; Twitch joins the same table after bot OAuth by setting
    // LOUNGE_COMMANDS_ENABLED=all (single-owner switch vs StreamWeaver
    // donor/economy consumers). Points payouts persist via the Discord
    // dev-store (sandbox MT) while Turso writes are quota-blocked; XP
    // readouts use the StreamWeaver service identity's xp:read scope.
    const loungeMode = (process.env.LOUNGE_COMMANDS_ENABLED ?? "discord").trim().toLowerCase();
    if (loungeMode !== "off") {
      let devStore: { devStoreEnabled: boolean; devStoreLoad(key: string): Promise<unknown>; devStoreSave(key: string, value: unknown): void } | undefined;
      const loadDevStore = async () => {
        if (!devStore) {
          try { devStore = await import(new URL("../../../scripts/hostless/dev-store.mjs", import.meta.url).href); }
          catch { devStore = { devStoreEnabled: false, devStoreLoad: async () => null, devStoreSave: () => undefined }; }
        }
        return devStore!;
      };
      let memoryState: unknown = null;
      const xpClient = this.streamweaverClient ?? client;
      consumers.push(createLoungeCommandConsumer({
        store: {
          persistent: true,
          load: async () => { const ds = await loadDevStore(); return ds.devStoreEnabled ? ds.devStoreLoad("lounge-commands:spacemountainlive") : memoryState; },
          save: async (state) => { memoryState = state; const ds = await loadDevStore(); if (ds.devStoreEnabled) ds.devStoreSave("lounge-commands:spacemountainlive", state); },
        },
        xp: {
          getXpWallet: (tenantId, userId) => xpClient.getXpWallet(tenantId, userId),
          getXpLeaderboard: (tenantId, limit) => xpClient.getXpLeaderboard(tenantId, limit),
        },
        modProviderIds: (process.env.LOUNGE_MOD_PROVIDER_IDS ?? "").split(",").map((v) => v.trim()).filter(Boolean),
        aiReady: Boolean(process.env.VENICE_API_KEY?.trim()),
        ...(process.env.VENICE_API_KEY?.trim() ? { aiTranslate: async (text: string) => {
          const response = await fetch("https://api.venice.ai/api/v1/chat/completions", {
            method: "POST",
            headers: { authorization: `Bearer ${process.env.VENICE_API_KEY!.trim()}`, "content-type": "application/json" },
            body: JSON.stringify({ model: process.env.VENICE_CHAT_MODEL || "deepseek-v4-1-flash-1017-uncensored", max_tokens: 200, messages: [{ role: "system", content: "You are a chat translation command. The user gives a target language code/name then text, or just text to translate to English. Reply with only the translation, no quotes or explanation." }, { role: "user", content: text.slice(0, 500) }] }),
            signal: AbortSignal.timeout(15_000),
          });
          if (!response.ok) throw new Error(`Venice translation HTTP ${response.status}`);
          const payload = await response.json() as { choices?: Array<{ message?: { content?: string } }> };
          const translated = payload.choices?.[0]?.message?.content?.trim();
          if (!translated) throw new Error("Venice translation empty");
          return translated;
        } } : {}),
        // Wave 2C (#19): Discord/Twitch media commands + Pokémon showcase
        // forward to the Node 1 DSH ingress with the existing shared
        // DSH_SERVICE_SECRET (no new secret). Unconfigured => honest reply.
        forwardMedia: async (message, text) => {
          const credential = (process.env.LOUNGE_COMMAND_CREDENTIAL ?? process.env.DSH_SERVICE_SECRET ?? process.env.DSH_WORKER_CREDENTIAL ?? "").trim();
          if (credential.length < 16) return undefined;
          const origin = (process.env.LOUNGE_MEDIA_ORIGIN ?? "https://apollo-node-1.hostless.app").replace(/\/$/, "");
          const response = await fetch(`${origin}/apps/discord-stream-hub/api/lounge/command`, {
            method: "POST",
            headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" },
            body: JSON.stringify({
              transport: message.provider === "twitch" ? "twitch" : "discord",
              tenantId: message.tenantId, userId: message.actor.providerUserId,
              displayName: message.actor.displayName ?? message.actor.username, text,
              isMod: Boolean(message.actor.roles?.includes("moderator")),
              isOwner: Boolean(message.actor.roles?.includes("broadcaster")),
            }),
            signal: AbortSignal.timeout(8_000),
          });
          if (!response.ok) return undefined;
          const payload = await response.json() as { handled?: boolean; reply?: string | null };
          return payload.handled && payload.reply ? payload.reply : undefined;
        },
        enabledProviders: loungeMode === "all" ? ["discord", "twitch"] : ["discord"],
        send: (message) => {
          if (!connectedGateway) throw new Error("Chat Gateway egress is not ready");
          return connectedGateway.send({ schemaVersion: 1, ...message, provider: message.provider as "discord" | "twitch" });
        },
      }) as ChatGatewayConsumerV1);
    }
    if (options.nebulaArcade) {
      this.getNebulaArcadeAccessToken = createInternalServiceTokenProvider({ spmtOrigin: options.spmtOrigin, serviceId: "nebula-arcade", credential: options.nebulaArcade.credential, ...(fetchImpl ? { fetchImpl } : {}) });
      const nebulaClient = new SpmtClient({ baseUrl: options.spmtOrigin, appId: "nebula-arcade", getAccessToken: this.getNebulaArcadeAccessToken, ...(fetchImpl ? { fetchImpl } : {}) });
      const nebulaReplyEgress = createNebulaArcadeChatReplyEgress({
        operationMode: options.operationMode,
        liveIngressEnabled: options.liveIngressEnabled,
        senders: adapters.senders,
        shadowSend: (message) => {
          if (!connectedGateway) throw new Error("Chat Gateway egress is not ready");
          return connectedGateway.send(message);
        },
      });
      this.nebulaArcade = new NebulaArcadeProviderRuntime({ onLiveChannels:async(tenantId,names)=>{
        const template=options.connections.find(connection=>connection.tenantId===tenantId&&connection.provider==='twitch'&&connection.desired);if(!template)return[];
        const wanted=[...new Set(names.map(name=>name.replace(/^#/,'').toLowerCase()))].filter(name=>/^[a-z0-9_]{1,25}$/.test(name)&&name!==template.channelId.replace(/^#/,'').toLowerCase()).sort();
        for(const prior of this.connectionStore.list(tenantId).filter(connection=>connection.provider==='twitch'&&connection.connectionId.startsWith('nebula-live-')))if(prior.desired)this.connectionStore.put({...prior,desired:false});
        const bindings=wanted.map(channelId=>({connectionId:`nebula-live-${channelId}`,channelId}));
        const joined=adapters.twitch.setChannels(tenantId,template.connectionId,bindings);
        return joined.filter(item=>item.channelId!==template.channelId.replace(/^#/,'').toLowerCase());
      }, presence:async(tenantId,players)=>{
        const connection=options.connections.find(connection=>connection.tenantId===tenantId&&connection.provider==="twitch");if(!connection)throw new Error("No Twitch connection for presence");
        let presenceToken:string|undefined, presenceClientId:string|undefined;
        if(isSharedSpaceMountainTwitchConnection(connection)&&process.env.TWITCH_BOT_TOKEN){
          const token=process.env.TWITCH_BOT_TOKEN.trim().replace(/^oauth:/i,"");
          const validation=await(fetchImpl??fetch)("https://id.twitch.tv/oauth2/validate",{headers:{Authorization:"OAuth "+token},signal:AbortSignal.timeout(10000)});
          if(validation.ok){const identity=await validation.json() as {client_id?:unknown};if(typeof identity.client_id==="string"){presenceToken=token;presenceClientId=identity.client_id;}}
        }else{
          const grant=await new SpmtChatProviderGrantSource(client).getGrant(connection);
          if(grant.status==="ready"&&grant.metadata?.clientId){presenceToken=grant.accessToken;presenceClientId=grant.metadata.clientId;}
        }
        if(!presenceToken||!presenceClientId)throw new Error("Shared Twitch bot grant unavailable for live-player presence");
        const liveUserIds:string[]=[],channelByUserId:Record<string,string>={};
        for(let offset=0;offset<players.length;offset+=100){const batch=players.slice(offset,offset+100),url=new URL("https://api.twitch.tv/helix/streams");for(const player of batch)url.searchParams.append("user_login",player.username);const response=await(fetchImpl??fetch)(url,{headers:{"client-id":presenceClientId,authorization:`Bearer ${presenceToken}`},signal:AbortSignal.timeout(10000)});if(!response.ok)throw new Error(`Twitch presence unavailable (${response.status})`);const payload=await response.json() as {data?:Array<{user_login:string}>};if(!Array.isArray(payload.data))throw new Error("Invalid Twitch presence snapshot");for(const stream of payload.data){const player=batch.find(player=>player.username.toLowerCase()===stream.user_login.toLowerCase());if(player){liveUserIds.push(player.userId);channelByUserId[player.userId]=stream.user_login;}}}
        return{liveUserIds,channelByUserId,observedAt:new Date().toISOString()};
      }, databasePath: options.nebulaArcade.databasePath, config: options.nebulaArcade.config, client: nebulaClient, executionTarget: options.executionTarget ?? parseExecutionTargetV1(process.env.STELLAR_EXECUTION_TARGET), simulation: options.operationMode === "read-only", egress: nebulaReplyEgress, ...(options.nebulaArcade.publicOrigin ? { discordDashboard: { egress: discordDashboard, publicOrigin: options.nebulaArcade.publicOrigin, ...(options.nebulaArcade.gameplayOrigin ? { gameplayOrigin: options.nebulaArcade.gameplayOrigin } : {}), webhookName: options.nebulaArcade.webhookName, ...(options.nebulaArcade.avatarUrl ? { avatarUrl: options.nebulaArcade.avatarUrl } : {}) } } : {}) });
      consumers.push(...this.nebulaArcade.consumers);
    }
    // One reply per public trigger: messages the public embed listener
    // owns (Stella/SPMT persona, !img, !gif, adult-mode probe) must not
    // also fire the StreamWeaver persona/donor consumers or the lounge
    // table. Commlink still records them (public memory source) and
    // Nebula keeps its own commands.
    const routedConsumers = consumers.map((consumer) =>
      consumer.id.startsWith("streamweaver.") || consumer.id === "lounge.commands"
        ? { ...consumer, accepts: (message: Parameters<ChatGatewayConsumerV1["accepts"]>[0]) =>
            !(message.provider === "discord" && parsePublicDiscordTrigger(message, process.env.DISCORD_CLIENT_ID, this.discordPublicAssistant?.cachedAliases() ?? [], { aliasAllowed: message.actor.providerUserId === (process.env.DEV_STORE_DISCORD_USER_ID || "767875979561009173") || message.actor.roles.includes("moderator") }))
            && consumer.accepts(message) }
        : consumer);
    this.gateway = new ChatGatewayRuntime(this.chatStore, routedConsumers, senders, observers,async mutation=>{await client.mutateCommlinkLiveChat(mutation.tenantId,mutation);await client.publishEvent(mutation.tenantId,"spmt.chat.message.mutated.v1",{schemaVersion:1,provider:mutation.provider,connectionId:mutation.connectionId,channelId:mutation.channelId,messageId:mutation.messageId,operation:mutation.operation,occurredAt:mutation.occurredAt},`chat-mutation:${mutation.provider}:${mutation.connectionId}:${mutation.channelId}:${mutation.messageId}:${mutation.operation}:${mutation.occurredAt}`);});
    connectedGateway = this.gateway;
    // Donor lounge song-unavailable notice receiver (loopback only; the
    // integrated Node 2 host proxies the exact donor path here).
    const songUnavailableSecret = (process.env.HEARMEOUT_WORKER_CREDENTIAL ?? "").trim();
    if (songUnavailableSecret) {
      this.songUnavailableServer = startLoungeSongUnavailableServer(new LoungeSongUnavailableRoute({
        secret: songUnavailableSecret,
        connections: options.connections,
        send: (message) => this.gateway.send(message),
      }), Number(process.env.LOUNGE_SONG_UNAVAILABLE_PORT ?? 3217));
    }
    const spmtGrantSource = new SpmtChatProviderGrantSource(client, options.operationMode === "read-only" ? { requiredScopes: { twitch: ["chat:read", "chat:edit"], discord: ["gateway", "messages:write"], kick: ["chat:read"] } } : {});
    const grantSource = {
      getGrant: async (connection: ProviderConnectionConfigV1) => {
        const sharedDiscordGrant = sharedDiscordBotGrant(connection, process.env.DISCORD_BOT_TOKEN);
        if (sharedDiscordGrant) return sharedDiscordGrant;
        if (!isSharedSpaceMountainTwitchConnection(connection)) return spmtGrantSource.getGrant(connection);
        const token = process.env.TWITCH_BOT_TOKEN?.trim().replace(/^oauth:/i, "");
        if (!token) return { status: "reauthorization-required" as const, reason: "The donor Twitch bot token is not configured." };
        const response = await (fetchImpl ?? fetch)("https://id.twitch.tv/oauth2/validate", { headers: { Authorization: "OAuth " + token }, signal: AbortSignal.timeout(10_000) });
        if (!response.ok) return { status: "reauthorization-required" as const, reason: "The donor Twitch bot token failed validation (HTTP " + response.status + ")." };
        const identity = await response.json() as { login?: unknown; client_id?: unknown; expires_in?: unknown; scopes?: unknown };
        const username = typeof identity.login === "string" ? identity.login.trim().toLowerCase() : "";
        const clientId = typeof identity.client_id === "string" ? identity.client_id : "";
        const expiresIn = Number(identity.expires_in);
        if (!username || !clientId || !Number.isFinite(expiresIn) || expiresIn <= 0) return { status: "reauthorization-required" as const, reason: "Twitch token validation returned incomplete bot identity metadata." };
        const scopes = Array.isArray(identity.scopes) ? identity.scopes.map(String) : [];
        if (!scopes.includes("chat:read") || !scopes.includes("chat:edit")) return { status: "reauthorization-required" as const, reason: "The donor Twitch token must include chat:read and chat:edit." };
        return { status: "ready" as const, accessToken: token, expiresAt: new Date(Date.now() + expiresIn * 1000).toISOString(), metadata: { username, clientId } };
      },
    };
    this.supervisor = new ChatProviderConnectionSupervisor(
      options.workerId,
      this.connectionStore,
      this.gateway,
      grantSource,
      adapters.drivers,
      30_000,
      async (envelope) => {
        // DMs are private: handle only owner-linked messages through Stellar,
        // and never persist them into the shared Commlink chat projection.
        if (envelope.provider === "discord" && !envelope.guildId) {
          await this.discordDmAssistant?.handle(envelope);
          return false;
        }
        // OAuth/provider connections are dynamic. Register the exact channel
        // observed by the live driver before consumer matching, so Nebula does
        // not depend on a deployment-time single-tenant/channel secret.
        this.nebulaArcade?.registerProviderConnection({
          tenantId: envelope.tenantId,
          provider: envelope.provider,
          connectionId: envelope.connectionId,
          channelId: envelope.channelId,
          desired: true,
        });
        return true;
      },
    );
    options.connections.forEach((connection) => this.connectionStore.put(connection));
    for(const tenantId of new Set(options.connections.map(connection=>connection.tenantId))){if(!options.nebulaArcade?.config.tenants.find(tenant=>tenant.tenantId===tenantId)?.autoJoinLivePlayers)for(const connection of this.connectionStore.list(tenantId))if(connection.provider==='twitch'&&connection.connectionId.startsWith('nebula-live-')&&connection.desired)this.connectionStore.put({...connection,desired:false});}
    this.tenants = [...new Set(options.connections.map((connection) => connection.tenantId))];
  }
  private async sendNebulaDeploymentProofOnce(){
    if(this.nebulaDeploymentProofSent||!(this.options.operationMode==="active"||this.options.liveIngressEnabled)||!this.nebulaArcade)return;
    const target=this.tenants.flatMap(tenantId=>this.connectionStore.list(tenantId))
      .find(connection=>connection.provider==="twitch"&&connection.desired&&
        connection.channelId.toLowerCase()==="mtman1987"&&connection.state==="connected");
    if(!target)return;
    try{
      const result=await this.gateway.send({schemaVersion:1,tenantId:target.tenantId,provider:"twitch",
        connectionId:target.connectionId,channelId:target.channelId,
        text:"Nebula Arcade deployment check: Twitch bot is connected and outbound chat is working.",
        idempotencyKey:`nebula-deployment-proof:${this.startedAt}:${target.connectionId}`});
      this.nebulaDeploymentProofSent=true;
      console.info(`[nebula-arcade] deployment proof sent to #mtman1987 (${result.providerMessageId})`);
    }catch(error){
      console.warn("[nebula-arcade] deployment proof send failed; will retry:",error instanceof Error?error.message:"unknown error");
    }
  }
  private applyDiscoveredConnection(c:ProviderConnectionConfigV1){
    const prior=this.connectionStore.get(c.tenantId,c.provider,c.connectionId);
    if(!prior||prior.desired!==c.desired||prior.channelId!==c.channelId||prior.providerAccountId!==c.providerAccountId)this.connectionStore.put(c);
    const configured=this.options.connections.findIndex(old=>old.tenantId===c.tenantId&&old.provider===c.provider&&old.connectionId===c.connectionId);
    if(configured<0)this.options.connections.push(c);else this.options.connections[configured]=c;
    if(!this.tenants.includes(c.tenantId))this.tenants.push(c.tenantId);
    this.nebulaArcade?.registerProviderConnection(c);
    if(c.desired)this.streamweaverImage?.addTenant(c.tenantId);
    if(c.desired)this.streamweaverAvatar?.addTenant(c.tenantId);
  }
  async ready() { await Promise.all([this.getAccessToken(), this.getStreamWeaverAccessToken?.(), this.getNebulaArcadeAccessToken?.()]); if(this.streamweaverClient&&this.tenants.length)await this.streamweaverClient.reportExecutionWorker({executionOwner:"streamweaver",workerId:`${this.options.workerId}-voice-egress`,executionTarget:this.options.executionTarget ?? parseExecutionTargetV1(process.env.STELLAR_EXECUTION_TARGET),state:"ready",capabilityIds:["streamweaver.voice-egress.v1"],tenantIds:this.tenants,providerHealthy:true,startedAt:this.startedAt,leaseMs:60_000,metrics:{completedJobs:0,failedJobs:0,inputUnits:0,outputUnits:0}});await Promise.all([this.streamweaverImage?.report(),this.streamweaverAvatar?.report()]);return { schemaVersion: 1 as const, workerId: this.options.workerId, operationMode: this.options.operationMode, liveIngressEnabled: this.options.liveIngressEnabled, egressMode: this.options.operationMode === "active" ? "provider" as const : "shadow" as const, shadowMessages: this.chatStore.countShadowMessages(), configuredConnections: this.options.connections.length, consumers: this.gateway.consumerIds() }; }
  listShadowMessages(tenantId:string,limit=200){return this.chatStore.listShadowMessages(tenantId,limit);}
  async reconcile() {
    // DM sweep (60s cadence inside; first call baselines at startup).
    await this.discordDmAssistant?.sweepIfDue().catch(() => undefined);
    await this.tiktok?.reconcile();
    if((this.options.operationMode==="active"||this.options.liveIngressEnabled)&&Date.now()-this.lastYouTubeSync>5000){this.lastYouTubeSync=Date.now();try{
      const result=await this.connectionClient.listYouTubeChatConnections();if(!Array.isArray(result.connections))throw new Error("YouTube connection discovery returned an invalid response");
      for(const c of result.connections)this.applyDiscoveredConnection(c);
    }catch(error){console.warn("[chat-gateway] YouTube provider discovery failed; will retry:",error instanceof Error?error.message:"unknown error");}}
    if((this.options.operationMode==="active"||this.options.liveIngressEnabled)&&Date.now()-this.lastTwitchBotSync>5000){this.lastTwitchBotSync=Date.now();try{
      const result=await this.connectionClient.listTwitchBotConnections();if(!Array.isArray(result.connections))throw Error("Invalid Twitch bot discovery");
      const wanted=new Set(result.connections.map(c=>c.tenantId+":"+c.connectionId));
      for(const tenant of this.tenants)for(const old of this.connectionStore.list(tenant))if(old.provider==="twitch"&&old.connectionId.startsWith("twitch-bot-")&&!wanted.has(tenant+":"+old.connectionId))this.applyDiscoveredConnection({...old,desired:false});
      for(const c of result.connections){
        for(const old of this.connectionStore.list(c.tenantId))if(old.provider==="twitch"&&old.channelId===c.channelId&&old.connectionId!==c.connectionId&&old.desired)this.applyDiscoveredConnection({...old,desired:false});
        this.applyDiscoveredConnection(c);
      }
    }catch(error){console.warn("[chat-gateway] Twitch bot provider discovery failed; will retry:",error instanceof Error?error.message:"unknown error");}}
    const connections = await this.supervisor.reconcile();
    await this.sendNebulaDeploymentProofOnce();
    const deliveries = { attempted: 0, delivered: 0, failed: 0 };
    for (const tenantId of new Set([...this.tenants, ...this.chatStore.listPendingTenants()])) {
      const report = await this.gateway.flush(tenantId);
      deliveries.attempted += report.attempted; deliveries.delivered += report.delivered; deliveries.failed += report.failed;
    }
    const mutations=await this.gateway.flushMutations();
    const streamweaver = await this.streamweaver?.reconcile();
    const voiceEgress = await this.drainStreamWeaverVoiceEgress();
    const commlinkForumEgress = await this.drainCommlinkForumEgress();
    const nebulaArcade = await this.nebulaArcade?.reconcile();
    return { schemaVersion: 1 as const, connections, deliveries, mutations, ...(streamweaver ? { streamweaver } : {}), ...(voiceEgress ? { voiceEgress } : {}), ...(commlinkForumEgress ? { commlinkForumEgress } : {}), ...(nebulaArcade ? { nebulaArcade } : {}) };
  }

  private async drainCommlinkForumEgress(limit=20){
    const report={observed:0,sent:0,failed:0};
    if(this.options.operationMode!=="active"||!this.tenants.length)return report;
    const workerId=`${this.options.workerId}-commlink-forum-egress`;
    const capabilityId="commlink.discord.forum-egress.v1";
    await this.connectionClient.reportExecutionWorker({executionOwner:"chat-gateway",workerId,executionTarget:this.options.executionTarget ?? parseExecutionTargetV1(process.env.STELLAR_EXECUTION_TARGET),state:"ready",capabilityIds:[capabilityId],tenantIds:this.tenants,providerHealthy:true,startedAt:this.startedAt,leaseMs:60_000,metrics:{completedJobs:0,failedJobs:0,inputUnits:0,outputUnits:0}});
    for(let index=0;index<limit;index+=1){
      const job=await this.connectionClient.claimAnyExecutionJob(workerId,this.options.executionTarget ?? parseExecutionTargetV1(process.env.STELLAR_EXECUTION_TARGET),{executionOwner:"chat-gateway",capabilityIds:[capabilityId],tenantIds:this.tenants,leaseMs:30_000});
      if(!job)break;
      report.observed+=1;
      try{
        const input=job.input,channelId=requiredInput(input.channelId,"channelId");
        const requestedConnectionId=input.connectionId===undefined||input.connectionId===""?undefined:requiredInput(input.connectionId,"connectionId");
        const candidates=this.connectionStore.list(job.tenantId).filter(item=>item.provider==="discord"&&item.desired&&item.channelId===channelId);
        const configured=requestedConnectionId?this.connectionStore.get(job.tenantId,"discord",requestedConnectionId):(candidates.length===1?candidates[0]:undefined);
        if(!configured||!configured.desired||configured.channelId!==channelId)throw new Error("The selected Discord parent channel must match exactly one active Chat Gateway connection");
        const connectionId=configured.connectionId;
        const threadId=input.threadId===undefined?undefined:requiredInput(input.threadId,"threadId");
        const operation=input.operation===undefined?"upsert":input.operation;
        if(operation==="archive-thread"){
          if(!threadId)throw new Error("Forum thread archive requires a thread ID");
          if(typeof input.archived!=="boolean")throw new Error("Forum thread archive flag is invalid");
          await this.discordDriver.setDiscordForumThreadArchived({tenantId:job.tenantId,connectionId,channelId,threadId,archived:input.archived});
          if(!job.leaseId)throw new Error("Commlink forum egress job lease is unavailable");
          await this.connectionClient.succeedExecutionJob(job.tenantId,job.id,workerId,job.leaseId,job.fencingEpoch,{schemaVersion:1,provider:"discord",operation:"archive-thread",threadId,archived:input.archived});
          report.sent+=1;continue;
        }else if(operation==="create-thread"){
          if(threadId)throw new Error("Forum thread creation must target a parent channel, not an existing thread");
          const name=boundedInput(input.name,"name",100),sourceContent=boundedInput(input.content,"content",1900);
          // Discord has no create-thread idempotency contract; reconcile a stable job marker first.
          const marker="||SPMT egress key: "+createHash("sha256").update(job.tenantId+":"+job.id).digest("hex").slice(0,24)+"||";
          const content=sourceContent.slice(0,Math.max(1,1890-marker.length))+"\n\n"+marker;
          if(!job.leaseId)throw new Error("Commlink forum egress job lease is unavailable");
          await this.connectionClient.heartbeatExecutionJob(job.tenantId,job.id,workerId,job.leaseId,job.fencingEpoch,{percent:25,message:"Preparing Discord forum thread create"},30_000);
          let heartbeatFailure:unknown;
          const heartbeatTimer=setInterval(()=>{void this.connectionClient.heartbeatExecutionJob(job.tenantId,job.id,workerId,job.leaseId!,job.fencingEpoch,{percent:60,message:"Discord forum thread create in progress"},30_000).then(()=>{heartbeatFailure=undefined;}).catch(error=>{heartbeatFailure=error;});},10_000);
          let created:{threadId:string;messageId:string};
          try{
            created=await this.discordDriver.createDiscordForumThread({tenantId:job.tenantId,connectionId,channelId,name,content,idempotencyMarker:marker});
            if(heartbeatFailure)throw new Error("Commlink forum egress lease heartbeat failed during Discord create");
            await this.connectionClient.heartbeatExecutionJob(job.tenantId,job.id,workerId,job.leaseId,job.fencingEpoch,{percent:90,message:"Discord forum thread found or created"},30_000);
          }finally{clearInterval(heartbeatTimer);}
          await this.connectionClient.succeedExecutionJob(job.tenantId,job.id,workerId,job.leaseId,job.fencingEpoch,{schemaVersion:1,provider:"discord",operation:"create-thread",threadId:created.threadId,messageId:created.messageId});
          report.sent+=1;continue;
        }else if(operation==="delete"){
          const messageId=requiredInput(input.messageId,"messageId"),transport=input.transport;
          if(transport!=="webhook"&&transport!=="bot")throw new Error("Discord forum delete transport is invalid");
          if(!this.discordDashboard.deleteDiscordMessage)throw new Error("Discord forum delete is not supported by the active provider adapter");
          await this.discordDashboard.deleteDiscordMessage({tenantId:job.tenantId,connectionId,channelId,...(threadId?{threadId}:{}),messageId,transport});
        }else if(operation==="upsert"){
          const title=boundedInput(input.title,"title",256),content=boundedInput(input.content,"content",3800),author=boundedInput(input.authorName,"authorName",100);
          const sourceUrl=input.sourceUrl===undefined?undefined:boundedInput(input.sourceUrl,"sourceUrl",2048);
          if(sourceUrl){const url=new URL(sourceUrl);if(url.protocol!=="https:"||url.username||url.password)throw new Error("Forum source URL must be credential-free HTTPS");}
          const previousMessageId=input.previousMessageId===undefined?undefined:requiredInput(input.previousMessageId,"previousMessageId");
          const previousTransport=input.previousTransport;
          if(previousTransport!==undefined&&previousTransport!=="webhook"&&previousTransport!=="bot")throw new Error("Discord forum previous transport is invalid");
          const suppliedPayload=input.payload&&typeof input.payload==="object"&&!Array.isArray(input.payload)?JSON.parse(JSON.stringify(input.payload)):undefined;
          if(suppliedPayload&&JSON.stringify(suppliedPayload).length>50_000)throw new Error("Commlink forum rich payload is too large");
          const payload=suppliedPayload?{...suppliedPayload,allowed_mentions:{parse:[]}}:{embeds:[{title,url:sourceUrl,description:content,color:5793266,fields:[],author:{name:`Originally posted by ${author}`},footer:{text:"SpaceMountain Commlink · Discord source attribution"},timestamp:new Date().toISOString()}],components:[],allowed_mentions:{parse:[]}};
          if(!Array.isArray(payload.embeds)||payload.embeds.length>10)throw new Error("Commlink forum embed payload is invalid");
          const result=await this.discordDashboard.upsertDiscordDashboard({schemaVersion:1,tenantId:job.tenantId,connectionId,channelId,...(threadId?{threadId}:{}),webhookName:"SpaceMountain Commlink",...(previousMessageId?{previousMessageId}:{}),...(previousTransport?{previousTransport}:{}),payload:payload as any});
          if(!job.leaseId)throw new Error("Commlink forum egress job lease is unavailable");
          await this.connectionClient.succeedExecutionJob(job.tenantId,job.id,workerId,job.leaseId,job.fencingEpoch,{schemaVersion:1,provider:"discord",providerMessageId:result.providerMessageId,transport:result.transport,operation:"upsert"});
          report.sent+=1;continue;
        }else throw new Error("Commlink forum egress operation is invalid");
        if(!job.leaseId)throw new Error("Commlink forum egress job lease is unavailable");
        await this.connectionClient.succeedExecutionJob(job.tenantId,job.id,workerId,job.leaseId,job.fencingEpoch,{schemaVersion:1,provider:"discord",operation:"delete"});
        report.sent+=1;
      }catch(error){
        const message=error instanceof Error?error.message:"Commlink forum egress failed";
        if(!job.leaseId)throw error;
        await this.connectionClient.failExecutionJob(job.tenantId,job.id,workerId,job.leaseId,job.fencingEpoch,"commlink_forum_egress_failed",message,!/invalid|not an active|not supported/i.test(message));
        report.failed+=1;
      }
    }
    return report;
  }

  private async drainStreamWeaverVoiceEgress(limit=20){const client=this.streamweaverClient;if(!client)return undefined;const report={observed:0,sent:0,failed:0};if(!this.tenants.length)return report;const workerId=`${this.options.workerId}-voice-egress`;await client.reportExecutionWorker({executionOwner:"streamweaver",workerId,executionTarget:this.options.executionTarget ?? parseExecutionTargetV1(process.env.STELLAR_EXECUTION_TARGET),state:"ready",capabilityIds:["streamweaver.voice-egress.v1"],tenantIds:this.tenants,providerHealthy:true,startedAt:this.startedAt,leaseMs:60_000,metrics:{completedJobs:0,failedJobs:0,inputUnits:0,outputUnits:0}});for(let index=0;index<limit;index+=1){const job=await client.claimAnyExecutionJob(workerId,this.options.executionTarget ?? parseExecutionTargetV1(process.env.STELLAR_EXECUTION_TARGET),{executionOwner:"streamweaver",capabilityIds:["streamweaver.voice-egress.v1"],leaseMs:30_000});if(!job)break;report.observed+=1;try{const input=job.input,destination=input.destination;if(destination!=="twitch"&&destination!=="discord")throw new Error("Voice egress destination is invalid");const connectionId=requiredInput(input.connectionId,"connectionId"),channelId=requiredInput(input.channelId,"channelId"),text=boundedInput(input.text,"text",5_000);const configured=this.options.connections.find((item)=>item.tenantId===job.tenantId&&item.provider===destination&&item.connectionId===connectionId&&item.channelId===channelId&&item.desired);if(!configured)throw new Error("The selected provider connection is no longer configured");const sent=await this.gateway.send({schemaVersion:1,tenantId:job.tenantId,provider:destination,connectionId,channelId,text,idempotencyKey:`streamweaver-voice-egress:${job.id}`});if(!job.leaseId)throw new Error("Voice egress job lease is unavailable");await client.succeedExecutionJob(job.tenantId,job.id,workerId,job.leaseId,job.fencingEpoch,{schemaVersion:1,provider:destination,providerMessageId:sent.providerMessageId});report.sent+=1;}catch(error){const message=error instanceof Error?error.message:"Voice egress failed";if(!job.leaseId)throw error;await client.failExecutionJob(job.tenantId,job.id,workerId,job.leaseId,job.fencingEpoch,"voice_egress_failed",message,!/invalid|no longer configured/i.test(message));report.failed+=1;}}return report;}
  async run(signal: AbortSignal) { await Promise.all([this.runGateway(signal),this.streamweaverImage?.run(signal)??Promise.resolve(),this.streamweaverAvatar?.run(signal)??Promise.resolve()]); }
  private async runGateway(signal:AbortSignal){
    let failures=0;
    while(!signal.aborted){
      try {
        await this.reconcile();
        failures=0;
        await pause(this.options.reconcileMs,signal);
      } catch(error) {
        failures+=1;
        const delayMs=Math.min(30_000,this.options.reconcileMs*2**Math.min(failures,5));
        const message=error instanceof Error?error.message:String(error);
        console.error(`Chat Gateway reconciliation temporarily unavailable; retrying in ${delayMs}ms: ${message}`);
        await pause(delayMs,signal);
      }
    }
  }
  async close() { this.songUnavailableServer?.close(); await this.tiktok?.close();await this.supervisor.stop(); this.discordDmAssistant?.close(); await this.nebulaArcade?.close(); await this.streamweaver?.close(); await this.generationSettings?.close();this.streamweaverAvatarSettings?.close(); this.connectionStore.close(); this.chatStore.close(); }
}

export function isSharedSpaceMountainDiscordConnection(connection: ProviderConnectionConfigV1) {
  return connection.provider === "discord" && connection.connectionId === SHARED_DISCORD_CONNECTION_ID;
}

/** Bot-token grant for the shared Discord session (DSH #802 pattern).
 * Returns undefined for non-shared connections; a missing token degrades
 * to unavailable (supervisor backoff), never a crash loop. */
export function sharedDiscordBotGrant(connection: ProviderConnectionConfigV1, token: string | undefined, now = Date.now()): ProviderGrantResultV1 | undefined {
  if (!isSharedSpaceMountainDiscordConnection(connection)) return undefined;
  const trimmed = token?.trim();
  if (!trimmed) return { status: "unavailable", reason: "The shared Discord bot token is not configured." };
  return { status: "ready", accessToken: trimmed, expiresAt: new Date(now + 6 * 60 * 60 * 1000).toISOString(), metadata: { authorizationScheme: "Bot" } };
}

function isSharedSpaceMountainTwitchConnection(connection: ProviderConnectionConfigV1) {
  const channel = (process.env.SPACEMOUNTAIN_TWITCH_CHANNEL || "mtman1987").trim().toLowerCase().replace(/^#/, "");
  const username = (process.env.TWITCH_BOT_USERNAME || "spacemountainlive").trim().toLowerCase();
  return connection.provider === "twitch" && connection.channelId.replace(/^#/, "").toLowerCase() === channel && connection.providerAccountId.trim().toLowerCase() === username;
}
function loopbackOrigin(value: string) { const url = new URL(value); const clean = !url.username && !url.password && url.pathname === "/" && !url.search && !url.hash; const loopback = ["127.0.0.1", "localhost", "::1"].includes(url.hostname); if (!clean || !(url.protocol === "https:" || (url.protocol === "http:" && loopback))) throw new Error("SPMT_ORIGIN must be a credential-free HTTPS origin or loopback HTTP origin"); return url.origin; }
function httpsOrigin(value: string, name: string) { const url = new URL(value); if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash) throw new Error(`${name} must be a credential-free HTTPS origin`); return url.origin; }
function httpsAssetUrl(value: string, name: string) { const url = new URL(value); if (url.protocol !== "https:" || url.username || url.password) throw new Error(`${name} must be a credential-free HTTPS URL`); return url.toString(); }
function requireId(value: string, name: string) { if (!value || !/^[A-Za-z0-9._:@/-]{1,300}$/.test(value)) throw new Error(`${name} is invalid`); }
function modelIdentifier(value:unknown,name:string){const result=String(value??"");if(!/^[A-Za-z0-9._:-]{1,160}$/.test(result))throw new Error(`${name} is invalid`);return result;}
function requiredInput(value:unknown,name:string){const result=String(value??"").trim();requireId(result,name);return result;}
function boundedInput(value:unknown,name:string,max:number){const result=String(value??"").trim();if(!result||result.length>max||/\0/.test(result))throw new Error(`${name} is invalid`);return result;}
function pause(ms: number, signal: AbortSignal) { return new Promise<void>((resolve) => { if (signal.aborted) return resolve(); const timer = setTimeout(resolve, ms); signal.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true }); }); }
