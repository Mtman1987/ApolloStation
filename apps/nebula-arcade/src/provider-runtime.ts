import { NebulaMediaDelivery } from "./media-delivery.js";
import { SqliteNebulaNetwork } from "./arcade-network.js";
import { SqliteNebulaTabletopRuntime } from "./tabletop-runtime.js";
import { AsyncNebulaTabletopRuntime } from "./async-tabletop-runtime.js";
const isNebulaTabletopTursoMode = (mode: string): boolean => mode === "turso";
import { SqliteNebulaGameInputStore } from "./game-inputs.js";
import { AsyncNebulaGameInputStore } from "./async-game-input-store.js";
import { readFileSync } from "node:fs";
import { basename, isAbsolute } from "node:path";
import type { ExecutionTargetV1, NormalizedChatDeliveryV1, NormalizedChatMessageV1, OutboundChatMessageV1 } from "@spmt/contracts";
import type { SpmtClient } from "@spmt/sdk";
import { SqliteNebulaGameActionStore, validateNebulaGameAction } from "./game-actions.js";
import { AsyncNebulaGameActionStore } from "./async-game-action-store.js";
import { NEBULA_ARCADE_GAMES, parseNebulaMessage, resolveNebulaCommand, type NebulaCommandTargetV1 } from "./game-hub.js";
import { NEBULA_CONTINUATION_GAMES, nebulaGuideReplies } from "./game-guide.js";
import { SqliteNebulaArcadeActivityStore } from "./arcade-activity.js";
import { AsyncNebulaArcadeActivityStore } from "./async-arcade-activity-store.js";
import { awardNebulaCheckinBonus, claimNebulaGameCommand, getNebulaGameStats, getOrCreateNebulaPlayer, joinNebulaGame, leaveNebulaGame, normalizeNebulaPlayerId, recordNebulaGameChatActivity, resolveNebulaChannelGameIds, setNebulaChannelGameRunning } from "./game-runtime.js";
import { SqliteNebulaGameRuntimeStore } from "./game-runtime-store.js";
import { AsyncNebulaGameRuntimeStore } from "./async-game-runtime-store.js";
import { buildNebulaDiscordDashboard, nebulaDiscordDashboardSignature, SqliteNebulaDiscordDashboardStore, type NebulaDiscordDashboardEgressV1 } from "./discord-dashboard.js";
import { isNebulaChannelOptedOut, NebulaTagExperienceService, SqliteNebulaTagExperienceStore } from "./nebula-tag-experience.js";
import { NebulaTagRuntime, SqliteNebulaTagStore } from "./nebula-tag-runtime.js";
import { evaluateNebulaTagProviderReward } from "./nebula-tag.js";
import { AsyncNebulaTagRecordStore, type AsyncNebulaTagSettings } from "./async-tag-record-store.js";
import { AsyncNebulaTagRuntime } from "./async-nebula-tag-runtime.js";
import { NebulaMosaicRuntime } from "./mosaic-runtime.js";
import { createStreamWeaverMosaicGenerator } from "./mosaic-generation.js";

export interface NebulaArcadeProviderChannelV1 {
  provider: "twitch" | "discord" | "kick" | "youtube";
  connectionId: string;
  channelId: string;
  stateChannelId: string;
  enabledGameIds: string[];
  /** Shared-bot Discord: channelId is the guild marker and play is
   * guild-wide on one gateway session; replies use the origin channel. */
  guildWide?: boolean;
  /** Optional dashboard/announcement channel; play stays guild-wide. */
  dashboardChannelId?: string;
}
export interface NebulaArcadeProviderTenantV1 { tenantId: string; pinUserId?: string; channels: NebulaArcadeProviderChannelV1[]; supportChannelId?:string; packChannelId?:string; autoJoinLivePlayers?:boolean; }
export interface NebulaArcadeProviderConfigV1 { schemaVersion: 1; revision: string; tenants: NebulaArcadeProviderTenantV1[]; }
export interface NebulaArcadeProviderEnvironmentV1 { runtimeMode: "production" | "sandbox"; databasePath: string; configPath: string; credential: string; config: NebulaArcadeProviderConfigV1; }
export interface NebulaArcadeProviderEgressV1 { send(message: OutboundChatMessageV1): Promise<{ providerMessageId: string }>; }

const GAME_IDS = new Set(NEBULA_ARCADE_GAMES.map((game) => game.id));
const JOIN_COMMANDS = new Set(["pack","quackpack","card","chaos","garden","grow","wars","chicken","hatch","symphony","harmony","colors","parade","rain","tower","memory","pet","race","phrase","pixel","rhythm","treasure","chain","storm"]);

export function loadNebulaArcadeProviderConfig(path: string): NebulaArcadeProviderConfigV1 {
  if (!isAbsolute(path)) throw new Error("NEBULA_ARCADE_RUNTIME_CONFIG_PATH must be absolute");
  let value: unknown;
  try { value = JSON.parse(readFileSync(path, "utf8")); }
  catch { throw new Error("Nebula Arcade provider config must be readable JSON"); }
  return validateNebulaArcadeProviderConfig(value);
}

export function validateNebulaArcadeProviderEnvironment(environment: NodeJS.ProcessEnv): NebulaArcadeProviderEnvironmentV1 {
  const runtimeMode = environment.SPMT_RUNTIME_MODE === "sandbox" ? "sandbox" : "production";
  const databasePath = environment.NEBULA_ARCADE_DATABASE_PATH ?? "";
  const configPath = environment.NEBULA_ARCADE_RUNTIME_CONFIG_PATH ?? "";
  const credential = environment.NEBULA_ARCADE_WORKER_CREDENTIAL ?? "";
  if (!databasePath || !isAbsolute(databasePath)) throw new Error("NEBULA_ARCADE_DATABASE_PATH must be absolute");
  if (!configPath || !isAbsolute(configPath)) throw new Error("NEBULA_ARCADE_RUNTIME_CONFIG_PATH must be absolute");
  if (credential.length < 32) throw new Error("A 32+ character NEBULA_ARCADE_WORKER_CREDENTIAL is required");
  const config = loadNebulaArcadeProviderConfig(configPath);
  if (runtimeMode === "sandbox") {
    if (environment.SPMT_OUTBOUND_MODE !== "disabled") throw new Error("Sandbox Nebula Arcade requires SPMT_OUTBOUND_MODE=disabled");
    if (!basename(databasePath).toLowerCase().includes("sandbox")) throw new Error("Sandbox Nebula Arcade requires a sandbox-named database");
    if (!basename(configPath).toLowerCase().includes("sandbox")) throw new Error("Sandbox Nebula Arcade requires a sandbox-named runtime config");
    if (config.tenants.length) throw new Error("Sandbox Nebula Arcade rejects live provider tenants");
  }
  return { runtimeMode, databasePath, configPath, credential, config };
}

