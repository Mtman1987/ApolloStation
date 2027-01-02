import { parseExecutionTargetV1 } from "@spmt/contracts";
import { StreamWeaverBotActionReplies } from "./bot-action-replies.js";
import { AsyncStreamWeaverBotActionReplies } from "./async-bot-action-replies.js";
import { normalizeTextForTTS } from "./tts-text.js";
import {activeRideLookup, type NebulaCheckinBonusAwarder} from "./ride-runtime.js";
import { SqliteStreamWeaverStellaLoungeHostStore, StreamWeaverStellaLoungeHost } from "./stella-lounge-host.js";
import {executePokemonCommand} from "./pokemon-commands.js";
import {awardStreamWeaverProviderEvent} from "./provider-event-awards.js";
import { SqliteStreamWeaverShoutoutStore, STREAMWEAVER_KNOWN_BOTS } from "./shoutout-store.js";
import { StreamWeaverPresentationRuntime } from "./stream-presentation-runtime.js";
import { StreamWeaverAdminEconomy } from "./economy-admin.js";
import { StreamWeaverAutomationConsumer } from "./automation/automation-consumer.js";
import { StreamRewardRequestError, StreamWeaverRewardRuntime } from "./reward-runtime.js";
import { StreamWeaverTwitchEventSub, type StreamWeaverTwitchEvent } from "./twitch-eventsub.js";
import { STREAMWEAVER_DONOR_COMMANDS } from "./donor-command-catalog.js";
import { StreamWeaverCommunityStore } from "./community-store.js";
import { StreamWeaverCommunityRuntime } from "./community-runtime.js";
import { StreamWeaverDonorWorkflowCommands } from "./donor-workflow-commands.js";
import { StreamWeaverPokemonStore } from "./pokemon-store.js";
import {StreamWeaverResearchConversation,streamWeaverResearchIntent} from "./research-mode.js";
import {createHash,randomUUID} from "node:crypto";
import { assertDeviceAutomationPayload, DEVICE_AUTOMATION_ACTIONS } from "@spmt/contracts";
import { SpmtStreamWeaverTwitchGrantSource } from "./twitch-grants.js";
import { StreamWeaverTwitchCommandAdapter } from "./twitch-command-adapter.js";
import type { NormalizedChatMessageV1, OutboundChatMessageV1 } from "@spmt/contracts";
import { KillSwitchCoverStore, evaluateKillSwitchTrigger, evaluateKillSwitchListCommand, KILL_SWITCH_COVER_MS, KILL_SWITCH_TEST_PHASE_ANY_SENDER } from "./kill-switch.js";
import { KillSwitchEventSubListener, type KillSwitchChannelTargetV1, type KillSwitchSocketFactory } from "./kill-switch-eventsub-listener.js";
import { KillSwitchSwitchListStore } from "./kill-switch-switch-list.js";
import { KillSwitchDurableStore, resolveKillSwitchDurableOptions } from "./kill-switch-durable.js";
import { SqliteStreamWeaverYouTubeBanStore } from "./youtube-ban-store.js";
import type { SpmtClient } from "@spmt/sdk";
import {
  SpmtStreamWeaverPersonaRuntime,
  SqliteStreamWeaverSummonStore,
  StreamWeaverChatGatewayConsumer,
  StreamWeaverPersonaReplyReconciler,
  type StreamWeaverChatEgressV1,
} from "./chat-gateway-consumer.js";
import { MultiTenantStreamWeaverEconomyCommandConsumer, SqliteStreamWeaverCommandState, STREAMWEAVER_ECONOMY_COMMANDS } from "./command-router.js";
import { DefaultStreamWeaverDonorCommandServices } from "./donor-command-services.js";
import { StreamWeaverDonorCommandConsumer } from "./donor-command-runtime.js";
import { SqliteStreamWeaverEconomyStore } from "./economy.js";
import { StreamWeaverPersonaSettingsStore } from "./persona-settings.js";
import { ensureStreamWeaverPermanentSeed } from "./mt-permanent-seed.js";
import { StreamWeaverSpmtIdentityResolver } from "./provider-identity-resolver.js";
import { SqliteStreamWeaverBotRelayStore, StreamWeaverBotRelayConsumer } from "./bot-relay.js";
import { StreamWeaverBotActionConsumer, type StreamWeaverBotActionExecutorV1 } from "./bot-action-runtime.js";
import { StreamWeaverFlowPackageStore } from "./flow-packages.js";
import { StreamWeaverInstalledFlowConsumer } from "./flow-runtime.js";
import { StreamWeaverRuntimeSettingsStore } from "./runtime-settings.js";
import { SqliteStreamWeaverBicStore } from "./bic-store.js";
import { AsyncStreamWeaverBicStore } from "./async-bic-store.js";
import { StreamWeaverBicRuntime, StreamWeaverBicCommandExecutor, StreamWeaverSocialActionExecutor, StreamWeaverSocialReactionReconciler } from "./donor-social-actions.js";
import { SqliteStreamWeaverSocialReactionStore } from "./social-reaction-store.js";
import { AsyncStreamWeaverSocialReactionStore } from "./async-social-reaction-store.js";
import { secureChoiceActionFromExecution, STREAMWEAVER_SECURE_CHOICE_DONOR_ID, StreamWeaverSecureChoiceStore } from "./secure-choice.js";
import { SqliteStreamWeaverTranslationStore, StreamWeaverTranslationRuntime } from "./translation-runtime.js";
import { handleSpaceMountainGoLiveMessage, type SpaceMountainGoLiveResult } from "./spacemountain-golive.js";

export interface StreamWeaverProviderConsumerV1 {
  id: string;
  accepts(message: NormalizedChatMessageV1): boolean;
  deliver(delivery: import("@spmt/contracts").NormalizedChatDeliveryV1): void | Promise<void>;
}

export interface StreamWeaverProviderRuntimeOptionsV1 {
  databasePath: string;
  client: SpmtClient;
  egress: { send(message: OutboundChatMessageV1): Promise<{ providerMessageId: string }> };
  publicOrigin?:string;
  now?: () => string;
  nowMs?: () => number;
  retryDelayMs?: number;
  botActions?: StreamWeaverBotActionExecutorV1;
  allowAssistant?: boolean;
  providerGrants?: Pick<SpmtClient,"issueProviderGrant">;
  allowProviderWrites?: boolean;
  simulation?:boolean;
  providerFetch?: typeof fetch;
  connections?:Array<{tenantId:string;provider:string;connectionId:string;channelId:string;providerAccountId?:string;desired:boolean}>;
  allowTwitchMedia?: boolean;
  spaceMountainGoLive?: { channelId: string; start: () => Promise<SpaceMountainGoLiveResult> };
  restreamControl?: { origin: string; credential: string };
  awardNebulaCheckinBonus?: NebulaCheckinBonusAwarder;
  /** Forwards a Discord presence update to Chat Gateway, which owns
   * the Discord gateway socket (presence is opcode 3 only; there is
   * no REST road and no provider grant can carry it). Wired by the
   * Chat Gateway composition only in provider egress mode. */
  discordPresence?: (input: { tenantId: string; connectionId: string; status: string; activityName?: string; activityType?: number }) => Promise<void>;
  /** Opt-in for the kill switch's listener
   * (kill-switch-eventsub-listener.ts): present only in the live
   * composition, so simulations and tests never open a real connection.
   * The listener is an EventSub feed signed in on the tenant's own
   * credential with the read-only chat:listen capability — receive-only
   * by construction, never in chat, never speaking — and hears only the
   * switch's channels: every desired Twitch connection's channel for
   * its tenant, each tenant's own namesake channel, plus any channels
   * named here. */
  killSwitchListener?: {
    channels?: KillSwitchChannelTargetV1[];
    socketFactory?: KillSwitchSocketFactory;
    fetchImpl?: typeof fetch;
    url?: string;
    reconnectDelayMs?: number;
    /** Test seam for the trigger's sender gate: unset, the runtime
     * follows KILL_SWITCH_TEST_PHASE_ANY_SENDER in kill-switch.ts —
     * the one flip that turns the test-phase gate off or restores
     * the broadcaster/switch-list gate. */
    testPhaseAnySender?: boolean;
  };
}

