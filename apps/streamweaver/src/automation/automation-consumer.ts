import type { NormalizedChatMessageV1 } from "@spmt/contracts";
import type { StreamWeaverChatEgressV1 } from "../chat-gateway-consumer.js";
import type { StreamWeaverEconomyStoreV1 } from "../economy.js";
import type { StreamWeaverPokemonStore } from "../pokemon-store.js";
import type { StreamWeaverTwitchEvent } from "../twitch-eventsub.js";
import { AutomationEngine } from "./AutomationEngine.js";
import { StreamWeaverAutomationStore } from "./automation-store.js";
import {
  bindAutomationHostServices,
  runWithAutomationContext,
  type AutomationTwitchChannelRequest,
  type AutomationTwitchChatModerationRequest,
  type AutomationTwitchCommercialRequest,
  type AutomationTwitchMarkerRequest,
  type AutomationTwitchModerationRequest,
  type AutomationTwitchPollRequest,
  type AutomationTwitchRaidRequest,
  type AutomationTwitchRewardRequest,
  type AutomationTwitchShoutoutRequest,
  type AutomationTwitchSlowModeRequest,
  type AutomationTwitchUserInfo,
  type AutomationTwitchUserInfoRequest,
  type AutomationAiMemoryRequest,
  type AutomationAiMemoryResult,
  type AutomationDiscordEmbed,
  type AutomationPlaySoundRequest,
  type AutomationYouTubeStreamInfo,
} from "./automation-host.js";
import { bindAutomationVariablesStore } from "./automation-variables-store.js";
import { SubActionType, TriggerType } from "./types.js";

/**
 * Wires the restored donor automation engine into the StreamWeaver provider
 * runtime. The engine is registered as a message observer — not a consumer —
 * so it evaluates every normalized chat message alongside the existing
 * command consumers, exactly as the donor evaluated every chat event through
 * its automation pipeline. Execution is gated on live provider writes, the
 * same gate the presentation and lounge-host runtimes use: in capture or
 * simulation modes the engine observes nothing and changes nothing.
 */
export interface StreamWeaverAutomationConsumerOptions {
  databasePath: string;
  economy: StreamWeaverEconomyStoreV1;
  pokemon: StreamWeaverPokemonStore;
  egress: StreamWeaverChatEgressV1;
  /** True only in live provider mode; automation never fires otherwise. */
  enabled: boolean;
  twitchModeration?: (
    request: AutomationTwitchModerationRequest,
  ) => Promise<boolean>;
  twitchChannel?: (
    request: AutomationTwitchChannelRequest,
  ) => Promise<boolean>;
  twitchShoutout?: (
    request: AutomationTwitchShoutoutRequest,
  ) => Promise<boolean>;
  twitchReward?: (
    request: AutomationTwitchRewardRequest,
  ) => Promise<boolean>;
  twitchCommercial?: (
    request: AutomationTwitchCommercialRequest,
  ) => Promise<boolean>;
  twitchMarker?: (
    request: AutomationTwitchMarkerRequest,
  ) => Promise<boolean>;
  twitchUserInfo?: (
    request: AutomationTwitchUserInfoRequest,
  ) => Promise<AutomationTwitchUserInfo | undefined>;
  twitchChatModeration?: (
    request: AutomationTwitchChatModerationRequest,
  ) => Promise<boolean>;
  twitchSlowMode?: (
    request: AutomationTwitchSlowModeRequest,
  ) => Promise<boolean>;
  twitchRaid?: (
    request: AutomationTwitchRaidRequest,
  ) => Promise<boolean>;
  twitchPoll?: (
    request: AutomationTwitchPollRequest,
  ) => Promise<boolean>;
  discordSend?: (tenantId: string, channelId: string, message: string, embed?: AutomationDiscordEmbed) => Promise<void>;
  discordSendDM?: (tenantId: string, userId: string, message: string) => Promise<void>;
  discordRole?: (tenantId: string, operation: "add" | "remove", guildId: string, userId: string, roleId: string) => Promise<void>;
  discordChannel?: (tenantId: string, operation: "create" | "delete", guildId: string, channelName: string, channelType: string, channelId: string) => Promise<void>;
  discordReaction?: (tenantId: string, channelId: string, messageId: string, emoji: string) => Promise<void>;
  discordPresence?: (tenantId: string, status: string, activity: string, activityType: string) => Promise<void>;
  aiMemoryConversation?: (
    tenantId: string,
    request: AutomationAiMemoryRequest,
  ) => Promise<AutomationAiMemoryResult>;
  youtubeSend?: (tenantId: string, message: string) => Promise<void>;
  youtubeDelete?: (tenantId: string, messageId: string) => Promise<void>;
  youtubeTimeout?: (tenantId: string, userId: string, durationSeconds: number) => Promise<void>;
  youtubeBan?: (tenantId: string, userId: string) => Promise<void>;
  youtubeUnban?: (tenantId: string, userId: string) => Promise<void>;
  youtubeMod?: (tenantId: string, userId: string) => Promise<void>;
  youtubeUnmod?: (tenantId: string, userId: string) => Promise<void>;
  youtubeViewerCount?: (tenantId: string) => Promise<number>;
  youtubeSetBroadcastTitle?: (tenantId: string, title: string) => Promise<void>;
  youtubeSetBroadcastDescription?: (tenantId: string, description: string) => Promise<void>;
  youtubeStreamInfo?: (tenantId: string) => Promise<AutomationYouTubeStreamInfo>;
  welcomeWagonToggle?: (tenantId: string) => "chat" | "overlay";
  playSound?: (tenantId: string, request: AutomationPlaySoundRequest) => Promise<void>;
  botName?: (tenantId: string) => string | undefined;
  broadcastUser?: (tenantId: string) => string | undefined;
  log?: (message: string) => void;
}