export class NebulaArcadeProviderRuntime {
  readonly consumers;
  private readonly media:NebulaMediaDelivery;
  private readonly network:SqliteNebulaNetwork;
  private readonly tabletop: SqliteNebulaTabletopRuntime | AsyncNebulaTabletopRuntime;
  private readonly tabletopReady: Promise<void>;
  private readonly inputStore: SqliteNebulaGameInputStore | AsyncNebulaGameInputStore;
  private readonly inputStoreReady: Promise<void>;
  private readonly activity: SqliteNebulaArcadeActivityStore | AsyncNebulaArcadeActivityStore;
  private readonly activityReady: Promise<void>;
  private readonly tagStore: SqliteNebulaTagStore | AsyncNebulaTagRecordStore;
  private readonly experienceStore: SqliteNebulaTagExperienceStore;
  private readonly gameStore: SqliteNebulaGameRuntimeStore | AsyncNebulaGameRuntimeStore;
  private readonly gameStoreReady: Promise<void>;
  private readonly actionStore: SqliteNebulaGameActionStore | AsyncNebulaGameActionStore;
  private readonly actionStoreReady: Promise<void>;
  private readonly mosaicRuntime: NebulaMosaicRuntime;
  private readonly mosaicReady: Promise<void>;
  private readonly dashboardStore?: SqliteNebulaDiscordDashboardStore;
  private readonly tagRuntime: NebulaTagRuntime | AsyncNebulaTagRuntime;
  private readonly tagReady: Promise<void>;
  private readonly experiences = new Map<string, NebulaTagExperienceService>();
  private readonly channels = new Map<string, NebulaArcadeProviderChannelV1>();
  private readonly dashboardSignatures = new Map<string, string>();
  private closed = false;
  constructor(private readonly options: { databasePath: string; config: NebulaArcadeProviderConfigV1; client: SpmtClient; egress: NebulaArcadeProviderEgressV1; onLiveChannels?: (tenantId:string,channels:string[])=>Promise<Array<{connectionId:string;channelId:string}>>; presence?: (tenantId:string,players:Array<{userId:string;username:string}>)=>Promise<{liveUserIds:string[];channelByUserId:Record<string,string>;observedAt:string}>; simulation?: boolean; executionTarget?: ExecutionTargetV1; publicOrigin?: string; discordDashboard?: { egress: NebulaDiscordDashboardEgressV1; publicOrigin: string; gameplayOrigin?: string; webhookName?: string; avatarUrl?: string }; now?: () => string }) {
    this.network = new SqliteNebulaNetwork(options.databasePath);
    const gameRuntimeStoreMode = process.env.NEBULA_ARCADE_GAME_RUNTIME_STORE ?? "sqlite";
    if (gameRuntimeStoreMode !== "sqlite" && gameRuntimeStoreMode !== "turso" && gameRuntimeStoreMode !== "dev-store") throw new Error("NEBULA_ARCADE_GAME_RUNTIME_STORE must be sqlite, turso or dev-store");
    if (gameRuntimeStoreMode === "turso" && (!process.env.NEBULA_ARCADE_GAME_RUNTIME_TURSO_DATABASE_URL || !process.env.NEBULA_ARCADE_GAME_RUNTIME_TURSO_AUTH_TOKEN)) throw new Error("NEBULA_ARCADE_GAME_RUNTIME_STORE=turso requires NEBULA_ARCADE_GAME_RUNTIME_TURSO_DATABASE_URL and NEBULA_ARCADE_GAME_RUNTIME_TURSO_AUTH_TOKEN");
    const tabletopStoreMode = process.env.NEBULA_ARCADE_TABLETOP_STORE ?? "sqlite";
    if (tabletopStoreMode !== "sqlite" && tabletopStoreMode !== "turso" && tabletopStoreMode !== "dev-store") throw new Error("NEBULA_ARCADE_TABLETOP_STORE must be sqlite, turso or dev-store");
    if (isNebulaTabletopTursoMode(tabletopStoreMode)) throw new Error("Nebula tabletop Turso mode is gated until the coupled arcade-network outbox and blacklist transactions are migrated; enabling tabletop alone would split durable state");
    if (tabletopStoreMode === "turso" && (!process.env.NEBULA_ARCADE_GAME_RUNTIME_TURSO_DATABASE_URL || !process.env.NEBULA_ARCADE_GAME_RUNTIME_TURSO_AUTH_TOKEN)) throw new Error("NEBULA_ARCADE_TABLETOP_STORE=turso requires the Nebula game-runtime Turso URL and token");
    const asyncTabletopStore = tabletopStoreMode !== "sqlite" ? new AsyncNebulaTabletopRuntime({ mode: tabletopStoreMode as "turso" | "dev-store", url: process.env.NEBULA_ARCADE_GAME_RUNTIME_TURSO_DATABASE_URL!, authToken: process.env.NEBULA_ARCADE_GAME_RUNTIME_TURSO_AUTH_TOKEN! }) : undefined;
    this.tabletop = asyncTabletopStore ?? new SqliteNebulaTabletopRuntime(options.databasePath);
    this.tabletopReady = asyncTabletopStore ? asyncTabletopStore.initialize() : Promise.resolve();
    this.media=new NebulaMediaDelivery({databasePath:options.databasePath,client:options.client,...(asyncTabletopStore?{tabletop:asyncTabletopStore}:{}),...(options.executionTarget?{executionTarget:options.executionTarget}:{}),...((options.publicOrigin??options.discordDashboard?.publicOrigin)?{publicOrigin:options.publicOrigin??options.discordDashboard!.publicOrigin}:{}),...(options.discordDashboard?{egress:options.discordDashboard.egress}:{}),...(options.now?{now:options.now}:{})});
    const asyncInputStore = gameRuntimeStoreMode !== "sqlite" ? new AsyncNebulaGameInputStore({ mode: gameRuntimeStoreMode as "turso" | "dev-store", url: process.env.NEBULA_ARCADE_GAME_RUNTIME_TURSO_DATABASE_URL!, authToken: process.env.NEBULA_ARCADE_GAME_RUNTIME_TURSO_AUTH_TOKEN! }) : undefined;
    this.inputStore = asyncInputStore ?? new SqliteNebulaGameInputStore(options.databasePath);
    this.inputStoreReady = asyncInputStore ? asyncInputStore.initialize() : Promise.resolve();
    const asyncActivityStore = gameRuntimeStoreMode !== "sqlite" ? new AsyncNebulaArcadeActivityStore({ mode: gameRuntimeStoreMode as "turso" | "dev-store", url: process.env.NEBULA_ARCADE_GAME_RUNTIME_TURSO_DATABASE_URL!, authToken: process.env.NEBULA_ARCADE_GAME_RUNTIME_TURSO_AUTH_TOKEN! }) : undefined;
    const activityStore = asyncActivityStore ?? new SqliteNebulaArcadeActivityStore(options.databasePath);
    this.activity = activityStore;
    this.activityReady = (async () => { if (asyncActivityStore) await asyncActivityStore.initialize(); for (const tenant of options.config.tenants) for (const channel of tenant.channels) await activityStore.configure(tenant.tenantId, channel.stateChannelId, channel.enabledGameIds); })();
    const tagStoreMode = process.env.NEBULA_ARCADE_TAG_STORE ?? "sqlite";
    if (tagStoreMode !== "sqlite" && tagStoreMode !== "turso" && tagStoreMode !== "dev-store") throw new Error("NEBULA_ARCADE_TAG_STORE must be sqlite, turso or dev-store");
    if (tagStoreMode === "turso" && (!process.env.NEBULA_ARCADE_TURSO_DATABASE_URL || !process.env.NEBULA_ARCADE_TURSO_AUTH_TOKEN)) throw new Error("NEBULA_ARCADE_TAG_STORE=turso requires NEBULA_ARCADE_TURSO_DATABASE_URL and NEBULA_ARCADE_TURSO_AUTH_TOKEN");
    const asyncTagStore = tagStoreMode !== "sqlite"
      ? new AsyncNebulaTagRecordStore({ mode: tagStoreMode as "turso" | "dev-store", url: process.env.NEBULA_ARCADE_TURSO_DATABASE_URL!, authToken: process.env.NEBULA_ARCADE_TURSO_AUTH_TOKEN! })
      : undefined;
    this.tagStore = asyncTagStore ?? new SqliteNebulaTagStore(options.databasePath);
    this.tagReady = asyncTagStore
      ? asyncTagStore.initialize().then(async () => {
          for (const tenant of options.config.tenants) {
            const legacy = this.network.settings(tenant.tenantId, "@arcade", "tag");
            const keys = ["tagSuccessPoints", "taggedPenaltyPoints", "immunityMinutes", "rotateMinutes", "forceMinutes"] as const;
            const settings = Object.fromEntries(keys.filter((key) => Number.isSafeInteger(legacy[key])).map((key) => [key, Number(legacy[key])])) as AsyncNebulaTagSettings;
            if (Object.keys(settings).length) await asyncTagStore.importSettings(tenant.tenantId, settings, "sqlite-nebula-tag-settings-v1");
          }
        })
      : Promise.resolve();
    this.experienceStore = new SqliteNebulaTagExperienceStore(options.databasePath);
    const asyncGameStore = gameRuntimeStoreMode !== "sqlite" ? new AsyncNebulaGameRuntimeStore({ mode: gameRuntimeStoreMode as "turso" | "dev-store", url: process.env.NEBULA_ARCADE_GAME_RUNTIME_TURSO_DATABASE_URL!, authToken: process.env.NEBULA_ARCADE_GAME_RUNTIME_TURSO_AUTH_TOKEN! }) : undefined;
    this.gameStore = asyncGameStore ?? new SqliteNebulaGameRuntimeStore(options.databasePath);
    this.gameStoreReady = asyncGameStore ? asyncGameStore.initialize() : Promise.resolve();
    const asyncActionStore = gameRuntimeStoreMode !== "sqlite" ? new AsyncNebulaGameActionStore({ mode: gameRuntimeStoreMode as "turso" | "dev-store", url: process.env.NEBULA_ARCADE_GAME_RUNTIME_TURSO_DATABASE_URL!, authToken: process.env.NEBULA_ARCADE_GAME_RUNTIME_TURSO_AUTH_TOKEN! }) : undefined;
    this.actionStore = asyncActionStore ?? new SqliteNebulaGameActionStore(options.databasePath);
    this.actionStoreReady = asyncActionStore ? asyncActionStore.initialize() : Promise.resolve();
    this.mosaicRuntime = new NebulaMosaicRuntime(options.databasePath, createStreamWeaverMosaicGenerator(), { requestXpCost: Math.max(0, Math.floor(Number(process.env.MOSAIC_REQUEST_XP_COST || 0))), spendXp: (tenantId, userId, amount, eventType, idempotencyKey, metadata) => options.client.spendXp(tenantId, userId, amount, eventType, idempotencyKey, metadata), awardXp: (tenantId, userId, delta, reason, idempotencyKey, awardOptions) => options.client.awardXp(tenantId, userId, delta, reason, idempotencyKey, awardOptions) });
    this.mosaicReady = this.mosaicRuntime.initialize();
    if (options.discordDashboard) this.dashboardStore = new SqliteNebulaDiscordDashboardStore(options.databasePath);
    this.tagRuntime = asyncTagStore
      ? new AsyncNebulaTagRuntime(asyncTagStore, options.client)
      : new NebulaTagRuntime(this.tagStore as SqliteNebulaTagStore, options.client);
    for (const tenant of options.config.tenants) {
      this.experiences.set(tenant.tenantId, new NebulaTagExperienceService(this.tagRuntime, this.experienceStore, tenant.pinUserId ?? "", options.now));
      for (const channel of tenant.channels) {
        this.channels.set(channelKey(tenant.tenantId, channel.provider, channel.connectionId, channel.channelId), channel);

      }
    }
    this.consumers = [{
      id: "nebula.arcade.provider-ingress" as const,
      accepts: (message: NormalizedChatMessageV1) => !message.actor.isBot && Boolean(this.resolveChannel(message)),
      deliver: (delivery: NormalizedChatDeliveryV1) => this.deliver(delivery),
    }];
  }
  /** Register OAuth-discovered Chat Gateway connections without requiring deployment-time tenant IDs. */
  registerProviderConnection(connection:{tenantId:string;provider:"twitch"|"discord"|"kick"|"youtube";connectionId:string;channelId:string;desired:boolean}){
    const tenantId=connection.tenantId;
    let tenant=this.options.config.tenants.find(item=>item.tenantId===tenantId);
    if(!connection.desired){
      if(tenant){
        tenant.channels=tenant.channels.filter(channel=>!(channel.provider===connection.provider&&channel.connectionId===connection.connectionId&&channel.channelId===connection.channelId));
        this.channels.delete(channelKey(tenantId,connection.provider,connection.connectionId,connection.channelId));
      }
      return;
    }
    if(!tenant){
      tenant={tenantId,channels:[]};
      this.options.config.tenants.push(tenant);
      this.experiences.set(tenantId,new NebulaTagExperienceService(this.tagRuntime,this.experienceStore,"",this.options.now));
    }
    // A guild-wide channel already covers every origin channel on this
    // connection; registering per-channel would fork the shared state.
    if(tenant.channels.some(channel=>channel.provider===connection.provider&&channel.connectionId===connection.connectionId&&channel.guildWide))return;
    const existing=tenant.channels.find(channel=>channel.provider===connection.provider&&channel.connectionId===connection.connectionId&&channel.channelId===connection.channelId);
    const channel:NebulaArcadeProviderChannelV1=existing??{
      provider:connection.provider,connectionId:connection.connectionId,channelId:connection.channelId,
      stateChannelId:connection.channelId,enabledGameIds:NEBULA_ARCADE_GAMES.map(game=>game.id)
    };
    if(!existing){
      tenant.channels.push(channel);
      this.activity.configure(tenantId, channel.stateChannelId, channel.enabledGameIds);
    }
    this.channels.set(channelKey(tenantId,channel.provider,channel.connectionId,channel.channelId),channel);
  }
  async awardCheckinBonus(input:{tenantId:string;awardId:string;channel:string;userId:string;username?:string;displayName?:string;occurredAt?:string}){
    if(!this.options.config.tenants.some(tenant=>tenant.tenantId===input.tenantId))throw new Error("Nebula Arcade tenant is not configured for this check-in bonus");
    const at=input.occurredAt?new Date(input.occurredAt):new Date();
    if(!Number.isFinite(at.getTime()))throw new Error("Nebula check-in bonus timestamp is invalid");
    await this.gameStoreReady;
    const result=(await this.gameStore.update(input.tenantId,state=>awardNebulaCheckinBonus(state,input,at),"default",at)).result;
    return result;
  }
  async reconcile() {
    await Promise.all([this.mosaicReady, this.tagReady, this.gameStoreReady, this.actionStoreReady, this.activityReady, this.inputStoreReady, this.tabletopReady]);
    const delivery = { attempted: 0, delivered: 0, failed: 0 };
    for (const tenant of this.options.config.tenants) {
      await this.flushAnnouncements(tenant.tenantId);
      await this.media.flush(tenant.tenantId,tenant.channels.flatMap(channel=>channel.guildWide?(channel.dashboardChannelId?[{...channel,channelId:channel.dashboardChannelId}]:[]):[channel]),tenant.supportChannelId,tenant.packChannelId);
      const report = await this.tagRuntime.flushPending(tenant.tenantId);
      delivery.attempted += report.attempted; delivery.delivered += report.delivered; delivery.failed += report.failed;
    }
    const rotations:unknown[]=[];
    for(const tenant of this.options.config.tenants){
      let presence=this.network.presence(tenant.tenantId,Date.parse(this.options.now?.()??new Date().toISOString()));
      if(this.options.presence && (!presence||Date.now()-Date.parse(presence.observedAt)>60000)){
        try{const tagState=await this.tagRuntime.getState(tenant.tenantId);const snapshot=await this.options.presence(tenant.tenantId,Object.values(tagState.state.players).filter(player=>player.eligible!==false));this.network.recordPresence(tenant.tenantId,snapshot);presence=snapshot;
        if(tenant.autoJoinLivePlayers&&this.options.onLiveChannels){const liveTagState=await this.tagRuntime.getState(tenant.tenantId);const wanted=snapshot.liveUserIds.filter(id=>!this.network.blocked(tenant.tenantId,id,liveTagState.state.players[id]?.username??'',snapshot.channelByUserId[id])).map(id=>snapshot.channelByUserId[id]!).filter(Boolean),connected=await this.options.onLiveChannels(tenant.tenantId,wanted),seed=tenant.channels.find(channel=>channel.provider==='twitch'&&!channel.connectionId.startsWith('nebula-live-'));
          if(seed){for(const old of tenant.channels.filter(channel=>channel.connectionId.startsWith('nebula-live-')))this.channels.delete(channelKey(tenant.tenantId,old.provider,old.connectionId,old.channelId));tenant.channels=tenant.channels.filter(channel=>!channel.connectionId.startsWith('nebula-live-'));for(const item of connected){const next={...seed,...item,stateChannelId:item.channelId};tenant.channels.push(next);this.channels.set(channelKey(tenant.tenantId,next.provider,next.connectionId,next.channelId),next);await this.activity.configure(tenant.tenantId,next.stateChannelId,next.enabledGameIds);}}
        }
        }catch{/* Keep the last fresh observation; a failed poll never means offline. */}
      }
      for (const mosaicChannel of tenant.channels) {
        if (resolveNebulaChannelGameIds(await this.gameStore.get(tenant.tenantId), mosaicChannel.stateChannelId, mosaicChannel.enabledGameIds).includes("pixelbattle")) {
          void this.mosaicRuntime.processNext(tenant.tenantId, mosaicChannel.stateChannelId).catch(() => undefined);
        }
      }
      const gameState=await this.gameStore.get(tenant.tenantId);
      const channel=tenant.channels.find(channel=>resolveNebulaChannelGameIds(gameState,channel.stateChannelId,channel.enabledGameIds).includes("tag")&&!isNebulaChannelOptedOut(this.experienceStore,tenant.tenantId,channel.channelId,channel.stateChannelId));
      if(presence&&channel){const rotation=await this.tagRuntime.reconcileRotation({tenantId:tenant.tenantId,channelId:channel.channelId,now:this.options.now?.()??new Date().toISOString(),liveUserIds:presence.liveUserIds});rotations.push(rotation);if("result" in rotation&&rotation.result.status==="applied"&&!("rotation" in rotation&&rotation.rotation.silent))await this.announce(tenant.tenantId,rotation.result.commandId,rotation.result.message);}
    }
    const dashboard = await this.publishDashboards(false);
    return { schemaVersion: 1 as const, configuredTenants: this.options.config.tenants.length, configuredChannels: this.channels.size, tagDelivery: delivery, dashboard, rotation: rotations.length?{status:"reconciled",results:rotations}:{status:"presence-required",reason:"Automatic Tag rotation is fenced until a fresh canonical presence snapshot is available."} };
  }
  async close() {
    if (this.closed) return;
    this.closed = true;
    await Promise.all([this.mosaicReady, this.tagReady, this.gameStoreReady, this.actionStoreReady, this.activityReady, this.inputStoreReady, this.tabletopReady]);
    this.media.close();this.network.close();await this.tabletop.close(); await this.inputStore.close(); await this.activity.close(); this.dashboardStore?.close(); await this.actionStore.close(); await this.mosaicRuntime.close(); await this.gameStore.close(); this.experienceStore.close(); await this.tagStore.close();
  }
  private async deliver(delivery: NormalizedChatDeliveryV1) {
    await Promise.all([this.mosaicReady, this.tagReady, this.gameStoreReady, this.actionStoreReady, this.activityReady, this.inputStoreReady, this.tabletopReady]);
    if (this.closed) throw new Error("Nebula Arcade provider runtime is closed");
    const message=delivery.message, channel=this.resolveChannel(message), experience=this.experiences.get(message.tenantId);
    if (!channel || !experience || message.actor.isBot) return;
    const channelIds=[...new Set([message.sourceChannelId??message.channelId,message.channelId,channel.stateChannelId])];
    if (isNebulaChannelOptedOut(this.experienceStore,message.tenantId,...channelIds)) return;
    const providerIdentity=providerActorId(message),explicitPlayerRejoin=parseNebulaMessage(message.text)?.command==="join"&&!parseNebulaMessage(message.text)?.gameId;if(this.network.blocked(message.tenantId,actorId(message),message.actor.username,channel.stateChannelId,explicitPlayerRejoin)||(providerIdentity!==actorId(message)&&this.network.blocked(message.tenantId,providerIdentity,message.actor.username,channel.stateChannelId,explicitPlayerRejoin)))return;
    if(message.supportEvent){
      const event=message.supportEvent,state=(await this.tagRuntime.getState(message.tenantId)).state,user=tagActorId(message),presence=this.network.presence(message.tenantId,Date.parse(message.occurredAt));
      const reward=evaluateNebulaTagProviderReward({kind:event.kind,amount:event.amount,channelId:channel.stateChannelId,userId:user,recentlyLive:Boolean(presence?.liveUserIds.includes(user)),occurredAt:message.occurredAt});
      if(state.players[user]?.eligible!==false&&state.players[user]&&reward.grantPass){
        const result=await this.tagRuntime.execute({schemaVersion:1,tenantId:message.tenantId,channelId:channel.stateChannelId,commandId:`support-event:${message.provider}:${message.messageId}`,actorUserId:"system:nebula-support",isModerator:true,kind:"grant-pass",targetUserId:user,occurredAt:message.occurredAt});if(result.result.status==="applied")await this.reply(message,delivery.deliveryId,"support-pass",result.result.message);
      }
      if(!parseNebulaMessage(message.text))return;
    }
    const now=Date.parse(message.occurredAt),actor=gameActorId(message),choiceKey=`${messageKey(message)}\0${actor}`;
    const pendingChoice=await this.activity.choice(message.tenantId,choiceKey,actor,now);
    const rawChoice=/^\d+$/.test(String(message.text||"").trim())&&pendingChoice;
    const parsed=parseNebulaMessage(rawChoice?`spmt ${String(message.text||"").trim()}`:message.text);
    if ((parsed?.command==="optout"||parsed?.command==="opt-out") && (!parsed.gameId || parsed.gameId==="tag")) {
      const outcome=await experience.ingest(toTagMessage(message,"spmt optout"));
      if(outcome.kind==="reply") {
        // A shared-chat source is a separate room, not a receiving-channel alias.
        if(outcome.code==="channel-opted-out" && (!message.sourceChannelId || message.sourceChannelId===message.channelId)) this.experienceStore.optOutChannel(message.tenantId,channel.stateChannelId,message.occurredAt);
        await this.reply(message,delivery.deliveryId,outcome.code,outcome.message);
      }
      return;
    }
    await this.activity.observe(message.tenantId,channel.stateChannelId,actor,message.text,now);
    const activeIds=resolveNebulaChannelGameIds(await this.gameStore.get(message.tenantId),channel.stateChannelId,channel.enabledGameIds);
    if (activeIds.includes("pixelbattle")) {
      const mosaic = await this.mosaicRuntime.handle({
        tenantId: message.tenantId, channel: channel.stateChannelId, playerId: actor,
        username: message.actor.username, displayName: message.actor.displayName ?? message.actor.username,
        text: message.text, moderator: message.actor.roles.some((role) => role === "moderator" || role === "broadcaster"), requestId: delivery.deliveryId, now,
      });
      if (mosaic.handled) { if (mosaic.reply) await this.reply(message, delivery.deliveryId, "mosaic", mosaic.reply); if(message.provider==="discord")await this.publishDashboard(message.tenantId,channel,true).catch(()=>undefined); return; }
    }
    if(!parsed || !parsed.body){if(!parsed){const tagState=await this.tagRuntime.getState(message.tenantId);if(tagState.state.players[tagActorId(message)]?.eligible!==false&&tagState.state.players[tagActorId(message)])await this.tagRuntime.ingest(toTagMessage(message,message.text));}return;}
    if(!parsed.gameId && ["join","leave"].includes(parsed.command)){
      const enrolled=parsed.command==="join",tagActor=message.provider==="twitch"&&/^\d+$/.test(message.actor.providerUserId)?tagActorId(message):actor;
      this.network.blacklist(message.tenantId,"player",tagActor,!enrolled,enrolled?"explicit Twitch rejoin":"explicit Twitch leave",message.occurredAt);
      this.network.enroll(tagActor,enrolled,message.occurredAt);
      await this.gameStore.update(message.tenantId,state=>{for(const gameId of NEBULA_ARCADE_GAMES.map(game=>game.id))if(enrolled)joinNebulaGame(state,{userId:actor,username:message.actor.username,displayName:message.actor.displayName,gameId},new Date(message.occurredAt));else leaveNebulaGame(state,actor,gameId,new Date(message.occurredAt));});
      if(activeIds.includes("tag")){const state=(await this.tagRuntime.getState(message.tenantId)).state;if(enrolled&&!state.players[tagActorId(message)]||!enrolled&&state.players[tagActorId(message)])await experience.ingest(toTagMessage(message,`spmt ${parsed.command}`));}
      if(message.provider==="discord"&&activeIds.includes("tag"))await this.publishDashboard(message.tenantId,channel,true).catch(()=>undefined);
      for(const gameId of activeIds)await this.activity.membership(message.tenantId,channel.stateChannelId,actor,gameId,enrolled,now);
      await this.reply(message,delivery.deliveryId,"arcade-enrollment",enrolled?"You joined the Nebula Arcade player pool across chats. Play any active game with spmt. Use spmt <game> leave to skip a game, or spmt leave to leave the pool.":"You left the Nebula Arcade player pool.");return;
    }
    if(!parsed.gameId && ["score","points","leader","pleader","leaderboard","rankings"].includes(parsed.command)){
      const state=await this.gameStore.get(message.tenantId),player=state.players[actor];
      const text=parsed.command==="points"?`${message.actor.username}: ${player?.gamePointsBalance??0} Game Points · earned ${player?.lifetimeEarned??0} · spent ${player?.lifetimeSpent??0}`:["pleader","leaderboard","rankings"].includes(parsed.command)?Object.values(state.players).sort((a,b)=>b.gamePointsBalance-a.gamePointsBalance).slice(0,5).map((player,index)=>`${index+1}. ${player.displayName}: ${player.gamePointsBalance} GP`).join(" | "):Object.entries(player?.joinedGames??{}).filter(([id])=>parsed.command==="leader"||activeIds.includes(id)).map(([id,stats])=>`${gameName(id)}: ${stats.score} points, ${stats.wins} wins`).join(" | ");
      await this.reply(message,delivery.deliveryId,"arcade-stats",`${text||"No game scores yet."} ${this.options.publicOrigin??this.options.discordDashboard?.publicOrigin??""}/apps/nebula-arcade?view=stats`);return;
    }
    const guide=nebulaGuideReplies(message.text,activeIds,this.options.publicOrigin??this.options.discordDashboard?.publicOrigin);
    if(guide){for(const [index,body] of guide.entries())await this.reply(message,delivery.deliveryId,`guide-${index}`,body);return;}
    const choice=pendingChoice;
    let selected:NebulaCommandTargetV1|undefined;
    if(/^\d+$/.test(parsed.body)&&choice){selected=choice[Number(parsed.body)-1];if(!selected){await this.reply(message,delivery.deliveryId,"choice-invalid",`Choose spmt 1 through spmt ${choice.length}.`);return;}await this.activity.clearChoice(message.tenantId,choiceKey,actor);}
    else if(!/^\d+$/.test(parsed.body))await this.activity.clearChoice(message.tenantId,choiceKey,actor);
    const available=["start","stop","status"].includes(parsed.command)?[...new Set([...channel.enabledGameIds,...activeIds])]:activeIds;
    const resolution=resolveNebulaCommand(message.text,available);
    if(!selected && resolution.kind==="none"){
      const catalog=resolveNebulaCommand(message.text,NEBULA_ARCADE_GAMES.map(game=>game.id));
      if(parsed.gameId || catalog.targets.length){const names=parsed.gameId?[gameName(parsed.gameId)]:catalog.targets.map(target=>gameName(target.gameId));await this.reply(message,delivery.deliveryId,"game-inactive",`${names.join(" / ")} is not active in this channel.`);return;}
    }
    if(!selected && resolution.kind==="choose-game"){await this.activity.saveChoice(message.tenantId,choiceKey,actor,resolution.targets,now);await this.reply(message,delivery.deliveryId,"choose-game",resolution.prompt);return;}
    let targets=selected?[selected]:resolution.targets;
    if(!targets.length && activeIds.includes("tag") && ["whosit","stats","rank","givepass","away","sleep","wake","players","live","more","mute","unmute","support","ticket","doctor","opt-out","pinrank"].includes(parsed.command))targets=[{gameId:"tag",command:parsed.command,args:parsed.args}];
    const enrollment=this.network.enrollment(actor);
    const joined=[...new Set([...await this.activity.joinedGames(message.tenantId,channel.stateChannelId,actor),...(enrollment.enrolled?activeIds.filter(id=>!enrollment.excludedGames.includes(id)):[])])].filter(id=>!enrollment.excludedGames.includes(id));
    if(!targets.length && !parsed.gameId)targets=activeIds.filter(id=>joined.includes(id)&&NEBULA_CONTINUATION_GAMES.has(id)).map(gameId=>({gameId,command:"input",args:[parsed.body]}));
    const replies:string[]=[],accepted:string[]=[];
    for(const target of targets){
      if(!activeIds.includes(target.gameId)&&!["start","stop","status"].includes(target.command)){replies.push(`${gameName(target.gameId)} is stopped in this channel.`);continue;}
      if(target.command==="leave")this.network.excludeGame(actor,target.gameId,true,message.occurredAt);
      else if(target.command==="join"||JOIN_COMMANDS.has(target.command)){if(!enrollment.enrolled)this.network.enroll(actor,true,message.occurredAt);this.network.excludeGame(actor,target.gameId,false,message.occurredAt);}
      if(target.gameId==="tag"){
        if(enrollment.enrolled&&!enrollment.excludedGames.includes("tag")&&!(await this.tagRuntime.getState(message.tenantId)).state.players[tagActorId(message)]&&target.command!=="leave")await experience.ingest(toTagMessage({...message,messageId:`${message.messageId}:enroll`},"spmt join"));
        const tag=await experience.ingest(toTagMessage(message,`spmt ${target.command} ${target.args.join(" ")}`.trim()),this.network.presence(message.tenantId,now));
        if((tag.kind==="reply"||tag.kind==="executed")&&tag.route==="chat")replies.push(tag.message);
        if(tag.kind==="executed"&&tag.execution.result.status!=="rejected"){
          if(tag.code==='tag-completed'&&tagActorId(message)===this.options.config.tenants.find(tenant=>tenant.tenantId===message.tenantId)?.pinUserId){const targetUserId=String(tag.execution.result.event?.payload.targetUserId||'');if(targetUserId)await this.tagRuntime.execute({schemaVersion:1,tenantId:message.tenantId,channelId:channel.stateChannelId,commandId:`pin:${message.messageId}`,actorUserId:'system:nebula-pin',kind:'pin-tag',isModerator:true,targetUserId,occurredAt:message.occurredAt});}
          const tagState=await this.tagRuntime.getState(message.tenantId);await this.gameStore.update(message.tenantId,state=>{for(const p of Object.values(tagState.state.players)){const {membership}=joinNebulaGame(state,{userId:p.userId.startsWith("provider:")?p.userId:`spmt:${p.userId}`,username:p.username,gameId:"tag"});membership!.score=p.score;membership!.active=p.eligible!==false;}});
          if(["tag-completed","pass-completed"].includes(tag.code))await this.announce(message.tenantId,delivery.deliveryId,tag.message,message.channelId);
          await this.activity.membership(message.tenantId,channel.stateChannelId,actor,"tag",!["leave","sleep"].includes(target.command),now);
          if(message.provider==="discord")await this.publishDashboard(message.tenantId,channel,true).catch(()=>undefined);
        }
        continue;
      }
      const game=NEBULA_ARCADE_GAMES.find(item=>item.id===target.gameId)!;
      const continuation=target.command==="input"||(NEBULA_CONTINUATION_GAMES.has(target.gameId)&&!["join","leave","status","start","stop"].includes(target.command)&&!(target.gameId==="bingo"&&["center","reset","edit","generate","share","phrases","claim","card","shared","suggest","flip","free","shared-status"].includes(target.command)));
      if(continuation){
        if(!joined.includes(target.gameId)){replies.push(`Join ${game.name} first with spmt ${game.id} join.`);continue;}
        if(target.gameId==="bingo"){const reply=await this.tabletop.observeBingo({...message,channelId:channel.stateChannelId});if(!reply)continue;replies.push(reply);}
        await this.gameStore.update(message.tenantId,state=>joinNebulaGame(state,{userId:actor,username:message.actor.username,displayName:message.actor.displayName,gameId:target.gameId},new Date(message.occurredAt)));
        await this.activity.membership(message.tenantId,channel.stateChannelId,actor,target.gameId,true,now);accepted.push(target.gameId);continue;
      }
      if(["bingo","quackverse"].includes(target.gameId)&&!["start","stop"].includes(target.command)&&!(target.gameId==="bingo"&&target.command==="leave")){
        const command=target.command==="quackpack"?"pack":target.command;
        const normalized={...message,channelId:channel.stateChannelId,text:`spmt ${target.gameId} ${command} ${target.args.join(" ")}`.trim()};
        const result=await this.tabletop.execute(normalized);if(result!==undefined)replies.push(result);
        if(await this.tabletop.succeeded(normalized)){
          if(!["status","phrases","reset","collection","deck","hand","decks","savedeck","activatedeck","deletedeck","leave"].includes(command))replies.push(await this.applyTarget(message,delivery.deliveryId,channel,{gameId:target.gameId,command:"join",args:[]}));
          if(command==="leave"){await this.activity.membership(message.tenantId,channel.stateChannelId,actor,target.gameId,false,now);await this.gameStore.update(message.tenantId,state=>leaveNebulaGame(state,actor,target.gameId,new Date(message.occurredAt)));}
          else accepted.push(target.gameId);
        }
        continue;
      }
      const reply=await this.applyTarget(message,delivery.deliveryId,channel,target);replies.push(reply);if(reply.startsWith(`${gameName(target.gameId)} accepted`))accepted.push(target.gameId);
    }
    if(accepted.length){
      const normalizedText=selected?`spmt ${selected.gameId} ${selected.command} ${selected.args.join(" ")}`.trim():message.text;
      await this.inputStore.append({...message,text:normalizedText},accepted,channel.stateChannelId);
      await this.gameStore.update(message.tenantId,state=>{if(claimNebulaGameCommand(state,`activity:${delivery.deliveryId}`))recordNebulaGameChatActivity(state,{channel:channel.stateChannelId,userId:actor,username:message.actor.username,displayName:message.actor.displayName,message:normalizedText,profileGameIds:accepted,eligibleGameIds:accepted},now);});
    }
    if(replies.length)await this.reply(message,delivery.deliveryId,"game-action",replies.join(" "));
  }
  async announce(tenantId:string,id:string,text:string,sourceChannel?:string){
    await this.gameStoreReady;
    const tenant=this.options.config.tenants.find(tenant=>tenant.tenantId===tenantId);if(!tenant)return;
    for(const channel of tenant.channels){const targetChannelId=channel.dashboardChannelId??(channel.guildWide?undefined:channel.channelId);if(!targetChannelId||targetChannelId===sourceChannel||isNebulaChannelOptedOut(this.experienceStore,tenantId,targetChannelId,channel.stateChannelId)||!resolveNebulaChannelGameIds(await this.gameStore.get(tenantId),channel.stateChannelId,channel.enabledGameIds).includes('tag'))continue;
      const key=`nebula-announcement:${id}:${channel.provider}:${channel.connectionId}:${targetChannelId}`;
      this.network.enqueue(tenantId,key,'announcement',{channel:{...channel,channelId:targetChannelId},code:id,text:text.slice(0,440)},this.options.now?.());
    }
    await this.flushAnnouncements(tenantId);
  }
  private async flushAnnouncements(tenantId:string){for(const item of this.network.pending(tenantId,'announcement')){const {channel,code,text}=item.body,now=this.options.now?.()??new Date().toISOString();if(item.body.retryAt&&item.body.retryAt>now)continue;
    try{if(!isNebulaChannelOptedOut(this.experienceStore,tenantId,channel.channelId,channel.stateChannelId)&&(this.channels.has(channelKey(tenantId,channel.provider,channel.connectionId,channel.channelId))||[...this.channels.values()].some(registered=>registered.provider===channel.provider&&registered.connectionId===channel.connectionId&&registered.guildWide))){if(this.experienceStore.getChannelSettings(tenantId,channel.channelId).overlayMode)this.experienceStore.enqueueOverlayMessage({tenantId,channelId:channel.channelId,code,text,createdAt:now});else await this.options.egress.send({schemaVersion:1,tenantId,provider:channel.provider,connectionId:channel.connectionId,channelId:channel.channelId,text,idempotencyKey:item.id});}this.network.updateJob(tenantId,item.id,'done',item.body,now);}catch{this.network.updateJob(tenantId,item.id,'pending',{...item.body,retryAt:new Date(Date.parse(now)+15000).toISOString()},now);}
  }}
  private async applyTarget(message: NormalizedChatMessageV1, deliveryId: string, channel: NebulaArcadeProviderChannelV1, target: NebulaCommandTargetV1): Promise<string> {
    if (target.command === "status") { const stats = getNebulaGameStats(await this.gameStore.get(message.tenantId), target.gameId); return `${gameName(target.gameId)}: ${stats.players.length} active players. ${stats.leaderboard.slice(0,3).map(player=>`${player.displayName}: ${player.score}`).join(" · ")}`; }
    if (target.gameId === "petrace" && target.args.length && !["dog","cat","rabbit","turtle","hamster"].includes(target.args[0]!.toLowerCase())) return "Choose a Pet Race pet: dog, cat, rabbit, turtle or hamster.";
    const actionValue = JOIN_COMMANDS.has(target.command) ? "join" : target.command;
    let checked: ReturnType<typeof validateNebulaGameAction>;
    try { checked = validateNebulaGameAction(target.gameId, actionValue, actionValue === "join" ? [] : target.args); }
    catch (error) {
      if (error instanceof Error && /^Unsupported /.test(error.message)) return `${gameName(target.gameId)}: invalid spmt ${target.command} arguments. Use spmt ${target.gameId} help.`;
      throw error;
    }
    const commandId = `provider:${deliveryId}:${target.gameId}:${checked.action}`;
    const actor = gameActorId(message), username = message.actor.username, displayName = message.actor.displayName ?? username;
    const moderator = message.actor.roles.some((role) => role === "moderator" || role === "broadcaster");
    if ((checked.action === "start" || checked.action === "stop") && !moderator) return `Only the broadcaster or a moderator can ${checked.action} ${gameName(target.gameId)}.`;
    const changed = (await this.gameStore.update(message.tenantId, (state) => {
      if (!claimNebulaGameCommand(state, commandId)) return false;
      if (checked.action === "start" || checked.action === "stop") {
        setNebulaChannelGameRunning(state, channel.stateChannelId, target.gameId, checked.action === "start", new Date(message.occurredAt));
      } else {
        const active = resolveNebulaChannelGameIds(state, channel.stateChannelId, channel.enabledGameIds);
        if (!active.includes(target.gameId)) throw new Error(`${target.gameId} is not active in this channel`);
        if (checked.action === "leave") leaveNebulaGame(state, normalizeNebulaPlayerId(actor, username), target.gameId, new Date(message.occurredAt));
        else joinNebulaGame(state, { userId: actor, username, displayName, gameId: target.gameId }, new Date(message.occurredAt));
      }
      return true;
    })).result;
    if (changed && !["start","stop"].includes(checked.action)) await this.activity.membership(message.tenantId,channel.stateChannelId,actor,target.gameId,checked.action!=="leave",Date.parse(message.occurredAt));
    await this.actionStore.record({ id: commandId, tenantId: message.tenantId, channel: channel.stateChannelId, gameId: target.gameId, actorId: actor, username, displayName, action: checked.action, args: checked.args, message: message.text, occurredAt: message.occurredAt });
    const stats = getNebulaGameStats(await this.gameStore.get(message.tenantId), target.gameId);
    return changed ? `${gameName(target.gameId)} accepted ${checked.action} for ${displayName}. ${stats.players.length} active.` : `${gameName(target.gameId)} already accepted that command.`;
  }
  private async reply(message: NormalizedChatMessageV1, deliveryId: string, code: string, text: string) {
    const chunks:string[]=[];let remainder=text;
    while(remainder.length>440){const cut=remainder.lastIndexOf(" ",440),end=cut>100?cut:440;chunks.push(remainder.slice(0,end));remainder=remainder.slice(end).trimStart();}
    if(remainder)chunks.push(remainder);
    for(const [index,chunk] of chunks.entries())await this.options.egress.send({schemaVersion:1,tenantId:message.tenantId,provider:message.provider,connectionId:message.connectionId,channelId:message.channelId,text:chunk,idempotencyKey:`nebula-arcade-reply:${deliveryId}:${code}:${index}`,replyToMessageId:message.messageId});
    if (this.options.simulation) await this.options.client.publishSimulationRoomEvent(message.tenantId, {
      roomId: `${message.provider}:${message.connectionId}:${message.channelId}`,
      lane: "game",
      direction: "preview",
      title: `Nebula Arcade ${code}`,
      body: text,
      provider: message.provider,
      connectionId: message.connectionId,
      channelId: message.channelId,
      replyToMessageId: message.messageId,
      data: { code, deliveryId, actor: message.actor.displayName ?? message.actor.username },
      occurredAt: this.options.now?.() ?? new Date().toISOString(),
    }, `nebula-simulation:${deliveryId}:${code}`).catch(() => undefined);
  }
  private resolveChannel(message: NormalizedChatMessageV1): NebulaArcadeProviderChannelV1 | undefined {
    return this.channels.get(messageKey(message)) ??
      [...this.channels.values()].find(channel =>
        channel.guildWide && channel.provider === message.provider && channel.connectionId === message.connectionId &&
        this.options.config.tenants.some(tenant => tenant.tenantId === message.tenantId && tenant.channels.includes(channel)));
  }
  private async publishDashboards(force: boolean) {
    const report = { attempted: 0, delivered: 0, failed: 0 };
    if (!this.options.discordDashboard || !this.dashboardStore) return report;
    for (const tenant of this.options.config.tenants) for (const channel of tenant.channels) {
      if (channel.provider !== "discord") continue;
      if (channel.guildWide && !channel.dashboardChannelId) continue;
      report.attempted += 1;
      try { const changed = await this.publishDashboard(tenant.tenantId, channel, force); if (changed) report.delivered += 1; }
      catch { report.failed += 1; }
    }
    return report;
  }
  private async publishDashboard(tenantId: string, channel: NebulaArcadeProviderChannelV1, force: boolean) {
    await Promise.all([this.mosaicReady, this.gameStoreReady]);
    if (!this.options.discordDashboard || !this.dashboardStore || channel.provider !== "discord") return false;
    const dashboardChannelId = channel.dashboardChannelId ?? (channel.guildWide ? undefined : channel.channelId);
    if (!dashboardChannelId) return false;
    if (isNebulaChannelOptedOut(this.experienceStore,tenantId,dashboardChannelId,channel.stateChannelId)) return false;
    await this.tagReady;
    const state = (await this.tagRuntime.getState(tenantId)).state;
    const generatedAt = this.options.now?.() ?? new Date().toISOString();
    const activeIds = resolveNebulaChannelGameIds(await this.gameStore.get(tenantId), channel.stateChannelId, channel.enabledGameIds);
    const mosaic = activeIds.includes("pixelbattle") ? await this.mosaicRuntime.snapshot(tenantId, channel.stateChannelId, Date.parse(generatedAt)) : undefined;
    const signature = nebulaDiscordDashboardSignature(state, Date.parse(generatedAt), mosaic);
    const key = channelKey(tenantId, channel.provider, channel.connectionId, channel.channelId);
    if (!force && this.dashboardSignatures.get(key) === signature) return false;
    const existing = this.dashboardStore.get(tenantId, channel.connectionId, dashboardChannelId);
    const built = buildNebulaDiscordDashboard(state, { publicOrigin: this.options.discordDashboard.publicOrigin, generatedAt, ...(this.options.discordDashboard.gameplayOrigin ? { gameplayOrigin: this.options.discordDashboard.gameplayOrigin } : {}), ...(this.options.discordDashboard.webhookName ? { webhookName: this.options.discordDashboard.webhookName } : {}), ...(this.options.discordDashboard.avatarUrl ? { avatarUrl: this.options.discordDashboard.avatarUrl } : {}), ...(mosaic ? { mosaic, mosaicChannel: channel.stateChannelId } : {}) });
    const result = await this.options.discordDashboard.egress.upsertDiscordDashboard({ schemaVersion: 1, tenantId, connectionId: channel.connectionId, channelId: dashboardChannelId, webhookName: built.webhookName, ...(built.avatarUrl ? { avatarUrl: built.avatarUrl } : {}), ...(existing ? { previousMessageId: existing.messageId, previousTransport: existing.transport } : {}), payload: built.payload });
    this.dashboardStore.put({ tenantId, connectionId: channel.connectionId, channelId: dashboardChannelId, messageId: result.providerMessageId, transport: result.transport, updatedAt: this.options.now?.() ?? new Date().toISOString() });
    this.dashboardSignatures.set(key, signature);
    return true;
  }
}