/** Owns StreamWeaver's app-private chat state while Chat Gateway owns sockets. */
export class StreamWeaverProviderRuntime {
  readonly consumers: StreamWeaverProviderConsumerV1[];
  readonly messageObservers: Array<{ id: string; observe(message: NormalizedChatMessageV1): void }>;
  private readonly killSwitch: KillSwitchCoverStore;
  private readonly killSwitchDurable: KillSwitchDurableStore;
  private readonly killSwitchCoverReady: Promise<void>;
  private readonly killSwitchAnySender: boolean;
  private readonly killSwitchListener?: KillSwitchEventSubListener;
  private readonly killSwitchSwitchList: KillSwitchSwitchListStore;
  private readonly killSwitchSwitchListReady: Promise<void>;
  private readonly killSwitchSwitchLists = new Map<string, Set<string>>();
  private readonly youtubeBans: SqliteStreamWeaverYouTubeBanStore;
  private readonly settings: StreamWeaverPersonaSettingsStore;
  private readonly summons: SqliteStreamWeaverSummonStore;
  private readonly commandState: SqliteStreamWeaverCommandState;
  private readonly economy: SqliteStreamWeaverEconomyStore;
  private readonly replies: StreamWeaverPersonaReplyReconciler;
  private readonly relayStore: SqliteStreamWeaverBotRelayStore;
  private readonly flows: StreamWeaverFlowPackageStore;
  private readonly runtimeSettings: StreamWeaverRuntimeSettingsStore;
  private readonly research:StreamWeaverResearchConversation;
  private readonly bic: SqliteStreamWeaverBicStore | AsyncStreamWeaverBicStore;
  private readonly bicReady: Promise<void>;
  private readonly socialReactions:SqliteStreamWeaverSocialReactionStore|AsyncStreamWeaverSocialReactionStore;
  private readonly socialReactionReady:Promise<void>;
  private readonly socialReactionReconciler:StreamWeaverSocialReactionReconciler;
  private readonly translations:SqliteStreamWeaverTranslationStore;
  private readonly translationRuntime:StreamWeaverTranslationRuntime;
  private readonly eventsub?:StreamWeaverTwitchEventSub;
  private readonly twitch?:StreamWeaverTwitchCommandAdapter;
  private lastWatchPoll=0;
  private readonly community:StreamWeaverCommunityStore;
  private readonly shoutoutStore:SqliteStreamWeaverShoutoutStore;
  private readonly presentation?:StreamWeaverPresentationRuntime;
  private readonly stellaLoungeHost?:StreamWeaverStellaLoungeHost;
  private readonly pokemon:StreamWeaverPokemonStore;
  private readonly secureChoices:StreamWeaverSecureChoiceStore;
  private readonly botActionReplies: StreamWeaverBotActionReplies | AsyncStreamWeaverBotActionReplies;
  private readonly botActionRepliesReady:Promise<void>;
  private readonly installedFlows: StreamWeaverInstalledFlowConsumer;
  readonly automation: StreamWeaverAutomationConsumer;
  private closePromise?:Promise<void>;
  constructor(private readonly options: StreamWeaverProviderRuntimeOptionsV1) {
    const rideStoreMode=options.simulation===true?"sqlite":process.env.STREAMWEAVER_RIDE_STORE??"sqlite";
    if(rideStoreMode!=="sqlite"&&rideStoreMode!=="turso" && rideStoreMode !== "dev-store")throw new Error("STREAMWEAVER_RIDE_STORE must be sqlite, turso or dev-store");
    if(rideStoreMode==="turso"&&(!process.env.STREAMWEAVER_TURSO_DATABASE_URL||!process.env.STREAMWEAVER_TURSO_AUTH_TOKEN))throw new Error("STREAMWEAVER_RIDE_STORE=turso requires STREAMWEAVER_TURSO_DATABASE_URL and STREAMWEAVER_TURSO_AUTH_TOKEN");
    this.community=new StreamWeaverCommunityStore(options.databasePath,rideStoreMode!=="sqlite"?{mode:rideStoreMode as "turso"|"dev-store",url:process.env.STREAMWEAVER_TURSO_DATABASE_URL!,authToken:process.env.STREAMWEAVER_TURSO_AUTH_TOKEN!}:{});
    this.shoutoutStore=new SqliteStreamWeaverShoutoutStore(options.databasePath);
    this.pokemon=new StreamWeaverPokemonStore(options.databasePath);
    this.settings = new StreamWeaverPersonaSettingsStore(options.databasePath, options.now);
    this.summons = new SqliteStreamWeaverSummonStore(options.databasePath);
    // The kill-switch family — the switch list (!switchadd), the cover
    // state, and the Twitch broadcaster selection — rides one durable
    // road (MT's change-back ruling, 2026-12-29): the shared async
    // record store, whose mode STREAMWEAVER_KILL_SWITCH_STORE picks,
    // Turso mode reading the node's STREAMWEAVER_TURSO_* pair (the
    // Node 2 env sync maps them from the sealed apollo pair), any
    // other setup staying in sqlite beside the StreamWeaver database.
    // A turso mode missing its pair degrades to sqlite with the
    // failure named in the log — the switch is a safety device and a
    // config slip must not take the runtime down with it. The cover
    // and the selection keep their local tables as the synchronous
    // working copy; the durable store is their home, and the boot
    // restore below merges it back before the listener subscribes, so
    // a restart's snapshot restore can no longer roll the selection
    // back or resurrect a cleared cover (Defect Two).
    const killSwitchDurableOptions = resolveKillSwitchDurableOptions(options.databasePath, options.simulation === true);
    this.killSwitchDurable = new KillSwitchDurableStore(killSwitchDurableOptions);
    const killSwitchDurable = this.killSwitchDurable;
    this.killSwitch = new KillSwitchCoverStore(options.databasePath, {
      readCoverState: async (tenantId, channelId) => {
        const state = await killSwitchDurable.coverState(tenantId, channelId);
        return state.kind === "covered"
          ? { kind: "covered", coveredUntil: state.record.coveredUntil, updatedAt: state.record.updatedAt }
          : state.kind === "cleared"
            ? { kind: "cleared", clearedAt: state.tombstone.clearedAt }
            : { kind: "none" };
      },
      writeCover: (record) => killSwitchDurable.writeCover(record),
      writeCleared: (record) => killSwitchDurable.writeCleared(record.tenantId, record.channelId, record.clearedAt),
    });
    this.killSwitchAnySender = options.killSwitchListener?.testPhaseAnySender ?? KILL_SWITCH_TEST_PHASE_ANY_SENDER;
    this.killSwitchSwitchList = new KillSwitchSwitchListStore({
      databasePath: options.databasePath,
      mode: killSwitchDurableOptions.mode ?? "sqlite",
      ...(killSwitchDurableOptions.url ? { url: killSwitchDurableOptions.url } : {}),
      ...(killSwitchDurableOptions.authToken ? { authToken: killSwitchDurableOptions.authToken } : {}),
    });
    // The switch's written channel list (MT's twitch_listener pattern:
    // connect, a written list of channels, listen): every desired
    // Twitch connection's channel for its tenant, each tenant's own
    // namesake channel, plus any channels the composition names
    // explicitly. Both the switch list's hydration and the listener
    // below read this one list.
    const killSwitchTargets = new Map<string, KillSwitchChannelTargetV1>();
    const addKillSwitchTarget = (tenantId: string, channelRaw: string) => {
      const channelId = channelRaw.replace(/^#/, "").trim().toLowerCase();
      if (tenantId && /^[a-z0-9_]{1,64}$/.test(channelId)) killSwitchTargets.set(channelId, { tenantId, channelId });
    };
    for (const connection of options.connections ?? []) {
      if (connection.provider !== "twitch" || !connection.desired) continue;
      addKillSwitchTarget(connection.tenantId, connection.channelId);
      addKillSwitchTarget(connection.tenantId, connection.tenantId);
    }
    for (const channel of options.killSwitchListener?.channels ?? []) addKillSwitchTarget(channel.tenantId, channel.channelId);
    const killSwitchSwitchList = this.killSwitchSwitchList;
    this.killSwitchSwitchListReady = (async () => {
      for (const target of killSwitchTargets.values()) {
        try {
          const users = await killSwitchSwitchList.list(target.tenantId, target.channelId);
          this.killSwitchSwitchLists.set(`${target.tenantId}:${target.channelId}`, new Set(users));
        } catch (error) {
          console.warn(`[streamweaver] kill-switch switch list could not be read for #${target.channelId}; treating it as empty until a change lands:`, error instanceof Error ? error.message : "unknown error");
          this.killSwitchSwitchLists.set(`${target.tenantId}:${target.channelId}`, new Set());
        }
      }
    })();
    // The cover restore rides the same target list and the same boot
    // moment: the durable record merges into the local table before
    // the listener subscribes (the reconcile lane awaits this), so the
    // state the listener and the page read is already the merged one.
    const killSwitchCoverStore = this.killSwitch;
    this.killSwitchCoverReady = (async () => {
      for (const target of killSwitchTargets.values()) {
        await killSwitchCoverStore.restoreCover(target.tenantId, target.channelId);
      }
    })();
    this.youtubeBans = new SqliteStreamWeaverYouTubeBanStore(options.databasePath);
    this.commandState = new SqliteStreamWeaverCommandState(options.databasePath);
    this.economy = new SqliteStreamWeaverEconomyStore(options.databasePath);
    const identities = new StreamWeaverSpmtIdentityResolver(options.client);
    const egress: StreamWeaverChatEgressV1 = options.egress;
    this.relayStore = new SqliteStreamWeaverBotRelayStore(options.databasePath, options.now);
    this.flows = new StreamWeaverFlowPackageStore(options.databasePath, options.now);
    // MT's permanent test seed (MT 2026-12-27): his Athena persona and
    // the !hello test command are re-seeded from code whenever absent,
    // so they survive a wiped StreamWeaver database. Seeding never
    // overwrites his saved edits, is scoped to his tenant only, and a
    // seed failure must never take the runtime down (degrade-don't-die).
    try {
      const seed = ensureStreamWeaverPermanentSeed(this.settings, this.flows);
      if (seed.persona === "imported" || seed.flow !== "already-installed") console.info(`[streamweaver] permanent MT test seed ready for tenant ${seed.tenantId}: persona=${seed.persona}, flow=${seed.flow}`);
    } catch (error) {
      console.warn("[streamweaver] permanent MT test seed failed; continuing without it:", error instanceof Error ? error.message : "unknown error");
    }
    this.runtimeSettings = new StreamWeaverRuntimeSettingsStore(options.databasePath, {
      readSelection: async (tenantId) => {
        const record = await killSwitchDurable.readTwitchSelection(tenantId);
        return record ? { broadcasterId: record.broadcasterId, updatedAt: record.updatedAt } : undefined;
      },
      writeSelection: (record) => killSwitchDurable.writeTwitchSelection(record),
    });
    this.research=new StreamWeaverResearchConversation(options.databasePath,tenantId=>this.runtimeSettings.research(tenantId),options.nowMs);
    const bicStoreMode=options.simulation===true?"sqlite":process.env.STREAMWEAVER_BIC_STORE??"sqlite";
    if(bicStoreMode!=="sqlite"&&bicStoreMode!=="turso" && bicStoreMode !== "dev-store")throw new Error("STREAMWEAVER_BIC_STORE must be sqlite, turso or dev-store");
    if(bicStoreMode==="turso"&&(!process.env.STREAMWEAVER_TURSO_DATABASE_URL||!process.env.STREAMWEAVER_TURSO_AUTH_TOKEN))throw new Error("STREAMWEAVER_BIC_STORE=turso requires STREAMWEAVER_TURSO_DATABASE_URL and STREAMWEAVER_TURSO_AUTH_TOKEN");
    const asyncBicStore=bicStoreMode!=="sqlite"?new AsyncStreamWeaverBicStore({mode:bicStoreMode as "turso"|"dev-store",url:process.env.STREAMWEAVER_TURSO_DATABASE_URL!,authToken:process.env.STREAMWEAVER_TURSO_AUTH_TOKEN!}):undefined;
    this.bic=asyncBicStore??new SqliteStreamWeaverBicStore(options.databasePath);
    this.bicReady=asyncBicStore?asyncBicStore.initialize():Promise.resolve();
    const socialReactionStoreMode=options.simulation===true?"sqlite":process.env.STREAMWEAVER_SOCIAL_REACTIONS_STORE??"sqlite";
    if(socialReactionStoreMode!=="sqlite"&&socialReactionStoreMode!=="turso" && socialReactionStoreMode !== "dev-store")throw new Error("STREAMWEAVER_SOCIAL_REACTIONS_STORE must be sqlite, turso or dev-store");
    if(socialReactionStoreMode==="turso"&&(!process.env.STREAMWEAVER_TURSO_DATABASE_URL||!process.env.STREAMWEAVER_TURSO_AUTH_TOKEN))throw new Error("STREAMWEAVER_SOCIAL_REACTIONS_STORE=turso requires STREAMWEAVER_TURSO_DATABASE_URL and STREAMWEAVER_TURSO_AUTH_TOKEN");
    const asyncSocialReactionStore=socialReactionStoreMode!=="sqlite"?new AsyncStreamWeaverSocialReactionStore({mode:socialReactionStoreMode as "turso"|"dev-store",url:process.env.STREAMWEAVER_TURSO_DATABASE_URL!,authToken:process.env.STREAMWEAVER_TURSO_AUTH_TOKEN!,...(options.now?{now:options.now}:{})}):undefined;
    this.socialReactions=asyncSocialReactionStore??new SqliteStreamWeaverSocialReactionStore(options.databasePath,options.now);
    this.socialReactionReady=asyncSocialReactionStore?asyncSocialReactionStore.initialize():Promise.resolve();
    this.socialReactionReconciler = new StreamWeaverSocialReactionReconciler(this.socialReactions,options.client,tenant=>options.simulation===true?undefined:this.settings.get(tenant)?.ownerCanonicalUserId);
    this.translations = new SqliteStreamWeaverTranslationStore(options.databasePath,options.now);
    this.translationRuntime = new StreamWeaverTranslationRuntime(this.translations,options.client,options.egress,tenant=>this.settings.get(tenant)?.ownerCanonicalUserId,options.allowAssistant!==false);
    this.secureChoices = new StreamWeaverSecureChoiceStore(options.databasePath, options.now);
    const relay = new StreamWeaverBotRelayConsumer(this.relayStore, egress, {
      get: (tenantId) => this.settings.get(tenantId),
      listTenantIds: () => [...new Set((options.connections ?? []).map((connection) => connection.tenantId))],
      homeConnections: (tenantId) => (options.connections ?? []).filter((connection) => connection.tenantId === tenantId && connection.desired).map((connection) => ({ provider: connection.provider as NormalizedChatMessageV1["provider"], connectionId: connection.connectionId, channelId: connection.channelId })),
    });
    this.messageObservers = [
      { id: "streamweaver.relay-identities", observe: (message) => { this.relayStore.observe(message); } },
      { id: "streamweaver.auto-translation", observe: (message) => { this.translationRuntime.observe(message); } },
    ];
    // The kill switch is NOT an observer on the gateway fan-out. Its
    // hear side is its own listener (kill-switch-eventsub-listener.ts):
    // an EventSub feed signed in on the tenant's credential, read-only
    // — the switch hears the broadcaster on its own road and no longer
    // inherits the bot connection's failures, and it is not the
    // anonymous ghost it replaces (MT retired that road 2026-12-29
    // 05:49 CST). The bot is a different thing and does not cross this
    // one (MT, 03:27 CST). The listener is constructed below, once the
    // grant source exists, and hears only killSwitchTargets.
    const botActionRepliesMode=options.simulation===true?"sqlite":process.env.STREAMWEAVER_BOT_ACTION_REPLIES_STORE??"sqlite";
    if(botActionRepliesMode!=="sqlite"&&botActionRepliesMode!=="turso" && botActionRepliesMode !== "dev-store")throw new Error("STREAMWEAVER_BOT_ACTION_REPLIES_STORE must be sqlite, turso or dev-store");
    if(botActionRepliesMode==="turso"&&(!process.env.STREAMWEAVER_TURSO_DATABASE_URL||!process.env.STREAMWEAVER_TURSO_AUTH_TOKEN))throw new Error("STREAMWEAVER_BOT_ACTION_REPLIES_STORE=turso requires STREAMWEAVER_TURSO_DATABASE_URL and STREAMWEAVER_TURSO_AUTH_TOKEN");
    this.botActionReplies=botActionRepliesMode!=="sqlite"?new AsyncStreamWeaverBotActionReplies({mode:botActionRepliesMode as "turso"|"dev-store",url:process.env.STREAMWEAVER_TURSO_DATABASE_URL!,authToken:process.env.STREAMWEAVER_TURSO_AUTH_TOKEN!,...(options.nowMs?{now:options.nowMs}:{})}):new StreamWeaverBotActionReplies(options.databasePath,options.nowMs);
    this.botActionRepliesReady=this.botActionReplies instanceof AsyncStreamWeaverBotActionReplies?this.botActionReplies.initialize():Promise.resolve();
    const twitchChannelAllowed = (message: NormalizedChatMessageV1) => options.simulation === true || message.provider !== "twitch" || (options.connections ?? []).some(connection => connection.tenantId === message.tenantId && connection.provider === "twitch" && connection.desired && connection.channelId === message.channelId);
    const botActions = options.botActions ? new StreamWeaverBotActionConsumer(options.botActions, egress, this.botActionReplies, twitchChannelAllowed, options.allowTwitchMedia !== false) : undefined;
    const priorGate = { willHandle: (message: NormalizedChatMessageV1) => relay.willHandle(message) || Boolean(botActions?.willHandle(message)) };
    const secureChoiceExecutor={execute:(invocation:import("./donor-command-runtime.js").StreamWeaverDonorCommandInvocationV1)=>{
      if(invocation.command.donorId!==STREAMWEAVER_SECURE_CHOICE_DONOR_ID)return undefined;
      const execution=this.flows.execution<unknown>(invocation.tenantId,invocation.deliveryId),action=secureChoiceActionFromExecution(execution);
      if(!action)throw new Error("Secure choice configuration is missing from the current flow step");
      const delivery=(execution as {delivery?:import("@spmt/contracts").NormalizedChatDeliveryV1}|undefined)?.delivery;
      if(!delivery)throw new Error("Secure choice flow input is unavailable");
      return this.secureChoices.start({delivery,config:action.config,requestKey:`${invocation.deliveryId}:${action.actionId}`,publicOrigin:options.publicOrigin??process.env.STREAMWEAVER_PUBLIC_ORIGIN??options.client.baseUrl}).text;
    }};
    const grants=options.providerGrants?new SpmtStreamWeaverTwitchGrantSource(options.providerGrants,tenant=>this.runtimeSettings.twitchBroadcaster(tenant),options.allowProviderWrites===true):undefined;
    if (options.killSwitchListener && options.simulation !== true) {
      const listenerGrantSource = grants ?? { getGrant: async () => ({ status: "unavailable" as const, reason: "This composition carries no provider grant authority." }) };
      this.killSwitchListener = new KillSwitchEventSubListener({
        targets: [...killSwitchTargets.values()],
        grantSource: listenerGrantSource,
        onMessage: (message) => this.applyKillSwitchMessage(message),
        onStatus: (event) => {
          // The listener's own life is part of the trail: a channel's
          // trail shows when its hearing started, when Twitch refused
          // it, and when the feed dropped — not just the chat it heard.
          const channels = event.channelId ? [event.channelId] : [...killSwitchTargets.values()].filter((target) => target.tenantId === event.tenantId).map((target) => target.channelId);
          for (const channelId of channels) {
            try { this.killSwitch.appendTrail({ tenantId: event.tenantId, channelId, username: "(listener)", text: event.text, verdict: "listener status", heardAt: new Date().toISOString() }); }
            catch { /* the trail never breaks the runtime */ }
          }
        },
        ...(options.killSwitchListener.socketFactory ? { socketFactory: options.killSwitchListener.socketFactory } : {}),
        ...(options.killSwitchListener.fetchImpl ?? options.providerFetch ? { fetchImpl: options.killSwitchListener.fetchImpl ?? options.providerFetch } : {}),
        ...(options.killSwitchListener.url ? { url: options.killSwitchListener.url } : {}),
        ...(options.killSwitchListener.reconnectDelayMs !== undefined ? { reconnectDelayMs: options.killSwitchListener.reconnectDelayMs } : {}),
      });
    }
    if(grants){this.twitch=new StreamWeaverTwitchCommandAdapter(grants,options.providerFetch);if(options.allowProviderWrites===true)this.eventsub=new StreamWeaverTwitchEventSub(options.databasePath,grants,options.providerFetch);}
    if(this.twitch&&options.allowProviderWrites===true)this.presentation=new StreamWeaverPresentationRuntime({store:this.community,shoutoutStore:this.shoutoutStore,twitch:this.twitch,client:options.client,personas:this.settings,connections:options.connections??[],egress:options.egress,...(options.awardNebulaCheckinBonus?{awardNebulaCheckinBonus:options.awardNebulaCheckinBonus}:{})});
    if(this.twitch&&options.allowProviderWrites===true&&options.simulation!==true&&(options.connections??[]).some(connection=>connection.tenantId==="spacemountainlive"&&connection.provider==="twitch"&&connection.desired))this.stellaLoungeHost=new StreamWeaverStellaLoungeHost({store:new SqliteStreamWeaverStellaLoungeHostStore(options.databasePath),community:this.community,twitch:this.twitch,connections:options.connections??[],egress:options.egress,...(options.nowMs?{nowMs:options.nowMs}:{})});
    this.messageObservers.push({id:"streamweaver.welcome",observe:message=>{if(message.provider!=="twitch"||message.actor.isBot||STREAMWEAVER_KNOWN_BOTS.has(message.actor.username.toLowerCase()))return;const welcomeText=this.community.welcome(message.tenantId,message.provider,message.actor.providerUserId,message.actor.displayName??message.actor.username,message.actor.username);if(welcomeText&&this.community.settings(message.tenantId).welcomeMode==="chat"&&options.allowProviderWrites===true&&options.simulation!==true){void egress.send({schemaVersion:1,tenantId:message.tenantId,provider:"twitch",connectionId:message.connectionId,channelId:message.channelId,text:welcomeText,idempotencyKey:`welcome-chat:${message.tenantId}:${message.actor.providerUserId}:${message.messageId}`}).catch(error=>console.warn("[streamweaver] welcome chat send failed; continuing:",error instanceof Error?error.message:"unknown error"));}}});
    const workflowCommands=new StreamWeaverDonorWorkflowCommands(this.community,this.economy,this.pokemon);
    const socialActions=new StreamWeaverSocialActionExecutor(options.client,options.simulation===true?undefined:this.socialReactions);
    const community=new StreamWeaverCommunityRuntime(this.community,this.economy,options.client,options.allowAssistant!==false,options.simulation!==true&&options.allowProviderWrites===true,this.twitch?activeRideLookup(this.community,this.twitch,options.client):undefined,options.awardNebulaCheckinBonus);
    const services = new DefaultStreamWeaverDonorCommandServices({
      watchtime:{execute:i=>community.watchtime(i)},community:{execute:i=>workflowCommands.execute(i)??community.community(i)},redeems:{execute:i=>community.redeem(i)},translation:this.translationRuntime,
      ...(this.twitch?{twitch:this.twitch}:{}),
      links:this.runtimeSettings,
      moderation:{execute:invocation=>{const workflow=workflowCommands.execute(invocation);if(workflow!==undefined)return workflow;if(invocation.canonicalTrigger!=="!so")return undefined;if(!this.presentation)throw new Error("Live shoutouts are unavailable in this environment");const username=(invocation.target?.username??invocation.args[0]??"").replace(/^@/,"");if(!/^[a-zA-Z0-9_]{1,25}$/.test(username))throw new Error("Usage: !so @username");this.community.requestTask(invocation.tenantId,invocation.deliveryId,{action:"shoutout",username});return `Shoutout queued for @${username}.`;}},
      pokemon:{execute:invocation=>executePokemonCommand(this.pokemon,invocation)},

      bic:new StreamWeaverBicCommandExecutor(new StreamWeaverBicRuntime({store:this.bic,client:options.client})),
      socialEffects:{execute:invocation=>workflowCommands.execute(invocation)??socialActions.execute(invocation)},
      persona:secureChoiceExecutor,
      system:{execute:invocation=>invocation.canonicalTrigger==="!commands" ? `Installed commands: ${this.flows.listInstalledPackages(invocation.tenantId).flatMap(pkg=>pkg.commands.filter(c=>c.enabled).map(c=>c.trigger)).join(", ") || "none"}. Currency: !points, !givepoints, !gamble, !pleader.` : community.system(invocation)}
    });
    const commands = new StreamWeaverDonorCommandConsumer({ services, identities, state: this.commandState, egress, enabled: (tenantId, donorId) => {
      // !sr/!wr belong exclusively to the native HearMeOut suite-action path.
      if (donorId === "sr" || donorId === "wr" || donorId === "songrequest" || donorId === "watchrequest") return false;
      return donorId === "commands-chat" || donorId === "commands-system" || this.flows.donorEnabled(tenantId, donorId);
    }, ...(options.nowMs ? { nowMs: options.nowMs } : {}) });
    const persona = new StreamWeaverChatGatewayConsumer(this.summons, this.settings, new SpmtStreamWeaverPersonaRuntime(options.client,this.research), egress, priorGate,this.research);
    const flows = this.installedFlows = new StreamWeaverInstalledFlowConsumer(this.flows, this.commandState, egress, options.botActions, commands, options.nowMs, {
      device:async ({delivery,deviceId,ownerUserId,action,payload,requestId})=>{
        if(!Object.hasOwn(DEVICE_AUTOMATION_ACTIONS,action))throw new Error("Unsupported device automation action");
        requestId=`sw-device:${createHash("sha256").update(requestId).digest("hex")}`;
        payload=assertDeviceAutomationPayload(action,payload);
        const tenantId=delivery.message.tenantId,capability=DEVICE_AUTOMATION_ACTIONS[action as keyof typeof DEVICE_AUTOMATION_ACTIONS];
        if(options.simulation){const key=`device:${requestId}`,prior=this.commandState.getReceipt(tenantId,key);if(prior)return {output:prior.text};const stateKey=`simulation-device:${deviceId}`,old=this.flows.variables(tenantId,stateKey),state={...old,...Object.fromEntries(Object.entries(payload).map(([k,v])=>[k,String(v)])),action};for(const [name,value] of Object.entries(state))this.flows.setVariable(tenantId,stateKey,name,value);const output=JSON.stringify({simulation:true,deviceId,state});this.commandState.putReceipt({tenantId,deliveryId:key,command:action,text:output,createdAt:new Date().toISOString()});return {output};}
        if(options.allowProviderWrites!==true)throw new Error("Device execution is disabled here. Test the command in a Simulation Room.");
        const result=await options.client.createExecutionJob(tenantId,{ownerAppId:"streamweaver",capabilityId:"companion.device.command.v1",executionOwner:"companion",billedUserId:ownerUserId,meteredResource:"hosted-worker-minutes",usageQuantity:1,executionTarget:"companion",meteringTarget:"companion",input:{command:{schemaVersion:1,tenantId,commandId:requestId,idempotencyKey:requestId,sourceAppId:"streamweaver",targetDeviceId:deviceId,capability,action,payload,requestedByUserId:ownerUserId,requestedAt:delivery.message.occurredAt,requiresConfirmation:false,confirmed:false}}},requestId);
        return {jobId:result.job.id};
      },
      moderation:async({delivery,operation,userName,durationSeconds,reason,messageId,enabled})=>{if(options.simulation)return `Simulated Twitch moderation: ${operation}`;if(options.allowProviderWrites!==true||!this.twitch)throw new Error("Twitch moderation is disabled in this environment");return this.twitch.moderate(delivery.message.tenantId,{operation,userName,...(durationSeconds===undefined?{}:{durationSeconds}),...(reason?{reason}:{}),...(messageId?{messageId}:{}),...(enabled===undefined?{}:{enabled})});},
      getJob:(tenantId,jobId)=>options.simulation&&jobId.startsWith("simulation:")?Promise.resolve({id:jobId,tenantId,state:"succeeded",result:{text:jobId.includes(":assistant:")?"Simulated assistant response.":"Simulated speech playback."}} as unknown as import("@spmt/contracts").ExecutionJobV1):options.client.getExecutionJob(tenantId,jobId),
      points:async({delivery,delta,ownerUserId,requestId})=>{const userId=delivery.message.actor.canonicalUserId;if(!userId)throw new Error("Link your account before using streamer currency flows");const wallet=await new StreamWeaverAdminEconomy(this.economy,delivery.message.tenantId,{listCanonicalUserIds:()=>[userId]}).addPoints(userId,delta,createHash("sha256").update(requestId).digest("hex"),{actorId:ownerUserId});return wallet.balance;},
      speech:async({delivery,text,voice,requestId})=>{
        const spokenText=normalizeTextForTTS(text);
        if(!spokenText)throw new Error("There is no speakable text after removing emotes and emoji");
        if(options.simulation)return{jobId:`simulation:speech:${createHash("sha256").update(requestId+spokenText+String(voice??"")).digest("hex")}`};
        if(options.allowAssistant===false||options.allowProviderWrites!==true)throw new Error("External speech is disabled in this environment");
        const userId=delivery.message.actor.canonicalUserId;if(!userId)throw new Error("Link your account before using speech");
        const result=await options.client.createExecutionJob(delivery.message.tenantId,{ownerAppId:"streamweaver",executionOwner:"stellar-core",capabilityId:"stellar.speech.synthesize.v1",billedUserId:userId,meteredResource:"hosted-worker-minutes",usageQuantity:1,executionTarget:parseExecutionTargetV1(process.env.STELLAR_EXECUTION_TARGET),meteringTarget:"hosted",input:{kind:"stellar.speech.request.v1",text:spokenText,voice:voice||"kokoro:af_heart",remember:false,mediaVisibility:"public"}},`flow-speech:${createHash("sha256").update(requestId).digest("hex")}`);return {jobId:result.job.id};
      },
      assistant:async ({delivery,prompt,requestId})=>{if(options.simulation)return{status:"accepted",jobId:`simulation:assistant:${createHash("sha256").update(requestId+prompt).digest("hex")}`};if(options.allowAssistant===false)return {status:"unavailable",reason:"External assistant execution is disabled in this environment."};const userId=delivery.message.actor.canonicalUserId;if(!userId)return {status:"unavailable",reason:"Link your chat account to SPMT before using assistant flows."};const persona=this.settings.get(delivery.message.tenantId),intent=streamWeaverResearchIntent(prompt),preferences=this.runtimeSettings.research(delivery.message.tenantId);return options.client.invokeCommunityAssistant(delivery.message.tenantId,{userId,message:prompt,...(intent.kind==="query"&&preferences.enabled?{research:{...preferences,query:intent.query}}:{}),surface:"stream",conversationId:`streamweaver:flow:${requestId}`,routingPreference:"automatic",remember:false,...(persona?{presentation:{personaId:persona.personaId,displayName:persona.displayName,instructions:persona.instructions,memoryPolicy:persona.memoryPolicy}}:{})},`streamweaver-assistant:${requestId}`);},
    });
    const economy = new MultiTenantStreamWeaverEconomyCommandConsumer(this.economy, options.client, identities, this.commandState, egress, options.nowMs, Math.random);
    const restreamControl = options.restreamControl;
    const goLiveConnection = (options.connections ?? []).find(connection => connection.tenantId === "spacemountainlive" && connection.provider === "twitch" && connection.desired);
    const goLiveConfig = options.spaceMountainGoLive ?? (restreamControl && goLiveConnection && this.twitch && options.allowProviderWrites === true ? {
      channelId: goLiveConnection.channelId,
      start: async (): Promise<SpaceMountainGoLiveResult> => {
        const verify = () => this.twitch!.uptime("spacemountainlive");
        try {
          const alreadyLive = await verify();
          if (alreadyLive) return { ok: true, state: "already_live", startedAt: alreadyLive.startedAt, verifiedAt: new Date().toISOString() };
        } catch {
          return { ok: false, state: "verification_unavailable" };
        }
        try {
          const response = await (options.providerFetch ?? fetch)(`${restreamControl.origin}/restream/start`, {
            method: "POST",
            headers: { authorization: `Bearer ${restreamControl.credential}`, accept: "application/json" },
            redirect: "manual",
            signal: AbortSignal.timeout(30_000),
          });
          if (!response.ok) return { ok: false, state: "start_failed" };
        } catch {
          return { ok: false, state: "service_unavailable" };
        }
        const deadline = Date.now() + 90_000;
        let verificationFailed = false;
        while (Date.now() < deadline) {
          try {
            const live = await verify();
            verificationFailed = false;
            if (live) return { ok: true, state: "live", startedAt: live.startedAt, verifiedAt: new Date().toISOString() };
          } catch {
            verificationFailed = true;
          }
          await new Promise(resolve => setTimeout(resolve, 2_000));
        }
        return { ok: false, state: verificationFailed ? "verification_unavailable" : "not_live" };
      },
    } : undefined);
    const spaceMountainGoLive: StreamWeaverProviderConsumerV1 | undefined = goLiveConfig ? {
      id: "streamweaver.spacemountain-golive",
      accepts: (message) => message.provider === "twitch" && message.tenantId === "spacemountainlive" && message.channelId === goLiveConfig.channelId && /^!golive$/i.test(message.text.trim()),
      deliver: async (delivery) => {
        const message = delivery.message;
        const source = message as typeof message & { rich?: { mirrored?: boolean } };
        let replyIndex = 0;
        await handleSpaceMountainGoLiveMessage({
          message: message.text, channel: message.channelId === goLiveConfig.channelId ? "spacemountainlive" : message.channelId,
          tenantId: message.tenantId, username: message.actor.username,
          userId: message.actor.canonicalUserId || message.actor.providerUserId,
          self: message.actor.isBot === true, mirrored: source.rich?.mirrored === true,
          botAuthored: message.actor.isBot === true, broadcasterBadge: message.actor.roles.includes("broadcaster"),
        }, {
          start: goLiveConfig.start,
          reply: async (text: string) => options.egress.send({
            schemaVersion: 1, tenantId: message.tenantId, provider: message.provider,
            connectionId: message.connectionId, channelId: message.channelId, text,
            idempotencyKey: `space-mountain-golive:${delivery.deliveryId}:${++replyIndex}`,
          }),
        });
      },
    } : undefined;
    const eventAwards:StreamWeaverProviderConsumerV1={id:"streamweaver.provider-awards",accepts:message=>message.provider==="youtube"&&Boolean(message.rich?.eventType),deliver:async({message})=>{
      if(options.allowProviderWrites!==true)return;
      const userId=message.actor.canonicalUserId??await identities.resolve({tenantId:message.tenantId,provider:message.provider,providerUserId:message.actor.providerUserId,username:message.actor.username,displayName:message.actor.displayName??message.actor.username});
      awardStreamWeaverProviderEvent(this.community,this.economy,{tenantId:message.tenantId,event:`youtube:${message.rich!.eventType}`,sourceId:JSON.stringify([message.provider,message.connectionId,message.channelId,message.messageId]),userId:userId??""});
    }};
    const isNativeGoLiveCommand = (message: NormalizedChatMessageV1) =>
      message.tenantId === "spacemountainlive" && /^!golive$/i.test(message.text.trim());
    const ordinaryConsumers: StreamWeaverProviderConsumerV1[] = [
      eventAwards, relay, ...(botActions ? [botActions] : []),
      ...(options.allowAssistant === false ? [] : [persona]), flows, commands, economy,
    ];
    // Reserve this exact message for the owner-only native handler. Some
    // generic consumers intentionally match broad regex commands, so merely
    // excluding it from the donor-command router is not sufficient.
    this.consumers = [
      ...ordinaryConsumers.map((consumer) => ({
        id: consumer.id,
        accepts: (message: NormalizedChatMessageV1) => !isNativeGoLiveCommand(message) && consumer.accepts(message),
        deliver: (delivery: import("@spmt/contracts").NormalizedChatDeliveryV1) => consumer.deliver(delivery),
      })),
      ...(spaceMountainGoLive ? [spaceMountainGoLive] : []),
    ];
    this.replies = new StreamWeaverPersonaReplyReconciler(this.summons, options.client, egress, { ...(options.now ? { now: options.now } : {}), ...(options.retryDelayMs ? { retryDelayMs: options.retryDelayMs } : {}) });
    const twitchModeration = grants ? async (request: import("./automation/automation-host.js").AutomationTwitchModerationRequest): Promise<boolean> => {
      const grant = await grants.getGrant({ tenantId: request.tenantId, capability: "moderation:manage" });
      if (grant.status !== "ready") return false;
      const fetchImpl = options.providerFetch ?? fetch;
      const headers = { "client-id": grant.clientId, authorization: `Bearer ${grant.accessToken}`, accept: "application/json" };
      try {
        const userResponse = await fetchImpl(`https://api.twitch.tv/helix/users?login=${encodeURIComponent(request.userName.toLowerCase())}`, { headers, signal: AbortSignal.timeout(15_000) });
        if (!userResponse.ok) return false;
        const userJson = await userResponse.json() as { data?: Array<{ id?: string }> };
        const targetUserId = userJson.data?.[0]?.id;
        if (!targetUserId) return false;
        const moderatorId = grant.moderatorId ?? grant.broadcasterId;
        if (request.operation === "unban") {
          const response = await fetchImpl(`https://api.twitch.tv/helix/moderation/bans?broadcaster_id=${encodeURIComponent(grant.broadcasterId)}&moderator_id=${encodeURIComponent(moderatorId)}&user_id=${encodeURIComponent(targetUserId)}`, { method: "DELETE", headers, signal: AbortSignal.timeout(15_000) });
          return response.ok;
        }
        const response = await fetchImpl(`https://api.twitch.tv/helix/moderation/bans?broadcaster_id=${encodeURIComponent(grant.broadcasterId)}&moderator_id=${encodeURIComponent(moderatorId)}`, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify({ data: { user_id: targetUserId, ...(request.operation === "timeout" ? { duration: Math.max(1, Math.trunc(request.durationSeconds ?? 600)) } : {}), ...(request.reason ? { reason: request.reason } : {}) } }), signal: AbortSignal.timeout(15_000) });
        return response.ok;
      } catch { return false; }
    } : undefined;
    const twitchChannel = grants ? async (request: import("./automation/automation-host.js").AutomationTwitchChannelRequest): Promise<boolean> => {
      const value = request.value.trim();
      // Same bounds the Twitch command adapter enforces for setTitle/setGame.
      if (!value || /[\r\n\0]/.test(value) || value.length > (request.operation === "set-title" ? 140 : 100)) return false;
      const grant = await grants.getGrant({ tenantId: request.tenantId, capability: "channel:manage" });
      if (grant.status !== "ready") return false;
      const fetchImpl = options.providerFetch ?? fetch;
      const headers = { "client-id": grant.clientId, authorization: `Bearer ${grant.accessToken}`, accept: "application/json", "content-type": "application/json" };
      try {
        let body: { title: string } | { game_id: string };
        if (request.operation === "set-title") {
          body = { title: value };
        } else {
          const search = await fetchImpl(`https://api.twitch.tv/helix/search/categories?query=${encodeURIComponent(value)}&first=1`, { headers, signal: AbortSignal.timeout(15_000) });
          if (!search.ok) return false;
          const searchJson = await search.json() as { data?: Array<{ id?: string }> };
          const gameId = searchJson.data?.[0]?.id;
          if (!gameId) return false;
          body = { game_id: gameId };
        }
        const response = await fetchImpl(`https://api.twitch.tv/helix/channels?broadcaster_id=${encodeURIComponent(grant.broadcasterId)}`, { method: "PATCH", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000) });
        return response.ok;
      } catch { return false; }
    } : undefined;
    const twitchShoutout = grants ? async (request: import("./automation/automation-host.js").AutomationTwitchShoutoutRequest): Promise<boolean> => {
      // Same login cleaning the Twitch command adapter's sendShoutout uses.
      const login = request.userName.trim().replace(/^@/, "").toLowerCase();
      if (!/^[a-z0-9_]{1,25}$/.test(login)) return false;
      const grant = await grants.getGrant({ tenantId: request.tenantId, capability: "shoutouts:manage" });
      if (grant.status !== "ready") return false;
      const fetchImpl = options.providerFetch ?? fetch;
      const headers = { "client-id": grant.clientId, authorization: `Bearer ${grant.accessToken}`, accept: "application/json" };
      try {
        const userResponse = await fetchImpl(`https://api.twitch.tv/helix/users?login=${encodeURIComponent(login)}`, { headers, signal: AbortSignal.timeout(15_000) });
        if (!userResponse.ok) return false;
        const userJson = await userResponse.json() as { data?: Array<{ id?: string }> };
        const targetId = userJson.data?.[0]?.id;
        if (!targetId) return false;
        const moderatorId = grant.moderatorId ?? grant.broadcasterId;
        const response = await fetchImpl(`https://api.twitch.tv/helix/chat/shoutouts?from_broadcaster_id=${encodeURIComponent(grant.broadcasterId)}&to_broadcaster_id=${encodeURIComponent(targetId)}&moderator_id=${encodeURIComponent(moderatorId)}`, { method: "POST", headers, signal: AbortSignal.timeout(15_000) });
        return response.ok;
      } catch { return false; }
    } : undefined;
    const twitchReward = grants ? async (request: import("./automation/automation-host.js").AutomationTwitchRewardRequest): Promise<boolean> => {
      const rewardId = request.rewardId.trim();
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(rewardId)) return false;
      // Only Helix custom-reward fields, with their real types; anything
      // else in the donor updates object is dropped, and an update with
      // no surviving field fails instead of sending an empty PATCH.
      const allowed: Record<string, "string" | "number" | "boolean"> = {
        title: "string", prompt: "string", background_color: "string",
        cost: "number", global_cooldown_seconds: "number", max_per_stream: "number", max_per_user_per_stream: "number",
        is_enabled: "boolean", is_paused: "boolean", is_user_input_required: "boolean",
        is_global_cooldown_enabled: "boolean", is_max_per_stream_enabled: "boolean",
        is_max_per_user_per_stream_enabled: "boolean", should_redemptions_skip_request_queue: "boolean",
      };
      const body: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(request.updates ?? {})) {
        if (allowed[key] === typeof value) body[key] = value;
      }
      if (typeof body.title === "string" && (body.title.length < 1 || body.title.length > 45)) return false;
      if (typeof body.prompt === "string" && body.prompt.length > 200) return false;
      if (typeof body.cost === "number" && (!Number.isInteger(body.cost) || body.cost < 1)) return false;
      if (!Object.keys(body).length) return false;
      const grant = await grants.getGrant({ tenantId: request.tenantId, capability: "rewards:manage" });
      if (grant.status !== "ready") return false;
      const fetchImpl = options.providerFetch ?? fetch;
      try {
        const response = await fetchImpl(`https://api.twitch.tv/helix/channel_points/custom_rewards?broadcaster_id=${encodeURIComponent(grant.broadcasterId)}&id=${encodeURIComponent(rewardId)}`, { method: "PATCH", headers: { "client-id": grant.clientId, authorization: `Bearer ${grant.accessToken}`, accept: "application/json", "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000) });
        return response.ok;
      } catch { return false; }
    } : undefined;
    const twitchCommercial = grants ? async (request: import("./automation/automation-host.js").AutomationTwitchCommercialRequest): Promise<boolean> => {
      // Helix only accepts these commercial lengths; anything else fails
      // plainly instead of sending a request Twitch would reject.
      if (![30, 60, 90, 120, 150, 180].includes(request.durationSeconds)) return false;
      const grant = await grants.getGrant({ tenantId: request.tenantId, capability: "ads:manage" });
      if (grant.status !== "ready") return false;
      const fetchImpl = options.providerFetch ?? fetch;
      try {
        const response = await fetchImpl("https://api.twitch.tv/helix/channels/commercial", { method: "POST", headers: { "client-id": grant.clientId, authorization: `Bearer ${grant.accessToken}`, accept: "application/json", "content-type": "application/json" }, body: JSON.stringify({ broadcaster_id: grant.broadcasterId, length: request.durationSeconds }), signal: AbortSignal.timeout(15_000) });
        return response.ok;
      } catch { return false; }
    } : undefined;
    const twitchMarker = grants ? async (request: import("./automation/automation-host.js").AutomationTwitchMarkerRequest): Promise<boolean> => {
      // Helix caps the optional description at 140 characters; anything
      // longer (or carrying control characters) fails plainly instead of
      // sending a request Twitch would reject or silently truncate.
      const description = request.description.trim();
      if (description.length > 140 || /[\r\n\0]/.test(description)) return false;
      // channel:manage already carries channel:manage:broadcast, one of
      // the two scopes Helix accepts for creating a stream marker.
      const grant = await grants.getGrant({ tenantId: request.tenantId, capability: "channel:manage" });
      if (grant.status !== "ready") return false;
      const fetchImpl = options.providerFetch ?? fetch;
      try {
        const response = await fetchImpl("https://api.twitch.tv/helix/streams/markers", { method: "POST", headers: { "client-id": grant.clientId, authorization: `Bearer ${grant.accessToken}`, accept: "application/json", "content-type": "application/json" }, body: JSON.stringify({ user_id: grant.broadcasterId, ...(description ? { description } : {}) }), signal: AbortSignal.timeout(15_000) });
        return response.ok;
      } catch { return false; }
    } : undefined;
    const twitchUserInfo = grants ? async (request: import("./automation/automation-host.js").AutomationTwitchUserInfoRequest): Promise<import("./automation/automation-host.js").AutomationTwitchUserInfo | undefined> => {
      // Same login cleaning the Twitch command adapter's lookups use.
      const login = request.userName.trim().replace(/^@/, "").toLowerCase();
      if (!/^[a-z0-9_]{1,25}$/.test(login)) return undefined;
      // users:read is already registered with no scopes; Helix GET
      // /users needs no user scope, so no reauthorization is needed.
      const grant = await grants.getGrant({ tenantId: request.tenantId, capability: "users:read" });
      if (grant.status !== "ready") return undefined;
      const fetchImpl = options.providerFetch ?? fetch;
      try {
        const response = await fetchImpl(`https://api.twitch.tv/helix/users?login=${encodeURIComponent(login)}`, { headers: { "client-id": grant.clientId, authorization: `Bearer ${grant.accessToken}`, accept: "application/json" }, signal: AbortSignal.timeout(15_000) });
        if (!response.ok) return undefined;
        const json = await response.json() as { data?: Array<Record<string, unknown>> };
        const user = json.data?.[0];
        if (!user || typeof user.id !== "string" || typeof user.login !== "string") return undefined;
        // Only the donor variable fields, only when they are strings;
        // email and anything else Helix returns never crosses.
        const info: import("./automation/automation-host.js").AutomationTwitchUserInfo = { id: user.id, login: user.login };
        for (const key of ["display_name", "type", "broadcaster_type", "description", "profile_image_url", "created_at"] as const) {
          if (typeof user[key] === "string") info[key] = user[key];
        }
        return info;
      } catch { return undefined; }
    } : undefined;
    const twitchChatModeration = grants ? async (request: import("./automation/automation-host.js").AutomationTwitchChatModerationRequest): Promise<boolean> => {
      // No message id means clear chat, so a present-but-unusable id
      // fails plainly here instead of degrading into a clear. Twitch
      // message ids are UUID-shaped; the same id bound the reward road
      // uses covers them without accepting whitespace or controls.
      const messageId = request.messageId?.trim();
      if (request.messageId !== undefined && !/^[A-Za-z0-9_-]{1,128}$/.test(messageId ?? "")) return false;
      const grant = await grants.getGrant({ tenantId: request.tenantId, capability: "chat-messages:manage" });
      if (grant.status !== "ready") return false;
      const fetchImpl = options.providerFetch ?? fetch;
      const moderatorId = grant.moderatorId ?? grant.broadcasterId;
      try {
        const response = await fetchImpl(`https://api.twitch.tv/helix/moderation/chat?broadcaster_id=${encodeURIComponent(grant.broadcasterId)}&moderator_id=${encodeURIComponent(moderatorId)}${messageId ? `&message_id=${encodeURIComponent(messageId)}` : ""}`, { method: "DELETE", headers: { "client-id": grant.clientId, authorization: `Bearer ${grant.accessToken}`, accept: "application/json" }, signal: AbortSignal.timeout(15_000) });
        return response.ok;
      } catch { return false; }
    } : undefined;
    const twitchSlowMode = grants ? async (request: import("./automation/automation-host.js").AutomationTwitchSlowModeRequest): Promise<boolean> => {
      // Helix slow_mode_wait_time accepts 3-120 seconds. An enabled
      // request outside that fails plainly instead of being clamped
      // into a wait the automation never asked for.
      if (request.enabled && (!Number.isInteger(request.waitSeconds) || request.waitSeconds < 3 || request.waitSeconds > 120)) return false;
      const grant = await grants.getGrant({ tenantId: request.tenantId, capability: "chat-settings:manage" });
      if (grant.status !== "ready") return false;
      const fetchImpl = options.providerFetch ?? fetch;
      const moderatorId = grant.moderatorId ?? grant.broadcasterId;
      try {
        const response = await fetchImpl(`https://api.twitch.tv/helix/chat/settings?broadcaster_id=${encodeURIComponent(grant.broadcasterId)}&moderator_id=${encodeURIComponent(moderatorId)}`, { method: "PATCH", headers: { "client-id": grant.clientId, authorization: `Bearer ${grant.accessToken}`, "content-type": "application/json", accept: "application/json" }, body: JSON.stringify(request.enabled ? { slow_mode: true, slow_mode_wait_time: request.waitSeconds } : { slow_mode: false }), signal: AbortSignal.timeout(15_000) });
        return response.ok;
      } catch { return false; }
    } : undefined;
    const twitchRaid = grants ? async (request: import("./automation/automation-host.js").AutomationTwitchRaidRequest): Promise<boolean> => {
      // A start needs a real target login, cleaned the same way the
      // shoutout road cleans it; an unusable name fails plainly
      // instead of raiding nobody (or, worse, the wrong channel).
      const login = (request.userName ?? "").trim().replace(/^@/, "").toLowerCase();
      if (request.operation === "start" && !/^[a-z0-9_]{1,25}$/.test(login)) return false;
      const grant = await grants.getGrant({ tenantId: request.tenantId, capability: "raids:manage" });
      if (grant.status !== "ready") return false;
      const fetchImpl = options.providerFetch ?? fetch;
      const headers = { "client-id": grant.clientId, authorization: `Bearer ${grant.accessToken}`, accept: "application/json" };
      try {
        if (request.operation === "cancel") {
          const response = await fetchImpl(`https://api.twitch.tv/helix/raids?broadcaster_id=${encodeURIComponent(grant.broadcasterId)}`, { method: "DELETE", headers, signal: AbortSignal.timeout(15_000) });
          return response.ok;
        }
        const userResponse = await fetchImpl(`https://api.twitch.tv/helix/users?login=${encodeURIComponent(login)}`, { headers, signal: AbortSignal.timeout(15_000) });
        if (!userResponse.ok) return false;
        const userJson = await userResponse.json() as { data?: Array<{ id?: string }> };
        const targetId = userJson.data?.[0]?.id;
        if (!targetId || targetId === grant.broadcasterId) return false;
        const response = await fetchImpl(`https://api.twitch.tv/helix/raids?from_broadcaster_id=${encodeURIComponent(grant.broadcasterId)}&to_broadcaster_id=${encodeURIComponent(targetId)}`, { method: "POST", headers, signal: AbortSignal.timeout(15_000) });
        return response.ok;
      } catch { return false; }
    } : undefined;
    const twitchPoll = grants ? async (request: import("./automation/automation-host.js").AutomationTwitchPollRequest): Promise<boolean> => {
      // Helix caps: title 60 chars, 2-5 choices of 25 chars, duration
      // 15-1800 seconds. Anything outside fails plainly instead of
      // being trimmed into a poll the automation never asked for.
      const title = (request.title ?? "").trim();
      const choices = (request.choices ?? []).map((choice) => String(choice).trim());
      if (request.operation === "create" && (!title || title.length > 60 || choices.length < 2 || choices.length > 5 || choices.some((choice) => !choice || choice.length > 25) || !Number.isInteger(request.durationSeconds) || (request.durationSeconds ?? 0) < 15 || (request.durationSeconds ?? 0) > 1800)) return false;
      const status = (request.status ?? "TERMINATED").trim().toUpperCase();
      if (request.operation === "end" && status !== "TERMINATED" && status !== "ARCHIVED") return false;
      const grant = await grants.getGrant({ tenantId: request.tenantId, capability: "polls:manage" });
      if (grant.status !== "ready") return false;
      const fetchImpl = options.providerFetch ?? fetch;
      const headers = { "client-id": grant.clientId, authorization: `Bearer ${grant.accessToken}`, "content-type": "application/json", accept: "application/json" };
      try {
        if (request.operation === "create") {
          const response = await fetchImpl("https://api.twitch.tv/helix/polls", { method: "POST", headers, body: JSON.stringify({ broadcaster_id: grant.broadcasterId, title, choices: choices.map((choice) => ({ title: choice })), duration: request.durationSeconds }), signal: AbortSignal.timeout(15_000) });
          return response.ok;
        }
        let pollId = (request.pollId ?? "").trim();
        if (!pollId) {
          // A create through this road surfaces no id, so an end with
          // no id ends the broadcaster's currently active poll.
          const listResponse = await fetchImpl(`https://api.twitch.tv/helix/polls?broadcaster_id=${encodeURIComponent(grant.broadcasterId)}`, { headers, signal: AbortSignal.timeout(15_000) });
          if (!listResponse.ok) return false;
          const listJson = await listResponse.json() as { data?: Array<{ id?: string; status?: string }> };
          pollId = listJson.data?.find((poll) => poll.status === "ACTIVE")?.id ?? "";
          if (!pollId) return false;
        }
        const response = await fetchImpl("https://api.twitch.tv/helix/polls", { method: "PATCH", headers, body: JSON.stringify({ broadcaster_id: grant.broadcasterId, id: pollId, status }), signal: AbortSignal.timeout(15_000) });
        return response.ok;
      } catch { return false; }
    } : undefined;
    const discordSend = options.providerGrants && options.allowProviderWrites === true ? async (tenantId: string, channelId: string, message: string, embed?: { description: string; color: number }): Promise<void> => {
      // Discord caps message content at 2000 characters and channel
      // ids are snowflakes; anything else fails plainly instead of
      // sending a request Discord would reject or truncating silently.
      // The embed road keeps the same checks: the description is the
      // message, so the same 1-2000 bound applies, and the color must
      // be a real 24-bit RGB integer Discord will accept.
      if (!/^\d{5,30}$/.test(channelId.trim())) throw new Error("Discord channelId must be a channel snowflake id.");
      if (!message || message.length > 2000) throw new Error("Discord message must be 1-2000 characters.");
      if (embed && (!embed.description || embed.description.length > 2000)) throw new Error("Discord embed description must be 1-2000 characters.");
      if (embed && (!Number.isInteger(embed.color) || embed.color < 0 || embed.color > 0xffffff)) throw new Error("Discord embed color must be a 24-bit RGB integer.");
      const connection = (options.connections ?? []).find((candidate) => candidate.tenantId === tenantId && candidate.provider === "discord" && candidate.desired);
      if (!connection) throw new Error("No desired Discord connection is configured for this tenant.");
      // The same provider-chat grant (gateway + messages:write) Chat
      // Gateway sends with; its access token is the bot token. The
      // account id falls back to the connection channel id, mirroring
      // how Chat Gateway registers the shared Discord connection.
      const grant = await options.providerGrants!.issueProviderGrant(tenantId, "discord", connection.providerAccountId ?? connection.channelId, "provider-chat", ["gateway", "messages:write"], 300);
      const fetchImpl = options.providerFetch ?? fetch;
      // Embed set posts an embeds array carrying the description and
      // color instead of plain content; embed unset posts plain
      // content exactly as before. Allowed mentions stay fenced off
      // in both shapes.
      const payload = embed
        ? { embeds: [{ description: embed.description, color: embed.color }], allowed_mentions: { parse: [] } }
        : { content: message, allowed_mentions: { parse: [] } };
      const response = await fetchImpl(`https://discord.com/api/v10/channels/${encodeURIComponent(channelId.trim())}/messages`, { method: "POST", headers: { authorization: `Bot ${grant.credential.accessToken}`, "content-type": "application/json", accept: "application/json" }, body: JSON.stringify(payload), signal: AbortSignal.timeout(15_000) });
      if (!response.ok) throw new Error(`Discord message send failed with status ${response.status}.`);
    } : undefined;
    const discordSendDM = options.providerGrants && options.allowProviderWrites === true ? async (tenantId: string, userId: string, message: string): Promise<void> => {
      // Same plain-failure discipline as discordSend: snowflake user id
      // and Discord's 2000-character cap checked before any grant.
      if (!/^\d{5,30}$/.test(userId.trim())) throw new Error("Discord userId must be a user snowflake id.");
      if (!message || message.length > 2000) throw new Error("Discord message must be 1-2000 characters.");
      const connection = (options.connections ?? []).find((candidate) => candidate.tenantId === tenantId && candidate.provider === "discord" && candidate.desired);
      if (!connection) throw new Error("No desired Discord connection is configured for this tenant.");
      // The same provider-chat grant discordSend uses; its access token
      // is the bot token. A bot DM is two calls: open (or reuse) the DM
      // channel for the recipient, then post into it.
      const grant = await options.providerGrants!.issueProviderGrant(tenantId, "discord", connection.providerAccountId ?? connection.channelId, "provider-chat", ["gateway", "messages:write"], 300);
      const fetchImpl = options.providerFetch ?? fetch;
      const headers = { authorization: `Bot ${grant.credential.accessToken}`, "content-type": "application/json", accept: "application/json" };
      const open = await fetchImpl("https://discord.com/api/v10/users/@me/channels", { method: "POST", headers, body: JSON.stringify({ recipient_id: userId.trim() }), signal: AbortSignal.timeout(15_000) });
      if (!open.ok) throw new Error(`Discord DM channel open failed with status ${open.status}.`);
      const dmChannel = await open.json().catch(() => null) as { id?: unknown } | null;
      if (typeof dmChannel?.id !== "string" || !/^\d{5,30}$/.test(dmChannel.id)) throw new Error("Discord DM channel open returned no usable channel id.");
      const response = await fetchImpl(`https://discord.com/api/v10/channels/${encodeURIComponent(dmChannel.id)}/messages`, { method: "POST", headers, body: JSON.stringify({ content: message, allowed_mentions: { parse: [] } }), signal: AbortSignal.timeout(15_000) });
      if (!response.ok) throw new Error(`Discord DM send failed with status ${response.status}.`);
    } : undefined;
    const discordRole = options.providerGrants && options.allowProviderWrites === true ? async (tenantId: string, operation: "add" | "remove", guildId: string, userId: string, roleId: string): Promise<void> => {
      // Same plain-failure discipline as discordSend: all three ids
      // must be snowflakes before any grant is issued.
      if (!/^\d{5,30}$/.test(guildId.trim())) throw new Error("Discord guildId must be a guild snowflake id.");
      if (!/^\d{5,30}$/.test(userId.trim())) throw new Error("Discord userId must be a user snowflake id.");
      if (!/^\d{5,30}$/.test(roleId.trim())) throw new Error("Discord roleId must be a role snowflake id.");
      const connection = (options.connections ?? []).find((candidate) => candidate.tenantId === tenantId && candidate.provider === "discord" && candidate.desired);
      if (!connection) throw new Error("No desired Discord connection is configured for this tenant.");
      // The same provider-chat grant discordSend uses; its access token
      // is the bot token. Role changes additionally need the bot to
      // hold Discord's Manage Roles permission in the guild and to
      // outrank the role; Discord's 403 surfaces plainly below.
      const grant = await options.providerGrants!.issueProviderGrant(tenantId, "discord", connection.providerAccountId ?? connection.channelId, "provider-chat", ["gateway", "messages:write"], 300);
      const fetchImpl = options.providerFetch ?? fetch;
      const response = await fetchImpl(`https://discord.com/api/v10/guilds/${encodeURIComponent(guildId.trim())}/members/${encodeURIComponent(userId.trim())}/roles/${encodeURIComponent(roleId.trim())}`, { method: operation === "add" ? "PUT" : "DELETE", headers: { authorization: `Bot ${grant.credential.accessToken}`, accept: "application/json" }, signal: AbortSignal.timeout(15_000) });
      if (!response.ok) throw new Error(`Discord ${operation} role failed with status ${response.status}.`);
    } : undefined;
    const discordChannel = options.providerGrants && options.allowProviderWrites === true ? async (tenantId: string, operation: "create" | "delete", guildId: string, channelName: string, channelType: string, channelId: string): Promise<void> => {
      // Same plain-failure discipline as discordSend: ids, name, and
      // channel type are all checked before any grant is issued.
      // Handler channel types use the donor's discord.js names;
      // Discord's REST API wants the numeric type.
      const channelTypes: Record<string, number> = { GUILD_TEXT: 0, GUILD_VOICE: 2, GUILD_CATEGORY: 4, GUILD_ANNOUNCEMENT: 5, GUILD_NEWS: 5, GUILD_STAGE_VOICE: 13, GUILD_FORUM: 15, GUILD_MEDIA: 16 };
      const typeKey = channelType.trim().toUpperCase();
      const numericType = channelTypes[typeKey] ?? (/^(0|2|4|5|13|15|16)$/.test(typeKey) ? Number(typeKey) : undefined);
      if (operation === "create") {
        if (!/^\d{5,30}$/.test(guildId.trim())) throw new Error("Discord guildId must be a guild snowflake id.");
        if (!channelName.trim() || channelName.trim().length > 100) throw new Error("Discord channelName must be 1-100 characters.");
        if (numericType === undefined) throw new Error(`Discord channelType ${channelType} is not a known guild channel type.`);
      } else if (!/^\d{5,30}$/.test(channelId.trim())) {
        throw new Error("Discord channelId must be a channel snowflake id.");
      }
      const connection = (options.connections ?? []).find((candidate) => candidate.tenantId === tenantId && candidate.provider === "discord" && candidate.desired);
      if (!connection) throw new Error("No desired Discord connection is configured for this tenant.");
      // The same provider-chat grant discordSend uses; its access token
      // is the bot token. Channel changes additionally need the bot to
      // hold Discord's Manage Channels permission in the guild;
      // Discord's 403 surfaces plainly below.
      const grant = await options.providerGrants!.issueProviderGrant(tenantId, "discord", connection.providerAccountId ?? connection.channelId, "provider-chat", ["gateway", "messages:write"], 300);
      const fetchImpl = options.providerFetch ?? fetch;
      const response = operation === "create"
        ? await fetchImpl(`https://discord.com/api/v10/guilds/${encodeURIComponent(guildId.trim())}/channels`, { method: "POST", headers: { authorization: `Bot ${grant.credential.accessToken}`, "content-type": "application/json", accept: "application/json" }, body: JSON.stringify({ name: channelName.trim(), type: numericType }), signal: AbortSignal.timeout(15_000) })
        : await fetchImpl(`https://discord.com/api/v10/channels/${encodeURIComponent(channelId.trim())}`, { method: "DELETE", headers: { authorization: `Bot ${grant.credential.accessToken}`, accept: "application/json" }, signal: AbortSignal.timeout(15_000) });
      if (!response.ok) throw new Error(`Discord ${operation} channel failed with status ${response.status}.`);
    } : undefined;
    const discordReaction = options.providerGrants && options.allowProviderWrites === true ? async (tenantId: string, channelId: string, messageId: string, emoji: string): Promise<void> => {
      // Same plain-failure discipline as discordSend: snowflake ids
      // and a usable emoji are checked before any grant is issued.
      // Discord wants a unicode emoji or a custom emoji as name:id in
      // the URL; the donor's <:name:id> / <a:name:id> markup is
      // normalized to that form, anything with path or whitespace
      // characters fails plainly instead of building a broken URL.
      if (!/^\d{5,30}$/.test(channelId.trim())) throw new Error("Discord channelId must be a channel snowflake id.");
      if (!/^\d{5,30}$/.test(messageId.trim())) throw new Error("Discord messageId must be a message snowflake id.");
      const custom = emoji.trim().match(/^<a?:([A-Za-z0-9_]{2,32}):(\d{5,30})>$/);
      const reaction = custom ? `${custom[1]}:${custom[2]}` : emoji.trim();
      if (!reaction || reaction.length > 100 || (!reaction.includes(":") && /^[\x00-\x7F]+$/.test(reaction)) || /[\s/?#]/.test(reaction) || (reaction.includes(":") && !/^[A-Za-z0-9_]{2,32}:\d{5,30}$/.test(reaction))) throw new Error("Discord emoji must be a unicode emoji or a custom emoji as name:id.");
      const connection = (options.connections ?? []).find((candidate) => candidate.tenantId === tenantId && candidate.provider === "discord" && candidate.desired);
      if (!connection) throw new Error("No desired Discord connection is configured for this tenant.");
      // The same provider-chat grant discordSend uses; its access token
      // is the bot token. Reactions additionally need the bot to hold
      // Discord's Add Reactions permission in the channel (and Read
      // Message History); Discord's 403 surfaces plainly below.
      const grant = await options.providerGrants!.issueProviderGrant(tenantId, "discord", connection.providerAccountId ?? connection.channelId, "provider-chat", ["gateway", "messages:write"], 300);
      const fetchImpl = options.providerFetch ?? fetch;
      const response = await fetchImpl(`https://discord.com/api/v10/channels/${encodeURIComponent(channelId.trim())}/messages/${encodeURIComponent(messageId.trim())}/reactions/${encodeURIComponent(reaction)}/@me`, { method: "PUT", headers: { authorization: `Bot ${grant.credential.accessToken}`, accept: "application/json" }, signal: AbortSignal.timeout(15_000) });
      if (!response.ok) throw new Error(`Discord add reaction failed with status ${response.status}.`);
    } : undefined;
    const discordPresence = options.discordPresence && options.allowProviderWrites === true ? async (tenantId: string, status: string, activity: string, activityType: string): Promise<void> => {
      // Presence has no REST road and no grant carries it: Chat
      // Gateway owns the Discord socket, so this validates the
      // donor's status/activity words, maps the activity type to
      // Discord's numeric form, and forwards to the gateway road
      // the composition wired in. Anything unusable fails plainly
      // before the socket is touched.
      const cleanStatus = status.trim().toLowerCase();
      if (!["online", "idle", "dnd", "invisible"].includes(cleanStatus)) throw new Error("Discord presence status must be online, idle, dnd, or invisible.");
      const activityTypes: Record<string, number> = { PLAYING: 0, STREAMING: 1, LISTENING: 2, WATCHING: 3, COMPETING: 5 };
      const cleanActivity = activity.trim();
      const numericType = activityTypes[activityType.trim().toUpperCase()];
      if (cleanActivity && numericType === undefined) throw new Error(`Discord presence activityType ${activityType} is not PLAYING, STREAMING, LISTENING, WATCHING, or COMPETING.`);
      // Discord only shows a streaming activity with a stream URL,
      // and this sub-action carries no URL field, so a streaming
      // presence would silently show nothing; fail plainly instead.
      if (cleanActivity && numericType === 1) throw new Error("Discord streaming presence needs a stream URL, which this sub-action does not carry; use PLAYING, LISTENING, WATCHING, or COMPETING.");
      if (cleanActivity.length > 128) throw new Error("Discord presence activity must be at most 128 characters.");
      const connection = (options.connections ?? []).find((candidate) => candidate.tenantId === tenantId && candidate.provider === "discord" && candidate.desired);
      if (!connection) throw new Error("No desired Discord connection is configured for this tenant.");
      await options.discordPresence!({ tenantId, connectionId: connection.connectionId, status: cleanStatus, ...(cleanActivity ? { activityName: cleanActivity, activityType: numericType } : {}) });
    } : undefined;
    const youtubeSend = options.providerGrants && options.allowProviderWrites === true ? async (tenantId: string, message: string): Promise<void> => {
      // Same plain-failure discipline as discordSend: YouTube live
      // chat messages cap at 200 characters, checked before any
      // grant is issued instead of truncating silently.
      if (!message || message.length > 200) throw new Error("YouTube message must be 1-200 characters.");
      const connection = (options.connections ?? []).find((candidate) => candidate.tenantId === tenantId && candidate.provider === "youtube" && candidate.desired);
      if (!connection) throw new Error("No desired YouTube connection is configured for this tenant.");
      // The same provider-chat grant (youtube.force-ssl) Chat Gateway
      // sends with; its access token is the channel OAuth token. The
      // live chat id comes from the grant metadata when SPMT carries
      // it, otherwise from the channel's active broadcast, mirroring
      // the Chat Gateway YouTube driver.
      const grant = await options.providerGrants!.issueProviderGrant(tenantId, "youtube", connection.providerAccountId ?? connection.channelId, "provider-chat", ["https://www.googleapis.com/auth/youtube.force-ssl"], 300);
      const fetchImpl = options.providerFetch ?? fetch;
      const headers = { authorization: `Bearer ${grant.credential.accessToken}`, "content-type": "application/json", accept: "application/json" };
      let liveChatId = grant.credential.metadata.liveChatId;
      if (!liveChatId) {
        const lookup = await fetchImpl("https://www.googleapis.com/youtube/v3/liveBroadcasts?part=snippet&broadcastStatus=active&broadcastType=all&maxResults=50", { headers, signal: AbortSignal.timeout(15_000) });
        if (!lookup.ok) throw new Error(`YouTube live broadcast lookup failed with status ${lookup.status}.`);
        const broadcasts = await lookup.json().catch(() => null) as { items?: Array<{ snippet?: { channelId?: unknown; liveChatId?: unknown } }> } | null;
        const broadcast = broadcasts?.items?.find((item) => !connection.channelId || item.snippet?.channelId === connection.channelId);
        liveChatId = typeof broadcast?.snippet?.liveChatId === "string" ? broadcast.snippet.liveChatId : undefined;
      }
      if (!liveChatId) throw new Error("No active YouTube live chat was found for this channel.");
      const response = await fetchImpl("https://www.googleapis.com/youtube/v3/liveChat/messages?part=snippet", { method: "POST", headers, body: JSON.stringify({ snippet: { liveChatId, type: "textMessageEvent", textMessageDetails: { messageText: message } } }), signal: AbortSignal.timeout(15_000) });
      if (!response.ok) throw new Error(`YouTube message send failed with status ${response.status}.`);
    } : undefined;
    const youtubeDelete = options.providerGrants && options.allowProviderWrites === true ? async (tenantId: string, messageId: string): Promise<void> => {
      // Same plain-failure discipline as youtubeSend: the message id
      // is checked before any grant is issued. YouTube live chat
      // message ids are opaque tokens; anything with whitespace or
      // path characters fails plainly instead of building a broken
      // request.
      if (!/^[A-Za-z0-9._-]{1,255}$/.test(messageId.trim())) throw new Error("YouTube messageId must be a live chat message id.");
      const connection = (options.connections ?? []).find((candidate) => candidate.tenantId === tenantId && candidate.provider === "youtube" && candidate.desired);
      if (!connection) throw new Error("No desired YouTube connection is configured for this tenant.");
      // The same provider-chat grant (youtube.force-ssl) youtubeSend
      // uses; its access token is the channel OAuth token. Deleting
      // additionally needs that account to moderate the live chat;
      // YouTube's 403 surfaces plainly below.
      const grant = await options.providerGrants!.issueProviderGrant(tenantId, "youtube", connection.providerAccountId ?? connection.channelId, "provider-chat", ["https://www.googleapis.com/auth/youtube.force-ssl"], 300);
      const fetchImpl = options.providerFetch ?? fetch;
      const response = await fetchImpl(`https://www.googleapis.com/youtube/v3/liveChat/messages?id=${encodeURIComponent(messageId.trim())}`, { method: "DELETE", headers: { authorization: `Bearer ${grant.credential.accessToken}`, accept: "application/json" }, signal: AbortSignal.timeout(15_000) });
      if (!response.ok) throw new Error(`YouTube message delete failed with status ${response.status}.`);
    } : undefined;
    const youtubeTimeout = options.providerGrants && options.allowProviderWrites === true ? async (tenantId: string, userId: string, durationSeconds: number): Promise<void> => {
      // Same plain-failure discipline as youtubeSend: the target
      // channel id and duration are checked before any grant is
      // issued. YouTube temporary live chat bans cap at 86400
      // seconds (24 hours); anything outside 1-86400 fails plainly
      // instead of being clamped silently.
      if (!/^UC[A-Za-z0-9_-]{22}$/.test(userId.trim())) throw new Error("YouTube userId must be a channel id.");
      if (!Number.isInteger(durationSeconds) || durationSeconds < 1 || durationSeconds > 86400) throw new Error("YouTube timeout duration must be 1-86400 seconds.");
      const connection = (options.connections ?? []).find((candidate) => candidate.tenantId === tenantId && candidate.provider === "youtube" && candidate.desired);
      if (!connection) throw new Error("No desired YouTube connection is configured for this tenant.");
      // The same provider-chat grant (youtube.force-ssl) youtubeSend
      // uses; its access token is the channel OAuth token. Timing
      // out additionally needs that account to moderate the live
      // chat; YouTube's 403 surfaces plainly below. The live chat
      // id resolves the same way youtubeSend resolves it.
      const grant = await options.providerGrants!.issueProviderGrant(tenantId, "youtube", connection.providerAccountId ?? connection.channelId, "provider-chat", ["https://www.googleapis.com/auth/youtube.force-ssl"], 300);
      const fetchImpl = options.providerFetch ?? fetch;
      const headers = { authorization: `Bearer ${grant.credential.accessToken}`, "content-type": "application/json", accept: "application/json" };
      let liveChatId = grant.credential.metadata.liveChatId;
      if (!liveChatId) {
        const lookup = await fetchImpl("https://www.googleapis.com/youtube/v3/liveBroadcasts?part=snippet&broadcastStatus=active&broadcastType=all&maxResults=50", { headers, signal: AbortSignal.timeout(15_000) });
        if (!lookup.ok) throw new Error(`YouTube live broadcast lookup failed with status ${lookup.status}.`);
        const broadcasts = await lookup.json().catch(() => null) as { items?: Array<{ snippet?: { channelId?: unknown; liveChatId?: unknown } }> } | null;
        const broadcast = broadcasts?.items?.find((item) => !connection.channelId || item.snippet?.channelId === connection.channelId);
        liveChatId = typeof broadcast?.snippet?.liveChatId === "string" ? broadcast.snippet.liveChatId : undefined;
      }
      if (!liveChatId) throw new Error("No active YouTube live chat was found for this channel.");
      const response = await fetchImpl("https://www.googleapis.com/youtube/v3/liveChat/bans?part=snippet", { method: "POST", headers, body: JSON.stringify({ snippet: { liveChatId, type: "temporary", banDurationSeconds: String(durationSeconds), bannedUserDetails: { channelId: userId.trim() } } }), signal: AbortSignal.timeout(15_000) });
      if (!response.ok) throw new Error(`YouTube timeout user failed with status ${response.status}.`);
    } : undefined;
    const youtubeBan = options.providerGrants && options.allowProviderWrites === true ? async (tenantId: string, userId: string): Promise<void> => {
      // Same plain-failure discipline as youtubeTimeout: the target
      // channel id is checked before any grant is issued. A
      // permanent liveChatBan carries no banDurationSeconds; that
      // field is temporary-only.
      if (!/^UC[A-Za-z0-9_-]{22}$/.test(userId.trim())) throw new Error("YouTube userId must be a channel id.");
      const connection = (options.connections ?? []).find((candidate) => candidate.tenantId === tenantId && candidate.provider === "youtube" && candidate.desired);
      if (!connection) throw new Error("No desired YouTube connection is configured for this tenant.");
      // The same provider-chat grant (youtube.force-ssl) youtubeSend
      // uses; its access token is the channel OAuth token. Banning
      // additionally needs that account to moderate the live chat;
      // YouTube's 403 surfaces plainly below. The live chat id
      // resolves the same way youtubeSend resolves it.
      const grant = await options.providerGrants!.issueProviderGrant(tenantId, "youtube", connection.providerAccountId ?? connection.channelId, "provider-chat", ["https://www.googleapis.com/auth/youtube.force-ssl"], 300);
      const fetchImpl = options.providerFetch ?? fetch;
      const headers = { authorization: `Bearer ${grant.credential.accessToken}`, "content-type": "application/json", accept: "application/json" };
      let liveChatId = grant.credential.metadata.liveChatId;
      if (!liveChatId) {
        const lookup = await fetchImpl("https://www.googleapis.com/youtube/v3/liveBroadcasts?part=snippet&broadcastStatus=active&broadcastType=all&maxResults=50", { headers, signal: AbortSignal.timeout(15_000) });
        if (!lookup.ok) throw new Error(`YouTube live broadcast lookup failed with status ${lookup.status}.`);
        const broadcasts = await lookup.json().catch(() => null) as { items?: Array<{ snippet?: { channelId?: unknown; liveChatId?: unknown } }> } | null;
        const broadcast = broadcasts?.items?.find((item) => !connection.channelId || item.snippet?.channelId === connection.channelId);
        liveChatId = typeof broadcast?.snippet?.liveChatId === "string" ? broadcast.snippet.liveChatId : undefined;
      }
      if (!liveChatId) throw new Error("No active YouTube live chat was found for this channel.");
      const response = await fetchImpl("https://www.googleapis.com/youtube/v3/liveChat/bans?part=snippet", { method: "POST", headers, body: JSON.stringify({ snippet: { liveChatId, type: "permanent", bannedUserDetails: { channelId: userId.trim() } } }), signal: AbortSignal.timeout(15_000) });
      if (!response.ok) throw new Error(`YouTube ban user failed with status ${response.status}.`);
      // liveChatBans has no list road and delete takes the id insert
      // returned, so the id is recorded now or unban can never lift
      // this ban. A reply without an id is surfaced plainly: the ban
      // stands, but Apollo cannot lift it.
      const ban = await response.json().catch(() => null) as { id?: unknown } | null;
      if (typeof ban?.id !== "string" || !ban.id) throw new Error("YouTube ban user succeeded but YouTube did not report a ban id, so this ban cannot be lifted from Apollo.");
      this.youtubeBans.recordBan(tenantId, userId, ban.id, new Date().toISOString());
    } : undefined;
    const youtubeUnban = options.providerGrants && options.allowProviderWrites === true ? async (tenantId: string, userId: string): Promise<void> => {
      // Same plain-failure discipline as youtubeBan: the target
      // channel id is checked before any grant is issued. Deleting
      // a ban takes the ban id insert returned (there is no list
      // road), so only bans Apollo recorded can be lifted here; a
      // user with no recorded ban fails plainly before any grant
      // instead of reporting a fake unban. Temporary bans cannot
      // be removed by this method at all.
      if (!/^UC[A-Za-z0-9_-]{22}$/.test(userId.trim())) throw new Error("YouTube userId must be a channel id.");
      const connection = (options.connections ?? []).find((candidate) => candidate.tenantId === tenantId && candidate.provider === "youtube" && candidate.desired);
      if (!connection) throw new Error("No desired YouTube connection is configured for this tenant.");
      const banId = this.youtubeBans.banIdFor(tenantId, userId);
      if (!banId) throw new Error("No Apollo-recorded YouTube ban was found for this user, so there is no ban id to lift. Bans made outside Apollo, or before ban recording, cannot be lifted here.");
      // The same provider-chat grant (youtube.force-ssl) youtubeBan
      // uses; removing a ban additionally needs that account to
      // moderate the live chat, and YouTube's refusal surfaces
      // plainly below. The recorded id is forgotten only after
      // YouTube accepts the delete, so a refusal keeps the road
      // open for a retry.
      const grant = await options.providerGrants!.issueProviderGrant(tenantId, "youtube", connection.providerAccountId ?? connection.channelId, "provider-chat", ["https://www.googleapis.com/auth/youtube.force-ssl"], 300);
      const fetchImpl = options.providerFetch ?? fetch;
      const response = await fetchImpl(`https://www.googleapis.com/youtube/v3/liveChat/bans?id=${encodeURIComponent(banId)}`, { method: "DELETE", headers: { authorization: `Bearer ${grant.credential.accessToken}`, accept: "application/json" }, signal: AbortSignal.timeout(15_000) });
      if (!response.ok) throw new Error(`YouTube unban user failed with status ${response.status}.`);
      this.youtubeBans.forgetBan(tenantId, userId);
    } : undefined;
    const youtubeMod = options.providerGrants && options.allowProviderWrites === true ? async (tenantId: string, userId: string): Promise<void> => {
      // Same plain-failure discipline as youtubeBan: the target
      // channel id is checked before any grant is issued. Adding a
      // moderator is a liveChatModerators insert; YouTube requires
      // the request be authorized by the owner of the live chat's
      // channel, so a grant for any other account gets YouTube's
      // refusal, which surfaces plainly below.
      if (!/^UC[A-Za-z0-9_-]{22}$/.test(userId.trim())) throw new Error("YouTube userId must be a channel id.");
      const connection = (options.connections ?? []).find((candidate) => candidate.tenantId === tenantId && candidate.provider === "youtube" && candidate.desired);
      if (!connection) throw new Error("No desired YouTube connection is configured for this tenant.");
      // The same provider-chat grant (youtube.force-ssl) youtubeSend
      // uses; its access token is the channel OAuth token. The live
      // chat id resolves the same way youtubeSend resolves it.
      const grant = await options.providerGrants!.issueProviderGrant(tenantId, "youtube", connection.providerAccountId ?? connection.channelId, "provider-chat", ["https://www.googleapis.com/auth/youtube.force-ssl"], 300);
      const fetchImpl = options.providerFetch ?? fetch;
      const headers = { authorization: `Bearer ${grant.credential.accessToken}`, "content-type": "application/json", accept: "application/json" };
      let liveChatId = grant.credential.metadata.liveChatId;
      if (!liveChatId) {
        const lookup = await fetchImpl("https://www.googleapis.com/youtube/v3/liveBroadcasts?part=snippet&broadcastStatus=active&broadcastType=all&maxResults=50", { headers, signal: AbortSignal.timeout(15_000) });
        if (!lookup.ok) throw new Error(`YouTube live broadcast lookup failed with status ${lookup.status}.`);
        const broadcasts = await lookup.json().catch(() => null) as { items?: Array<{ snippet?: { channelId?: unknown; liveChatId?: unknown } }> } | null;
        const broadcast = broadcasts?.items?.find((item) => !connection.channelId || item.snippet?.channelId === connection.channelId);
        liveChatId = typeof broadcast?.snippet?.liveChatId === "string" ? broadcast.snippet.liveChatId : undefined;
      }
      if (!liveChatId) throw new Error("No active YouTube live chat was found for this channel.");
      const response = await fetchImpl("https://www.googleapis.com/youtube/v3/liveChat/moderators?part=snippet", { method: "POST", headers, body: JSON.stringify({ snippet: { liveChatId, moderatorDetails: { channelId: userId.trim() } } }), signal: AbortSignal.timeout(15_000) });
      if (!response.ok) throw new Error(`YouTube mod user failed with status ${response.status}.`);
    } : undefined;
    const youtubeUnmod = options.providerGrants && options.allowProviderWrites === true ? async (tenantId: string, userId: string): Promise<void> => {
      // Same plain-failure discipline as youtubeMod: the target
      // channel id is checked before any grant is issued. Removing
      // a moderator is a liveChatModerators delete, which takes the
      // moderator resource id, not the channel id, so the live
      // chat's moderators are listed first and matched by channel
      // id. YouTube requires both calls be authorized by the owner
      // of the live chat's channel; any refusal surfaces plainly.
      // A channel that is not a standard moderator of this live
      // chat fails plainly instead of reporting a fake removal.
      if (!/^UC[A-Za-z0-9_-]{22}$/.test(userId.trim())) throw new Error("YouTube userId must be a channel id.");
      const connection = (options.connections ?? []).find((candidate) => candidate.tenantId === tenantId && candidate.provider === "youtube" && candidate.desired);
      if (!connection) throw new Error("No desired YouTube connection is configured for this tenant.");
      const grant = await options.providerGrants!.issueProviderGrant(tenantId, "youtube", connection.providerAccountId ?? connection.channelId, "provider-chat", ["https://www.googleapis.com/auth/youtube.force-ssl"], 300);
      const fetchImpl = options.providerFetch ?? fetch;
      const headers = { authorization: `Bearer ${grant.credential.accessToken}`, "content-type": "application/json", accept: "application/json" };
      let liveChatId = grant.credential.metadata.liveChatId;
      if (!liveChatId) {
        const lookup = await fetchImpl("https://www.googleapis.com/youtube/v3/liveBroadcasts?part=snippet&broadcastStatus=active&broadcastType=all&maxResults=50", { headers, signal: AbortSignal.timeout(15_000) });
        if (!lookup.ok) throw new Error(`YouTube live broadcast lookup failed with status ${lookup.status}.`);
        const broadcasts = await lookup.json().catch(() => null) as { items?: Array<{ snippet?: { channelId?: unknown; liveChatId?: unknown } }> } | null;
        const broadcast = broadcasts?.items?.find((item) => !connection.channelId || item.snippet?.channelId === connection.channelId);
        liveChatId = typeof broadcast?.snippet?.liveChatId === "string" ? broadcast.snippet.liveChatId : undefined;
      }
      if (!liveChatId) throw new Error("No active YouTube live chat was found for this channel.");
      let moderatorId: string | undefined;
      let pageToken: string | undefined;
      for (let page = 0; page < 20 && !moderatorId; page++) {
        const listUrl = `https://www.googleapis.com/youtube/v3/liveChat/moderators?part=snippet&liveChatId=${encodeURIComponent(liveChatId)}&maxResults=50${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ""}`;
        const list = await fetchImpl(listUrl, { headers, signal: AbortSignal.timeout(15_000) });
        if (!list.ok) throw new Error(`YouTube moderator list failed with status ${list.status}.`);
        const moderators = await list.json().catch(() => null) as { items?: Array<{ id?: unknown; snippet?: { moderatorDetails?: { channelId?: unknown } } }>; nextPageToken?: unknown } | null;
        const match = moderators?.items?.find((item) => item.snippet?.moderatorDetails?.channelId === userId.trim());
        moderatorId = typeof match?.id === "string" ? match.id : undefined;
        pageToken = typeof moderators?.nextPageToken === "string" ? moderators.nextPageToken : undefined;
        if (!pageToken) break;
      }
      if (!moderatorId) throw new Error("That channel is not a moderator of this YouTube live chat, so nothing was removed.");
      const response = await fetchImpl(`https://www.googleapis.com/youtube/v3/liveChat/moderators?id=${encodeURIComponent(moderatorId)}`, { method: "DELETE", headers, signal: AbortSignal.timeout(15_000) });
      if (!response.ok) throw new Error(`YouTube unmod user failed with status ${response.status}.`);
    } : undefined;
    const youtubeViewerCount = options.providerGrants && options.allowProviderWrites === true ? async (tenantId: string): Promise<number> => {
      // Same plain-failure discipline as youtubeUnmod: the tenant's
      // active broadcast is found first (liveBroadcasts list, the
      // same lookup the chat roads use, matched to the desired
      // connection's channel), then its concurrent viewer count is
      // read from videos liveStreamingDetails.concurrentViewers.
      // YouTube only reports that count while the broadcast has
      // active viewers and the owner has not hidden it, so a
      // missing count fails plainly instead of reporting a fake
      // zero. No active broadcast fails plainly too.
      const connection = (options.connections ?? []).find((candidate) => candidate.tenantId === tenantId && candidate.provider === "youtube" && candidate.desired);
      if (!connection) throw new Error("No desired YouTube connection is configured for this tenant.");
      const grant = await options.providerGrants!.issueProviderGrant(tenantId, "youtube", connection.providerAccountId ?? connection.channelId, "provider-chat", ["https://www.googleapis.com/auth/youtube.force-ssl"], 300);
      const fetchImpl = options.providerFetch ?? fetch;
      const headers = { authorization: `Bearer ${grant.credential.accessToken}`, accept: "application/json" };
      const lookup = await fetchImpl("https://www.googleapis.com/youtube/v3/liveBroadcasts?part=snippet&broadcastStatus=active&broadcastType=all&maxResults=50", { headers, signal: AbortSignal.timeout(15_000) });
      if (!lookup.ok) throw new Error(`YouTube live broadcast lookup failed with status ${lookup.status}.`);
      const broadcasts = await lookup.json().catch(() => null) as { items?: Array<{ id?: unknown; snippet?: { channelId?: unknown } }> } | null;
      const broadcast = broadcasts?.items?.find((item) => !connection.channelId || item.snippet?.channelId === connection.channelId);
      const broadcastId = typeof broadcast?.id === "string" ? broadcast.id : undefined;
      if (!broadcastId) throw new Error("No active YouTube broadcast was found for this channel.");
      const response = await fetchImpl(`https://www.googleapis.com/youtube/v3/videos?part=liveStreamingDetails&id=${encodeURIComponent(broadcastId)}`, { headers, signal: AbortSignal.timeout(15_000) });
      if (!response.ok) throw new Error(`YouTube viewer count failed with status ${response.status}.`);
      const videos = await response.json().catch(() => null) as { items?: Array<{ liveStreamingDetails?: { concurrentViewers?: unknown } }> } | null;
      const raw = videos?.items?.[0]?.liveStreamingDetails?.concurrentViewers;
      const count = typeof raw === "string" || typeof raw === "number" ? Number(raw) : NaN;
      if (!Number.isInteger(count) || count < 0) throw new Error("YouTube did not report a concurrent viewer count for this broadcast (it is only reported while the broadcast has active viewers and the owner has not hidden it).");
      return count;
    } : undefined;
    const youtubeSetBroadcastTitle = options.providerGrants && options.allowProviderWrites === true ? async (tenantId: string, title: string): Promise<void> => {
      // Same plain-failure discipline as youtubeViewerCount: the
      // tenant's active broadcast is found first (liveBroadcasts
      // list, matched to the desired connection's channel), then
      // liveBroadcasts update part=snippet sets the title.
      // Update overrides the mutable snippet fields and requires
      // snippet.scheduledStartTime, so the existing description
      // and schedule are sent back unchanged; a broadcast that
      // does not report a scheduledStartTime fails plainly
      // instead of guessing one. Title is 1-100 characters.
      const trimmed = title.trim();
      if (!trimmed || trimmed.length > 100) throw new Error("YouTube broadcast title must be between 1 and 100 characters.");
      const connection = (options.connections ?? []).find((candidate) => candidate.tenantId === tenantId && candidate.provider === "youtube" && candidate.desired);
      if (!connection) throw new Error("No desired YouTube connection is configured for this tenant.");
      const grant = await options.providerGrants!.issueProviderGrant(tenantId, "youtube", connection.providerAccountId ?? connection.channelId, "provider-chat", ["https://www.googleapis.com/auth/youtube.force-ssl"], 300);
      const fetchImpl = options.providerFetch ?? fetch;
      const headers = { authorization: `Bearer ${grant.credential.accessToken}`, "content-type": "application/json", accept: "application/json" };
      const lookup = await fetchImpl("https://www.googleapis.com/youtube/v3/liveBroadcasts?part=snippet&broadcastStatus=active&broadcastType=all&maxResults=50", { headers, signal: AbortSignal.timeout(15_000) });
      if (!lookup.ok) throw new Error(`YouTube live broadcast lookup failed with status ${lookup.status}.`);
      const broadcasts = await lookup.json().catch(() => null) as { items?: Array<{ id?: unknown; snippet?: { channelId?: unknown; description?: unknown; scheduledStartTime?: unknown; scheduledEndTime?: unknown } }> } | null;
      const broadcast = broadcasts?.items?.find((item) => !connection.channelId || item.snippet?.channelId === connection.channelId);
      const broadcastId = typeof broadcast?.id === "string" ? broadcast.id : undefined;
      if (!broadcastId) throw new Error("No active YouTube broadcast was found for this channel.");
      const scheduledStartTime = typeof broadcast?.snippet?.scheduledStartTime === "string" ? broadcast.snippet.scheduledStartTime : undefined;
      if (!scheduledStartTime) throw new Error("The active YouTube broadcast did not report the scheduledStartTime YouTube requires to update its title, so nothing was changed.");
      const snippet: Record<string, string> = { title: trimmed, scheduledStartTime };
      if (typeof broadcast?.snippet?.description === "string") snippet.description = broadcast.snippet.description;
      if (typeof broadcast?.snippet?.scheduledEndTime === "string") snippet.scheduledEndTime = broadcast.snippet.scheduledEndTime;
      const response = await fetchImpl("https://www.googleapis.com/youtube/v3/liveBroadcasts?part=snippet", { method: "PUT", headers, body: JSON.stringify({ id: broadcastId, snippet }), signal: AbortSignal.timeout(15_000) });
      if (!response.ok) throw new Error(`YouTube set broadcast title failed with status ${response.status}.`);
    } : undefined;
    const youtubeSetBroadcastDescription = options.providerGrants && options.allowProviderWrites === true ? async (tenantId: string, description: string): Promise<void> => {
      // Mirror of youtubeSetBroadcastTitle: the tenant's active
      // broadcast is found first (liveBroadcasts list, matched to
      // the desired connection's channel), then liveBroadcasts
      // update part=snippet sets the description. Update overrides
      // the mutable snippet fields and requires snippet.title and
      // snippet.scheduledStartTime, so the existing title and
      // schedule are sent back unchanged; a broadcast that does
      // not report them fails plainly instead of guessing.
      // Description may be empty (clears it), at most 5000
      // characters.
      if (description.length > 5000) throw new Error("YouTube broadcast description must be at most 5000 characters.");
      const connection = (options.connections ?? []).find((candidate) => candidate.tenantId === tenantId && candidate.provider === "youtube" && candidate.desired);
      if (!connection) throw new Error("No desired YouTube connection is configured for this tenant.");
      const grant = await options.providerGrants!.issueProviderGrant(tenantId, "youtube", connection.providerAccountId ?? connection.channelId, "provider-chat", ["https://www.googleapis.com/auth/youtube.force-ssl"], 300);
      const fetchImpl = options.providerFetch ?? fetch;
      const headers = { authorization: `Bearer ${grant.credential.accessToken}`, "content-type": "application/json", accept: "application/json" };
      const lookup = await fetchImpl("https://www.googleapis.com/youtube/v3/liveBroadcasts?part=snippet&broadcastStatus=active&broadcastType=all&maxResults=50", { headers, signal: AbortSignal.timeout(15_000) });
      if (!lookup.ok) throw new Error(`YouTube live broadcast lookup failed with status ${lookup.status}.`);
      const broadcasts = await lookup.json().catch(() => null) as { items?: Array<{ id?: unknown; snippet?: { channelId?: unknown; title?: unknown; scheduledStartTime?: unknown; scheduledEndTime?: unknown } }> } | null;
      const broadcast = broadcasts?.items?.find((item) => !connection.channelId || item.snippet?.channelId === connection.channelId);
      const broadcastId = typeof broadcast?.id === "string" ? broadcast.id : undefined;
      if (!broadcastId) throw new Error("No active YouTube broadcast was found for this channel.");
      const title = typeof broadcast?.snippet?.title === "string" ? broadcast.snippet.title : undefined;
      if (!title) throw new Error("The active YouTube broadcast did not report the title YouTube requires to update its description, so nothing was changed.");
      const scheduledStartTime = typeof broadcast?.snippet?.scheduledStartTime === "string" ? broadcast.snippet.scheduledStartTime : undefined;
      if (!scheduledStartTime) throw new Error("The active YouTube broadcast did not report the scheduledStartTime YouTube requires to update its description, so nothing was changed.");
      const snippet: Record<string, string> = { title, description, scheduledStartTime };
      if (typeof broadcast?.snippet?.scheduledEndTime === "string") snippet.scheduledEndTime = broadcast.snippet.scheduledEndTime;
      const response = await fetchImpl("https://www.googleapis.com/youtube/v3/liveBroadcasts?part=snippet", { method: "PUT", headers, body: JSON.stringify({ id: broadcastId, snippet }), signal: AbortSignal.timeout(15_000) });
      if (!response.ok) throw new Error(`YouTube set broadcast description failed with status ${response.status}.`);
    } : undefined;
    const youtubeStreamInfo = options.providerGrants && options.allowProviderWrites === true ? async (tenantId: string) => {
      // Same plain-failure discipline as youtubeViewerCount: the
      // tenant's active broadcast is found first (liveBroadcasts
      // list, matched to the desired connection's channel), and
      // its title, description, lifeCycleStatus, and concurrent
      // viewer count come from that one list response
      // (part=snippet,status,statistics). YouTube only reports
      // statistics.concurrentViewers while the broadcast has
      // active viewers and the owner has not hidden it, so an
      // unreported count is null, never a fake zero. No active
      // broadcast, or one without title/status, fails plainly.
      const connection = (options.connections ?? []).find((candidate) => candidate.tenantId === tenantId && candidate.provider === "youtube" && candidate.desired);
      if (!connection) throw new Error("No desired YouTube connection is configured for this tenant.");
      const grant = await options.providerGrants!.issueProviderGrant(tenantId, "youtube", connection.providerAccountId ?? connection.channelId, "provider-chat", ["https://www.googleapis.com/auth/youtube.force-ssl"], 300);
      const fetchImpl = options.providerFetch ?? fetch;
      const headers = { authorization: `Bearer ${grant.credential.accessToken}`, accept: "application/json" };
      const lookup = await fetchImpl("https://www.googleapis.com/youtube/v3/liveBroadcasts?part=snippet,status,statistics&broadcastStatus=active&broadcastType=all&maxResults=50", { headers, signal: AbortSignal.timeout(15_000) });
      if (!lookup.ok) throw new Error(`YouTube get stream info failed with status ${lookup.status}.`);
      const broadcasts = await lookup.json().catch(() => null) as { items?: Array<{ id?: unknown; snippet?: { channelId?: unknown; title?: unknown; description?: unknown }; status?: { lifeCycleStatus?: unknown }; statistics?: { concurrentViewers?: unknown } }> } | null;
      const broadcast = broadcasts?.items?.find((item) => !connection.channelId || item.snippet?.channelId === connection.channelId);
      const broadcastId = typeof broadcast?.id === "string" ? broadcast.id : undefined;
      if (!broadcastId) throw new Error("No active YouTube broadcast was found for this channel.");
      const title = typeof broadcast?.snippet?.title === "string" ? broadcast.snippet.title : undefined;
      const status = typeof broadcast?.status?.lifeCycleStatus === "string" ? broadcast.status.lifeCycleStatus : undefined;
      if (!title || !status) throw new Error("The active YouTube broadcast did not report its title and status, so no stream info was returned.");
      const description = typeof broadcast?.snippet?.description === "string" ? broadcast.snippet.description : "";
      const raw = broadcast?.statistics?.concurrentViewers;
      const count = typeof raw === "string" || typeof raw === "number" ? Number(raw) : NaN;
      const viewerCount = Number.isInteger(count) && count >= 0 ? count : null;
      return { id: broadcastId, title, description, status, viewerCount };
    } : undefined;
    this.automation = new StreamWeaverAutomationConsumer({
      databasePath: options.databasePath,
      economy: this.economy,
      pokemon: this.pokemon,
      egress,
      enabled: options.allowProviderWrites === true && options.simulation !== true,
      ...(twitchModeration ? { twitchModeration } : {}),
      ...(twitchChannel ? { twitchChannel } : {}),
      ...(twitchShoutout ? { twitchShoutout } : {}),
      ...(twitchReward ? { twitchReward } : {}),
      ...(twitchCommercial ? { twitchCommercial } : {}),
      ...(twitchMarker ? { twitchMarker } : {}),
      ...(twitchUserInfo ? { twitchUserInfo } : {}),
      ...(twitchChatModeration ? { twitchChatModeration } : {}),
      ...(twitchSlowMode ? { twitchSlowMode } : {}),
      ...(twitchRaid ? { twitchRaid } : {}),
      ...(twitchPoll ? { twitchPoll } : {}),
      ...(discordSend ? { discordSend } : {}),
      ...(discordSendDM ? { discordSendDM } : {}),
      ...(discordRole ? { discordRole } : {}),
      ...(discordChannel ? { discordChannel } : {}),
      ...(discordReaction ? { discordReaction } : {}),
      ...(discordPresence ? { discordPresence } : {}),
      ...(youtubeSend ? { youtubeSend } : {}),
      ...(youtubeDelete ? { youtubeDelete } : {}),
      ...(youtubeTimeout ? { youtubeTimeout } : {}),
      ...(youtubeBan ? { youtubeBan } : {}),
      ...(youtubeUnban ? { youtubeUnban } : {}),
      ...(youtubeMod ? { youtubeMod } : {}),
      ...(youtubeUnmod ? { youtubeUnmod } : {}),
      ...(youtubeViewerCount ? { youtubeViewerCount } : {}),
      ...(youtubeSetBroadcastTitle ? { youtubeSetBroadcastTitle } : {}),
      ...(youtubeSetBroadcastDescription ? { youtubeSetBroadcastDescription } : {}),
      ...(youtubeStreamInfo ? { youtubeStreamInfo } : {}),
      // Welcome wagon (registry 9002): the mode lives in the same
      // presentation settings the welcome observer reads; overlay is
      // the pre-existing default, chat sends the welcome to chat
      // instead of the overlay event.
      welcomeWagonToggle: (tenantId) => {
        const next = this.community.settings(tenantId).welcomeMode === "chat" ? "overlay" : "chat";
        this.community.saveSettings(tenantId, { welcomeMode: next });
        return next;
      },
      // Play Sound (registry id 1): queue the existing overlay media
      // playback event for the tenant; the sound-player widget plays
      // it. Queued only -- playback completion is not reported back.
      playSound: async (tenantId, request) => {
        this.community.enqueue(tenantId, `play-sound:${randomUUID()}`, "streamweaver.media.playback.v1", { kind: "sound-player", mediaUrl: request.soundUrl, volume: request.volume, text: "", durationMs: 600000 });
      },
      botName: (tenantId) => this.settings.get(tenantId)?.displayName,
      // %broadcastUser% is the tenant's own Twitch channel login (the
      // desired Twitch connection's channelId), never a hardcoded name.
      aiMemoryConversation: async (tenantId, request) => {
        if (options.simulation) throw new Error("AI memory conversation is unavailable in simulation");
        if (options.allowAssistant === false) throw new Error("External assistant execution is disabled in this environment.");
        if (!request.userId) throw new Error("AI memory conversation has no resolved chatter identity");
        const persona = this.settings.get(tenantId);
        const presentation = persona
          ? { personaId: persona.personaId, displayName: persona.displayName, instructions: request.personality || persona.instructions, memoryPolicy: "conversation" as const }
          : request.personality
            ? { personaId: "streamweaver-automation", displayName: "AI Bot", instructions: request.personality, memoryPolicy: "conversation" as const }
            : undefined;
        const invocation = await options.client.invokeCommunityAssistant(tenantId, {
          userId: request.userId,
          message: request.message,
          surface: "stream",
          conversationId: request.conversationId,
          routingPreference: "automatic",
          remember: true,
          ...(presentation ? { presentation } : {}),
        }, `streamweaver-automation-memory:${createHash("sha256").update(tenantId + ":" + request.conversationId + ":" + request.message + ":" + Date.now()).digest("hex")}`);
        if (invocation.status !== "accepted") throw new Error(invocation.reason);
        // The automation engine has no pending/resume road, so poll
        // the job to a bounded deadline and fail plainly past it;
        // the turn is still recorded server-side either way.
        const deadline = Date.now() + 90_000;
        for (;;) {
          const job = await options.client.getExecutionJob(tenantId, invocation.jobId);
          if (job.state === "succeeded") {
            const text = typeof job.result?.text === "string" ? job.result.text.trim() : "";
            if (!text) throw new Error("AI memory conversation returned no reply text");
            return { text: text.slice(0, 8_000), jobId: invocation.jobId };
          }
          if (["failed", "dead-letter", "cancelled"].includes(job.state)) {
            throw new Error(`AI memory conversation job ${job.state}`);
          }
          if (Date.now() >= deadline) throw new Error("AI memory conversation timed out waiting for the reply; the turn was still recorded");
          await new Promise((resolve) => setTimeout(resolve, 1_000));
        }
      },
      broadcastUser: (tenantId) => (options.connections ?? []).find(connection => connection.tenantId === tenantId && connection.provider === "twitch" && connection.desired)?.channelId,
    });
    this.automation.setProviderEventConnections((options.connections ?? []).filter(connection => connection.provider === "twitch" && connection.desired).map(connection => ({ tenantId: connection.tenantId, connectionId: connection.connectionId, channelId: connection.channelId })));
    this.messageObservers.push({ id: "streamweaver.automation", observe: (message) => this.automation.observe(message) });
    const automationStats = this.automation.stats();
    console.log(`[StreamWeaver] automation engine live: ${automationStats.triggerTypes} trigger types, ${automationStats.subActionTypes} sub-action types, ${automationStats.tenants} configured tenant(s), ${automationStats.actions} action(s), ${automationStats.commands} command(s), ${automationStats.triggers} trigger(s)`);
  }
  consumerIds() { return this.consumers.map((consumer) => consumer.id); }
  /** Single-owner check for overlapping chat tables (the Lounge command
   * table): StreamWeaver owns a bang trigger when the tenant installed a
   * flow command for it, or when the always-on economy consumer answers
   * it. The Lounge lane yields those triggers so one message cannot draw
   * two replies; every other Lounge command stays Lounge-owned. */
  ownsChatTrigger(tenantId: string, trigger: string) {
    const normalized = trigger.trim().toLowerCase().replace(/^!/, "");
    if (!normalized) return false;
    return (STREAMWEAVER_ECONOMY_COMMANDS as readonly string[]).includes(normalized)
      || this.flows.commandEnabled(tenantId, `!${normalized}`);
  }
  setBotShare(tenantId: string, enabled: boolean) { this.relayStore.setBotShare(tenantId, enabled); }
  /** The kill switch's one write path, fed only by its EventSub
   * listener: the trigger is the broadcaster in their own chat or a
   * user on the broadcaster's switch list — or, while the test-phase
   * flag (KILL_SWITCH_TEST_PHASE_ANY_SENDER) is on, any sender at
   * all, with the verdict naming the test phase so the trail never
   * pretends the gate let it through — the list commands are the
   * broadcaster's alone, and the cover lands in the same store the
   * switch's page polls. EVERYTHING heard lands in the trail first —
   * what was said, who said it, in which channel, and the verdict
   * reached (MT, main chat 2026-12-29 05:27 CST: "there should be
   * clear logs"). Console lines stay for command-shaped traffic so
   * the node's log keeps the shape the crew already reads; the trail
   * table is the complete record. Degrade-don't-die: a store failure
   * is logged, never thrown into the feed. */
  private async applyKillSwitchMessage(message: NormalizedChatMessageV1): Promise<void> {
    try {
      await this.killSwitchSwitchListReady;
      await this.killSwitchCoverReady;
      this.runtimeSettings.ensureTwitchSelectionRestore(message.tenantId);
      const channel = message.channelId.trim().toLowerCase();
      const actor = message.actor.username.trim().toLowerCase();
      const text = message.text.trim().toLowerCase();
      const listKey = `${message.tenantId}:${channel}`;
      const listCommand = evaluateKillSwitchListCommand(message);
      let verdict: string;
      let consoleLine: string | undefined;
      if (listCommand) {
        const changed = listCommand.action === "add"
          ? await this.killSwitchSwitchList.add(message.tenantId, channel, listCommand.username)
          : await this.killSwitchSwitchList.remove(message.tenantId, channel, listCommand.username);
        const cached = this.killSwitchSwitchLists.get(listKey) ?? new Set<string>();
        if (listCommand.action === "add") cached.add(listCommand.username); else cached.delete(listCommand.username);
        this.killSwitchSwitchLists.set(listKey, cached);
        verdict = changed
          ? listCommand.action === "add" ? `switch list: @${listCommand.username} added by the broadcaster` : `switch list: @${listCommand.username} removed by the broadcaster`
          : listCommand.action === "add" ? `switch list: @${listCommand.username} was already on the list` : `switch list: @${listCommand.username} was not on the list`;
        consoleLine = `[streamweaver] kill-switch: !switch${listCommand.action} @${listCommand.username} heard from ${message.actor.username} in #${channel} — ${verdict}`;
      } else {
        const trigger = evaluateKillSwitchTrigger(message, this.killSwitchSwitchLists.get(listKey), { anySender: this.killSwitchAnySender });
        if (trigger === "cover") {
          const now = new Date();
          const coveredUntil = new Date(now.getTime() + KILL_SWITCH_COVER_MS).toISOString();
          this.killSwitch.setCover(message.tenantId, message.channelId, coveredUntil, now.toISOString());
          verdict = actor === channel ? "cover written (broadcaster)"
            : (this.killSwitchSwitchLists.get(listKey)?.has(actor) ?? false) ? "cover written (switch list)"
            : "cover written (test phase: sender gate off — accepted from any sender)";
          consoleLine = `[streamweaver] kill-switch: !cover heard from ${message.actor.username} in #${channel} — cover written until ${coveredUntil}`;
        } else if (trigger === "uncover") {
          this.killSwitch.clearCover(message.tenantId, message.channelId);
          verdict = actor === channel ? "cover cleared (broadcaster)"
            : (this.killSwitchSwitchLists.get(listKey)?.has(actor) ?? false) ? "cover cleared (switch list)"
            : "cover cleared (test phase: sender gate off — accepted from any sender)";
          consoleLine = `[streamweaver] kill-switch: !uncover heard from ${message.actor.username} in #${channel} — cover cleared`;
        } else if (text === "!cover" || text === "!uncover" || text.startsWith("!switchadd") || text.startsWith("!switchremove")) {
          const reason = message.provider !== "twitch" ? "not a Twitch message"
            : message.actor.isBot ? `sender ${actor} is flagged as a bot`
            : text.startsWith("!switch") ? `sender ${actor} is not the broadcaster of #${channel}, and only the broadcaster changes the switch list`
            : actor !== channel && !this.killSwitchAnySender ? `sender ${actor} is neither the broadcaster of #${channel} nor on its switch list`
            : "the trigger conditions were not met";
          verdict = `rejected: ${reason}`;
          consoleLine = `[streamweaver] kill-switch: ${text.split(/\s+/)[0]} heard from ${message.actor.username} in #${channel} — rejected: ${reason}`;
        } else {
          verdict = "heard";
        }
      }
      try { this.killSwitch.appendTrail({ tenantId: message.tenantId, channelId: channel, username: actor, text: message.text, verdict, heardAt: message.occurredAt }); }
      catch (error) { console.warn("[streamweaver] kill-switch trail write failed; continuing:", error instanceof Error ? error.message : "unknown error"); }
      if (consoleLine) console.info(consoleLine);
    } catch (error) { console.warn("[streamweaver] kill-switch listener failed; continuing:", error instanceof Error ? error.message : "unknown error"); }
  }
  async reconcile(limit = 100) {
    // Batch reconciliation: every lane runs even when an earlier lane fails,
    // and all errors return together for one batch fix instead of stopping
    // at the first failure and hiding the rest.
    const errors: Array<{ lane: string; error: string }> = [];
    const lane = async <T>(name: string, run: () => Promise<T>, fallback: T): Promise<T> => {
      try { return await run(); } catch (error) { errors.push({ lane: name, error: error instanceof Error ? error.message : String(error) }); return fallback; }
    };
    await lane("bot-action-replies-ready", async () => { await this.botActionRepliesReady; }, undefined);
    await lane("kill-switch-cover-restore", async () => { await this.killSwitchCoverReady; }, undefined);
    await lane("kill-switch-listener", async () => { this.killSwitchListener?.start(); }, undefined);
    if (this.options.allowProviderWrites === true && !this.options.simulation)
      await lane("bot-action-replies", () => this.botActionReplies.flush(this.options.client, message => this.options.egress.send(message), message => Boolean(this.options.connections?.some(connection => connection.desired && connection.tenantId === message.tenantId && connection.provider === message.provider && connection.channelId === message.channelId && connection.connectionId === message.connectionId)), limit, (...args) => this.options.client.publishEvent(...args)), undefined);
    await lane("provider-events", () => this.reconcileProviderEvents(), undefined);
    await lane("presentation", async () => { await this.presentation?.runOnce(); }, undefined);
    await lane("stella-lounge", async () => { await this.stellaLoungeHost?.runOnce(); }, undefined);
    await lane("community", () => this.community.flush((tenant,type,payload,key) => this.options.client.publishEvent(tenant,type,payload,key)), undefined);
    await lane("pokemon", () => this.pokemon.flush((tenant,type,payload,key) => this.options.client.publishEvent(tenant,type,payload,key)), undefined);
    await lane("social-ready", async () => { await this.socialReactionReady; }, undefined);
    const social = await lane("social", () => this.socialReactionReconciler.runOnce(Math.min(limit,50)), { observed:0, waiting:0, published:0, failed:0 });
    const translations = await lane("translations", () => this.translationRuntime.reconcile(Math.min(limit,50)), { observed:0, waiting:0, published:0, skipped:0, failed:0 });
    const replies = await lane("replies", () => this.replies.runOnce(undefined, limit), { observed:0, waiting:0, sent:0, deferred:0, rejected:0 });
    const flows = await lane("flows", () => this.installedFlows.reconcile(limit), { resumed:0 });
    const secureChoices = await lane("secure-choices", () => this.secureChoices.flushOutbox(message => this.options.egress.send(message), limit), { sent:0, pending:0 });
    const rewards = await lane("rewards", () => this.reconcilePendingRewards(limit), { attempted:0, completed:0, rejected:0, stillPending:0, skippedRecent:0 });
    return { ...replies, flows, secureChoices, social, translations, rewards, errors };
  }
  // Pending SPMT rewards settle after a restart without waiting for the
  // viewer to retry the same request. Spending XP is a provider write, so
  // this follows the same gate as other provider writes and never runs in
  // simulation.
  private async reconcilePendingRewards(limit:number){
    const totals={attempted:0,completed:0,rejected:0,stillPending:0,skippedRecent:0};
    if(this.options.allowProviderWrites!==true||this.options.simulation)return totals;
    const runtime=new StreamWeaverRewardRuntime(this.economy,this.options.client);
    for(const tenantId of this.community.configuredTenants()){
      if(totals.attempted>=limit)break;
      const result=await runtime.reconcilePending(tenantId,{limit:Math.min(25,limit-totals.attempted)}).catch(()=>undefined);
      if(!result)continue;
      totals.attempted+=result.attempted;totals.completed+=result.completed;totals.rejected+=result.rejected;totals.stillPending+=result.stillPending;totals.skippedRecent+=result.skippedRecent;
    }
    return totals;
  }
  private async reconcileProviderEvents(){
    if(this.options.allowProviderWrites!==true)return;
    const tenants=this.community.configuredTenants();
    if(this.twitch&&Date.now()-this.lastWatchPoll>=60000){this.lastWatchPoll=Date.now();for(const tenant of tenants)try{const stream=await this.twitch.uptime(tenant);if(stream){this.community.saveSettings(tenant,{welcomeSession:`twitch:${stream.id}`});this.community.recordWatchtime(tenant,"twitch",await this.twitch.chatters(tenant));}}catch{/* Missing grants do not fabricate watchtime. */}}
    await this.eventsub?.reconcile(tenants.map(tenantId=>({tenantId,types:[...(tenantId==="spacemountainlive"?["raid","follow","subscribe","resubscribe","gift-bomb","cheer"]:[]),...this.community.awards(tenantId).filter(a=>a.enabled&&a.event.startsWith("twitch:")).map(a=>a.event.slice(7)),...this.community.bindings(tenantId).filter(b=>b.enabled).map(b=>b.event),...this.community.redeems(tenantId).filter(r=>r.enabled&&r.rewardId).map(r=>`reward:${r.rewardId}`)]})).filter(t=>t.types.length),event=>this.deliverProviderEvent(event));
  }
  private async deliverProviderEvent(event:StreamWeaverTwitchEvent){
    const connection=this.options.connections?.find(c=>c.tenantId===event.tenantId&&c.provider==="twitch"&&c.desired);
    if(!connection)throw new Error("Configure a Twitch chat destination for provider events");
    if(event.tenantId==="spacemountainlive"&&this.stellaLoungeHost){
      const kind=event.type==="raid"?"raid":event.type==="follow"?"follow":event.type==="subscribe"||event.type==="resubscribe"?"subscribe":event.type==="gift-bomb"?"gift-bomb":event.type==="cheer"?"cheer":undefined;
      if(kind)await this.stellaLoungeHost.reactToEvent({tenantId:event.tenantId,eventId:event.id,kind,actor:event.displayName||event.username,...(kind==="raid"?{viewers:event.units}:{}),...(kind==="cheer"||kind==="gift-bomb"?{amount:event.units}:{})}).catch(()=>undefined);
    }
    await this.automation.handleProviderEvent(event).catch(()=>undefined);
    const canonicalUserId=event.userId?await new StreamWeaverSpmtIdentityResolver(this.options.client).resolve({tenantId:event.tenantId,provider:"twitch",providerUserId:event.userId,username:event.username,displayName:event.displayName}):undefined;
    const source=event.redemptionId?`twitch-reward:${event.redemptionId}`:`eventsub:${event.id}`,eventName=event.rewardId?`reward:${event.rewardId}`:event.type;
    if(event.type!=="reward")awardStreamWeaverProviderEvent(this.community,this.economy,{tenantId:event.tenantId,event:`twitch:${event.type}`,sourceId:source,userId:canonicalUserId??"",units:event.units??1});
    const redeem=event.rewardId?this.community.redeems(event.tenantId).find(r=>r.rewardId===event.rewardId):undefined;
    let outcome=this.community.eventOutcome(event.tenantId,source);
    if(redeem&&!outcome){
      if(!canonicalUserId)outcome={accepted:false,text:"Reward declined: link your Twitch account to SPMT before redeeming."};
      else if(!redeem.enabled)outcome={accepted:false,text:"Reward declined: this reward is paused."};
      else {
        const runtime=new StreamWeaverCommunityRuntime(this.community,this.economy,this.options.client,this.options.allowAssistant!==false,this.options.simulation!==true&&this.options.allowProviderWrites===true,this.twitch?activeRideLookup(this.community,this.twitch,this.options.client):undefined,this.options.awardNebulaCheckinBonus);
        const args=event.input.trim().split(/\s+/),currency=args[0]?.toLowerCase()==="spmt"?"spmt":"streamer";
        if(redeem.acceptance==="spmt"&&currency!=="spmt")outcome={accepted:false,text:"Reward declined: this reward requires an explicit SPMT payment. Use the reward desk to confirm the XP price."};
        else if(redeem.acceptance==="streamer"&&currency==="spmt")outcome={accepted:false,text:"Reward declined: the streamer accepts only their own points for this reward."};
        else {
          try {
          const result=await runtime.redeemReward({tenantId:event.tenantId,requestId:source,rewardId:redeem.id,userId:canonicalUserId,displayName:event.displayName,currency,...(args[1]?{maxSpmtCost:Number(args[1])}:{})});
          outcome={accepted:result.state==="complete",text:result.state==="complete"?result.text:`Reward declined: ${result.message}`};
          }catch(error){if(error instanceof StreamRewardRequestError)outcome={accepted:false,text:`Reward declined: ${error.message}`};else throw error;}
        }
      }
      if(outcome)this.community.saveEventOutcome(event.tenantId,source,outcome);
    }
    if(outcome&&!outcome.accepted){
      await this.options.egress.send({schemaVersion:1,tenantId:event.tenantId,provider:"twitch",connectionId:connection.connectionId,channelId:connection.channelId,text:outcome.text,idempotencyKey:`reward-result:${source}`});
      if(event.rewardId&&event.redemptionId)await this.twitch?.redemptionStatus(event.tenantId,event.rewardId,event.redemptionId,"CANCELED");
      return;
    }
    // Twitch emits one aggregate subscription-gift notification. Retained gift-sub
    // bindings are a fallback alias, so enabling both cannot run a flow twice.
    const bindings=this.community.bindings(event.tenantId).filter(b=>b.enabled);
    const binding=bindings.find(b=>b.event===eventName)??(eventName==="gift-bomb"?bindings.find(b=>b.event==="gift-sub"):undefined);
    const text=binding?.command.replaceAll("{user}",event.username).replaceAll("{input}",event.input).replaceAll("{count}",String(event.units??1));
    if(text){const message:NormalizedChatMessageV1={schemaVersion:1,tenantId:event.tenantId,provider:"twitch",connectionId:connection.connectionId,channelId:connection.channelId,messageId:source,text,occurredAt:event.occurredAt,actor:{providerUserId:event.userId||"anonymous",username:event.username||"anonymous",displayName:event.displayName,roles:["member"],isBot:false,...(canonicalUserId?{canonicalUserId}:{})},mentions:[]};await this.installedFlows.deliver({schemaVersion:1,deliveryId:source,consumerId:"streamweaver.installed-flows",attempts:1,message});}
    if(outcome){
      await this.options.egress.send({schemaVersion:1,tenantId:event.tenantId,provider:"twitch",connectionId:connection.connectionId,channelId:connection.channelId,text:outcome.text,idempotencyKey:`reward-result:${source}`});
      if(event.rewardId&&event.redemptionId)await this.twitch?.redemptionStatus(event.tenantId,event.rewardId,event.redemptionId,"FULFILLED");
    }
  }
  settleFlows() { return this.installedFlows.settle(); }
  close():Promise<void> {
    if(this.closePromise)return this.closePromise;
    this.closePromise=(async()=>{
      this.killSwitchListener?.stop();
      this.stellaLoungeHost?.close();
      await this.botActionReplies.close();
      this.shoutoutStore.close();this.killSwitch.close();this.youtubeBans.close();this.eventsub?.close();await this.community.close();this.pokemon.close();
      this.secureChoices.close();this.research.close();this.translations.close();this.runtimeSettings.close();
      this.automation.close();
      this.flows.close();this.relayStore.close();this.economy.close();this.commandState.close();this.summons.close();this.settings.close();
      await Promise.all([
        this.bicReady.catch(()=>undefined).then(()=>this.bic.close()),
        this.socialReactionReady.catch(()=>undefined).then(()=>this.socialReactions.close()),
        this.killSwitchSwitchListReady.catch(()=>undefined).then(()=>this.killSwitchSwitchList.close()),
        this.killSwitchCoverReady.catch(()=>undefined).then(()=>this.killSwitchDurable.close()),
      ]);
    })();
    return this.closePromise;
  }
}