function countAutomationTriggers(engine: AutomationEngine): number {
  return engine
    .getActionManager()
    .getAllActions()
    .reduce((total, action) => total + action.triggers.length, 0);
}

export class StreamWeaverAutomationConsumer {
  readonly id = "streamweaver.automation";
  private readonly store: StreamWeaverAutomationStore;
  private readonly engines = new Map<string, AutomationEngine>();
  private readonly log: (message: string) => void;
  private replyCounter = 0;

  constructor(private readonly options: StreamWeaverAutomationConsumerOptions) {
    this.store = new StreamWeaverAutomationStore(options.databasePath);
    this.log =
      options.log ?? ((message: string) => console.log(`[Automation] ${message}`));
    bindAutomationVariablesStore(this.store);
    bindAutomationHostServices({
      economy: options.economy,
      pokemon: options.pokemon,
      actionById: (tenantId, actionId) =>
        this.engineFor(tenantId).getActionManager().getAction(actionId) ??
        undefined,
      setActionState: (tenantId, actionId, state) => {
        const manager = this.engineFor(tenantId).getActionManager();
        const action = manager.getAction(actionId);
        if (!action) return false;
        const enabled =
          state === "enable" ? true : state === "disable" ? false : !action.enabled;
        if (!manager.updateAction(actionId, { enabled })) return false;
        this.saveConfiguration(tenantId);
        return true;
      },
      commandsList: (tenantId) =>
        this.engineFor(tenantId)
          .getCommandManager()
          .getAllCommands()
          .map((command) => ({
            id: command.id,
            command: command.command,
            enabled: command.enabled,
          })),
      executeCommand: (tenantId, request) =>
        this.engineFor(tenantId).executeCommandById(request.commandId, {
          type: "command",
          platform: request.platform ?? "voice",
          ...(request.user !== undefined ? { user: request.user } : {}),
          message: request.message,
          tenantId,
          ...(request.actionStack !== undefined
            ? { actionStack: request.actionStack }
            : {}),
        }),
      ...(options.twitchModeration
        ? { twitchModeration: options.twitchModeration }
        : {}),
      ...(options.twitchChannel
        ? { twitchChannel: options.twitchChannel }
        : {}),
      ...(options.twitchShoutout
        ? { twitchShoutout: options.twitchShoutout }
        : {}),
      ...(options.twitchReward
        ? { twitchReward: options.twitchReward }
        : {}),
      ...(options.twitchCommercial
        ? { twitchCommercial: options.twitchCommercial }
        : {}),
      ...(options.twitchMarker
        ? { twitchMarker: options.twitchMarker }
        : {}),
      ...(options.twitchUserInfo
        ? { twitchUserInfo: options.twitchUserInfo }
        : {}),
      ...(options.twitchChatModeration
        ? { twitchChatModeration: options.twitchChatModeration }
        : {}),
      ...(options.twitchSlowMode
        ? { twitchSlowMode: options.twitchSlowMode }
        : {}),
      ...(options.twitchRaid
        ? { twitchRaid: options.twitchRaid }
        : {}),
      ...(options.twitchPoll
        ? { twitchPoll: options.twitchPoll }
        : {}),
      ...(options.discordSend ? { discordSend: options.discordSend } : {}),
      ...(options.discordSendDM ? { discordSendDM: options.discordSendDM } : {}),
      ...(options.discordRole ? { discordRole: options.discordRole } : {}),
      ...(options.discordChannel ? { discordChannel: options.discordChannel } : {}),
      ...(options.discordReaction ? { discordReaction: options.discordReaction } : {}),
      ...(options.discordPresence ? { discordPresence: options.discordPresence } : {}),
      ...(options.youtubeSend ? { youtubeSend: options.youtubeSend } : {}),
      ...(options.youtubeDelete ? { youtubeDelete: options.youtubeDelete } : {}),
      ...(options.youtubeTimeout ? { youtubeTimeout: options.youtubeTimeout } : {}),
      ...(options.youtubeBan ? { youtubeBan: options.youtubeBan } : {}),
      ...(options.youtubeUnban ? { youtubeUnban: options.youtubeUnban } : {}),
      ...(options.youtubeMod ? { youtubeMod: options.youtubeMod } : {}),
      ...(options.youtubeUnmod ? { youtubeUnmod: options.youtubeUnmod } : {}),
      ...(options.youtubeViewerCount ? { youtubeViewerCount: options.youtubeViewerCount } : {}),
      ...(options.youtubeSetBroadcastTitle ? { youtubeSetBroadcastTitle: options.youtubeSetBroadcastTitle } : {}),
      ...(options.youtubeSetBroadcastDescription ? { youtubeSetBroadcastDescription: options.youtubeSetBroadcastDescription } : {}),
      ...(options.youtubeStreamInfo ? { youtubeStreamInfo: options.youtubeStreamInfo } : {}),
      ...(options.welcomeWagonToggle ? { welcomeWagonToggle: options.welcomeWagonToggle } : {}),
      ...(options.playSound ? { playSound: options.playSound } : {}),
      ...(options.botName ? { botName: options.botName } : {}),
      ...(options.broadcastUser
        ? { broadcastUser: options.broadcastUser }
        : {}),
      ...(options.aiMemoryConversation
        ? { aiMemoryConversation: options.aiMemoryConversation }
        : {}),
    });
  }