export function validateNebulaArcadeProviderConfig(value: unknown): NebulaArcadeProviderConfigV1 {
  const root = object(value, "Nebula Arcade provider config"); exact(root, ["schemaVersion","revision","tenants"], "Nebula Arcade provider config");
  if (root.schemaVersion !== 1) throw new Error("Nebula Arcade provider config schemaVersion must be 1");
  const revision = identifier(root.revision, "revision");
  if (!Array.isArray(root.tenants) || root.tenants.length > 100) throw new Error("Nebula Arcade provider tenants must be an array of at most 100 entries");
  const tenantKeys = new Set<string>(); const channelKeys = new Set<string>();
  const tenants = root.tenants.map((raw, tenantIndex) => {
    const tenant = object(raw, `tenants[${tenantIndex}]`); exact(Object.fromEntries(Object.entries(tenant).filter(([key])=>!["supportChannelId","packChannelId","autoJoinLivePlayers","pinUserId"].includes(key))),["tenantId","channels"],`tenants[${tenantIndex}]`);
    const tenantId=identifier(tenant.tenantId,"tenantId"),pinUserId=tenant.pinUserId===undefined?"":identifier(tenant.pinUserId,"pinUserId");
    if(tenantKeys.has(tenantId))throw new Error("Nebula Arcade provider config contains a duplicate tenant");tenantKeys.add(tenantId);
    if(!Array.isArray(tenant.channels)||tenant.channels.length>100)throw new Error("Nebula Arcade provider channels must be an array of at most 100 entries");
    const channels=tenant.channels.map((rawChannel,channelIndex)=>{const item=object(rawChannel,`channels[${channelIndex}]`);exact(Object.fromEntries(Object.entries(item).filter(([key])=>!["guildWide","dashboardChannelId"].includes(key))),["provider","connectionId","channelId","stateChannelId","enabledGameIds"],`channels[${channelIndex}]`);if(item.guildWide!==undefined&&typeof item.guildWide!=="boolean")throw new Error("Nebula Arcade guildWide must be boolean");const dashboardChannelId=item.dashboardChannelId===undefined?undefined:identifier(item.dashboardChannelId,"dashboardChannelId");const provider=String(item.provider) as NebulaArcadeProviderChannelV1["provider"];if(!["twitch","discord","kick"].includes(provider))throw new Error("Nebula Arcade provider is invalid");const connectionId=identifier(item.connectionId,"connectionId"),channelId=identifier(item.channelId,"channelId"),stateChannelId=identifier(item.stateChannelId,"stateChannelId");if(!Array.isArray(item.enabledGameIds)||!item.enabledGameIds.length)throw new Error("Nebula Arcade enabledGameIds must not be empty");const enabledGameIds=[...new Set(item.enabledGameIds.map((gameId)=>String(gameId).trim().toLowerCase()))];if(enabledGameIds.some((gameId)=>!GAME_IDS.has(gameId)))throw new Error("Nebula Arcade enabledGameIds contains an unknown game");if(provider==="twitch"&&!enabledGameIds.includes("quackverse"))enabledGameIds.push("quackverse");const key=channelKey(tenantId,provider,connectionId,channelId);if(channelKeys.has(key))throw new Error("Nebula Arcade provider config contains a duplicate channel");channelKeys.add(key);return{provider,connectionId,channelId,stateChannelId,enabledGameIds,...(item.guildWide?{guildWide:true}:{}),...(dashboardChannelId?{dashboardChannelId}:{})};});
    if(tenant.autoJoinLivePlayers!==undefined&&typeof tenant.autoJoinLivePlayers!=="boolean")throw new Error("autoJoinLivePlayers must be boolean");
    return{tenantId,...(pinUserId?{pinUserId}:{}),channels,...(tenant.autoJoinLivePlayers===undefined?{}:{autoJoinLivePlayers:tenant.autoJoinLivePlayers}),...(tenant.supportChannelId?{supportChannelId:identifier(tenant.supportChannelId,"supportChannelId")}:{}),...(tenant.packChannelId?{packChannelId:identifier(tenant.packChannelId,"packChannelId")}:{} )};
  });
  return{schemaVersion:1,revision,tenants};
}