  /** Loads (once) the tenant's engine from its saved configuration. A tenant
   * with no saved configuration gets an empty engine — no actions run. */
  engineFor(tenantId: string): AutomationEngine {
    const existing = this.engines.get(tenantId);
    if (existing) return existing;
    const engine = new AutomationEngine();
    const saved = this.store.getConfiguration(tenantId);
    if (saved) {
      const loaded = engine.importConfiguration(saved);
      if (!loaded) {
        this.log(
          `saved automation configuration for tenant ${tenantId} could not be imported; starting with an empty engine`,
        );
      }
    }
    this.engines.set(tenantId, engine);
    return engine;
  }

  /** Persists the tenant's current engine configuration (donor export shape). */
  saveConfiguration(tenantId: string): void {
    const engine = this.engines.get(tenantId);
    if (!engine) return;
    this.store.setConfiguration(tenantId, engine.exportConfiguration());
  }

  stats(): {
    tenants: number;
    actions: number;
    commands: number;
    triggers: number;
    triggerTypes: number;
    subActionTypes: number;
  } {
    let actions = 0;
    let commands = 0;
    let triggers = 0;
    for (const tenantId of this.store.listConfiguredTenants()) {
      const engine = this.engineFor(tenantId);
      actions += engine.getActionManager().getAllActions().length;
      commands += engine.getCommandManager().getAllCommands().length;
      triggers += countAutomationTriggers(engine);
    }
    return {
      tenants: this.store.listConfiguredTenants().length,
      actions,
      commands,
      triggers,
      triggerTypes: Object.values(TriggerType).filter((value) => typeof value === "number").length,
      subActionTypes: Object.values(SubActionType).filter((value) => typeof value === "number").length,
    };
  }

  /** Message-observer entry point: synchronous signature, async work is
   * fire-and-forget with errors logged, never thrown into the gateway. */
  observe(message: NormalizedChatMessageV1): void {
    if (!this.options.enabled) return;
    if (message.actor.isBot) return;
    void this.handleMessage(message).catch((error) => {
      console.error("[Automation] message handling failed:", error);
    });
  }

  async handleMessage(message: NormalizedChatMessageV1): Promise<void> {
    if (!this.options.enabled) return;
    const engine = this.engineFor(message.tenantId);
    const hasCommands = engine.getCommandManager().getAllCommands().length > 0;
    const hasTriggers = countAutomationTriggers(engine) > 0;
    if (!hasCommands && !hasTriggers) return;

    const userId =
      message.actor.canonicalUserId ??
      `provider:${message.provider}:${message.actor.providerUserId}`;
    let replyIndex = 0;
    const sendChat = async (text: string): Promise<boolean> => {
      await this.options.egress.send({
        schemaVersion: 1,
        tenantId: message.tenantId,
        provider: message.provider,
        connectionId: message.connectionId,
        channelId: message.channelId,
        text,
        idempotencyKey: `automation:${message.messageId}:${++replyIndex}`,
      });
      return true;
    };

    await runWithAutomationContext(
      {
        tenantId: message.tenantId,
        platform: message.provider,
        username: message.actor.username,
        userId,
        sendChat,
      },
      async () => {
        const base = {
          platform: message.provider,
          user: message.actor.username,
          message: message.text,
          tenantId: message.tenantId,
          data: {
            messageId: message.messageId,
            channelId: message.channelId,
            connectionId: message.connectionId,
            displayName:
              message.actor.displayName ?? message.actor.username,
            userId,
            roles: message.actor.roles,
          },
        } as const;
        // The donor evaluated command triggers and stream-event triggers for
        // every chat message; both passes run here in the same order.
        await engine.processEvent({ ...base, type: "command" });
        await engine.processEvent({ ...base, type: "chat" });
      },
    );
  }

  /** Forwards a Twitch provider event (follow, cheer, subscribe, raid,
   * channel-point reward) into the tenant's engine. */
  async handleProviderEvent(event: StreamWeaverTwitchEvent): Promise<void> {
    if (!this.options.enabled) return;
    const type =
      event.type === "follow"
        ? "follow"
        : event.type === "cheer"
          ? "cheer"
          : event.type === "subscribe" ||
              event.type === "resubscribe" ||
              event.type === "gift-bomb"
            ? "subscribe"
            : event.type === "raid"
              ? "raid"
              : event.type === "reward"
                ? "channelPointReward"
                : undefined;
    if (!type) return;
    const engine = this.engineFor(event.tenantId);
    if (countAutomationTriggers(engine) === 0) return;
    let replyIndex = 0;
    const sendChat = async (text: string): Promise<boolean> => {
      const connection = this.providerEventConnection(event.tenantId);
      if (!connection) return false;
      await this.options.egress.send({
        schemaVersion: 1,
        tenantId: event.tenantId,
        provider: "twitch",
        connectionId: connection.connectionId,
        channelId: connection.channelId,
        text,
        idempotencyKey: `automation:event:${event.id}:${++replyIndex}`,
      });
      return true;
    };
    await runWithAutomationContext(
      {
        tenantId: event.tenantId,
        platform: "twitch",
        username: event.username,
        ...(event.userId
          ? { userId: `provider:twitch:${event.userId}` }
          : {}),
        sendChat,
      },
      async () => {
        await engine.processEvent({
          type,
          platform: "twitch",
          user: event.username,
          message: event.input,
          tenantId: event.tenantId,
          data: {
            amount: event.units ?? 1,
            units: event.units ?? 1,
            rewardId: event.rewardId,
            input: event.input,
            displayName: event.displayName,
          },
        });
      },
    );
  }

  private providerEventConnection(
    tenantId: string,
  ): { connectionId: string; channelId: string } | undefined {
    return this.eventConnections?.find(
      (connection) => connection.tenantId === tenantId,
    );
  }

  private eventConnections?: Array<{
    tenantId: string;
    connectionId: string;
    channelId: string;
  }>;

  setProviderEventConnections(
    connections: Array<{
      tenantId: string;
      connectionId: string;
      channelId: string;
    }>,
  ): void {
    this.eventConnections = connections;
  }

  close(): void {
    this.store.close();
  }
}