function toTagMessage(message:NormalizedChatMessageV1,text:string){return{schemaVersion:1 as const,provider:message.provider,tenantId:message.tenantId,channelId:message.sourceChannelId??message.channelId,messageId:`${message.connectionId}:${message.messageId}`,userId:tagActorId(message),username:message.actor.displayName??message.actor.username,...(message.actor.avatarUrl?{avatarUrl:message.actor.avatarUrl}:{}),text,occurredAt:message.occurredAt,roles:message.actor.roles,mentions:message.mentions.map((mention)=>({token:mention.token,userId:message.provider==="twitch"?`provider:twitch:${mention.providerUserId}`:mention.canonicalUserId??`provider:${message.provider}:${mention.providerUserId}`,username:mention.username}))};}
function actorId(message:NormalizedChatMessageV1){return message.actor.canonicalUserId??providerActorId(message);}
function providerActorId(message:NormalizedChatMessageV1){return `provider:${message.provider}:${message.actor.providerUserId}`;}
/** Imported Twitch player keys are provider IDs, not canonical SPMT IDs. */
function tagActorId(message:NormalizedChatMessageV1){return message.provider==="twitch"?providerActorId(message):actorId(message); }
function gameActorId(message:NormalizedChatMessageV1){return message.actor.canonicalUserId?`spmt:${message.actor.canonicalUserId}`:`provider:${message.provider}:${message.actor.providerUserId}`;}
function messageKey(message:NormalizedChatMessageV1){return channelKey(message.tenantId,message.provider,message.connectionId,message.channelId);}
function channelKey(tenantId:string,provider:string,connectionId:string,channelId:string){return`${tenantId}\0${provider}\0${connectionId}\0${channelId}`;}
function gameName(gameId:string){return NEBULA_ARCADE_GAMES.find((game)=>game.id===gameId)?.name??gameId;}
function identifier(value:unknown,name:string){const text=String(value??"").trim();if(!text||text.length>200||!/^[A-Za-z0-9._:@/-]+$/.test(text))throw new Error(`${name} is invalid`);return text;}
function object(value:unknown,name:string){if(!value||typeof value!=="object"||Array.isArray(value))throw new Error(`${name} must be an object`);return value as Record<string,unknown>;}
function exact(value:Record<string,unknown>,keys:string[],name:string){const allowed=new Set(keys);if(Object.keys(value).some((key)=>!allowed.has(key))||keys.some((key)=>!(key in value)))throw new Error(`${name} has invalid fields`);}
