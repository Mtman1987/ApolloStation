import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import {
  formatCompactPointAmount,
  type StreamWeaverEconomyStoreV1,
} from "../economy.js";
import { synthesizeDmVoice } from "../dm-voice.js";
import type { StreamWeaverPokemonStore } from "../pokemon-store.js";
import type { Action, SubAction } from "./types.js";

export { formatCompactPointAmount };

/**
 * Apollo host bindings for the restored donor automation engine.
 *
 * The donor engine's services reached into the donor Next.js app (its points
 * service, its Twitch service, its internal HTTP API). Apollo has the same
 * capabilities in different clothes — the StreamWeaver economy store, the
 * StreamWeaver Pokémon store, SPMT-granted Twitch moderation, and the chat
 * gateway egress — so this module keeps the donor's exact function surface
 * and implements it on Apollo's services. The per-message execution context
 * (tenant, platform, chatter identity, and the egress-bound chat sender)
 * travels in AsyncLocalStorage, the same way the donor's request scope did.
 */

export interface AutomationExecutionContextV1 {
  tenantId: string;
  platform?: string;
  /** Display/username of the chatter who triggered the automation. */
  username?: string;
  /** Resolved economy identity for that chatter, when known. */
  userId?: string;
  /** Sends a chat message back through the triggering connection's egress. */
  sendChat?: (text: string) => Promise<boolean>;
}

const executionContext = new AsyncLocalStorage<AutomationExecutionContextV1>();

export function runWithAutomationContext<T>(
  context: AutomationExecutionContextV1,
  run: () => Promise<T>,
): Promise<T> {
  return executionContext.run(context, run);
}

export function currentAutomationContext():
  | AutomationExecutionContextV1
  | undefined {
  return executionContext.getStore();
}

/** Discord embed carried by Send Discord Message (registry id 5001)
 * when its Send as Embed flag is set: the message as the embed
 * description and the embed color, donor shape. */
export interface AutomationDiscordEmbed {
  description: string;
  color: number;
}

export interface AutomationTwitchModerationRequest {
  operation: "ban" | "timeout" | "unban";
  userName: string;
  durationSeconds?: number;
  reason?: string;
  tenantId: string;
}

export interface AutomationTwitchShoutoutRequest {
  /** The Twitch login to shout out (a leading @ is stripped by the host). */
  userName: string;
  tenantId: string;
}

export interface AutomationTwitchRewardRequest {
  /** The channel-point custom reward id to update. */
  rewardId: string;
  /** Helix custom-reward fields to change (allowlisted by the host). */
  updates: Record<string, unknown>;
  tenantId: string;
}

export interface AutomationTwitchCommercialRequest {
  /** Commercial length in seconds (Helix allows 30/60/90/120/150/180). */
  durationSeconds: number;
  tenantId: string;
}

export interface AutomationTwitchMarkerRequest {
  /** Optional marker description (Helix caps it at 140 characters). */
  description: string;
  tenantId: string;
}

export interface AutomationTwitchChatModerationRequest {
  /** The Twitch message id to delete. Absent only for clear chat: Helix
   * DELETE /moderation/chat without message_id deletes every message, so
   * a delete with no id must fail before it ever reaches this road. */
  messageId?: string;
  tenantId: string;
}

export interface AutomationTwitchSlowModeRequest {
  enabled: boolean;
  /** Seconds a chatter must wait between messages. Helix accepts
   * 3-120; anything else fails plainly instead of being clamped. */
  waitSeconds: number;
  tenantId: string;
}

export interface AutomationTwitchRaidRequest {
  operation: "start" | "cancel";
  /** Target channel login for a start; ignored for a cancel. */
  userName?: string;
  tenantId: string;
}

export interface AutomationTwitchPollRequest {
  operation: "create" | "end";
  /** Create only: poll title (Helix caps it at 60 characters). */
  title?: string;
  /** Create only: 2-5 choice titles (Helix caps each at 25). */
  choices?: string[];
  /** Create only: seconds the poll runs; Helix accepts 15-1800. */
  durationSeconds?: number;
  /** End only: poll to end. Absent ends the broadcaster's active
   * poll, since a create through this road surfaces no id to store. */
  pollId?: string;
  /** End only: TERMINATED or ARCHIVED. */
  status?: string;
  tenantId: string;
}

export interface AutomationTwitchUserInfoRequest {
  /** The Twitch login to look up (a leading @ is stripped by the host). */
  userName: string;
  tenantId: string;
}

/** Helix user fields the donor get-user-info variables are built from.
 * Email is deliberately absent: users:read carries no scope for it. */
export interface AutomationTwitchUserInfo {
  id: string;
  login: string;
  display_name?: string;
  type?: string;
  broadcaster_type?: string;
  description?: string;
  profile_image_url?: string;
  created_at?: string;
}

export interface AutomationTwitchChannelRequest {
  operation: "set-title" | "set-game";
  /** The new stream title, or the game/category name to search for. */
  value: string;
  tenantId: string;
}

export interface AutomationYouTubeStreamInfo {
  id: string;
  title: string;
  description: string;
  /** The broadcast's lifeCycleStatus (for example "live"). */
  status: string;
  /** Concurrent viewers, or null when YouTube does not report the
   * count (only reported while the broadcast has active viewers
   * and the owner has not hidden it) -- never a fake zero. */
  viewerCount: number | null;
}

export interface AutomationAiMemoryRequest {
  /** Username from the sub-action field; must be the triggering
   * chatter, the only identity the automation context can prove. */
  username: string;
  /** Resolved identity for the triggering chatter, filled by the
   * host from the execution context; callers leave it unset. */
  userId?: string;
  message: string;
  personality?: string;
  /** Stable per-user conversation id; clearing memory rotates it. */
  conversationId: string;
}

export interface AutomationAiMemoryResult {
  text: string;
  jobId: string;
}

export interface AutomationPlaySoundRequest {
  /** HTTPS sound URL the overlay player can fetch; local paths never reach here. */
  soundUrl: string;
  /** Playback volume, 0 to 1. */
  volume: number;
  tenantId: string;
}

export interface AutomationHostServices {
  economy?: StreamWeaverEconomyStoreV1;
  pokemon?: StreamWeaverPokemonStore;
  /** Resolves a saved action by id for the donor's Run Action sub-action. */
  actionById?: (
    tenantId: string,
    actionId: string,
  ) => { subActions?: SubAction[] } | undefined;
  /** Enables, disables, or toggles a saved action for the donor's Set
   * Action State sub-action; false when the action does not exist. */
  setActionState?: (
    tenantId: string,
    actionId: string,
    state: "enable" | "disable" | "toggle",
  ) => boolean;
  /** Lists a tenant's automation commands for the donor's command-list helper.
   * The id is the command-to-action link Process Voice Command needs:
   * enabled actions carry it on their COMMAND triggers. */
  commandsList?: (
    tenantId: string,
  ) => Array<{ id?: string; command: string; enabled: boolean }>;
  /** Executes one already-matched tenant command through the tenant
   * engine, so grant rules, cooldowns, enabled actions, and the
   * command-trigger action lookup stay on the existing command road. */
  executeCommand?: (
    tenantId: string,
    request: AutomationExecuteCommandRequest,
  ) => Promise<AutomationExecuteCommandResult>;
  /** Performs Twitch moderation through the tenant's SPMT provider grant. */
  twitchModeration?: (
    request: AutomationTwitchModerationRequest,
  ) => Promise<boolean>;
  /** Updates the Twitch channel title/category through the tenant's SPMT
   * provider grant (channel:manage, the same grant the Twitch command
   * adapter's setTitle/setGame already use). */
  twitchChannel?: (
    request: AutomationTwitchChannelRequest,
  ) => Promise<boolean>;
  /** Sends a Twitch shoutout through the tenant's SPMT provider grant
   * (shoutouts:manage, the same grant the Twitch command adapter's
   * sendShoutout already uses). */
  twitchShoutout?: (
    request: AutomationTwitchShoutoutRequest,
  ) => Promise<boolean>;
  /** Updates a channel-point reward through the tenant's SPMT provider
   * grant (rewards:manage, the same grant the Twitch command adapter's
   * reward methods already use). */
  twitchReward?: (
    request: AutomationTwitchRewardRequest,
  ) => Promise<boolean>;
  /** Runs a commercial break through the tenant's SPMT provider grant
   * (ads:manage, already registered in twitch-grants with
   * channel:manage:ads; the Lounge money lane proves the Helix shape). */
  twitchCommercial?: (
    request: AutomationTwitchCommercialRequest,
  ) => Promise<boolean>;
  /** Creates a stream marker through the tenant's SPMT provider grant
   * (channel:manage; its channel:manage:broadcast scope is one of the
   * two scopes Helix accepts for POST /streams/markers, so no new
   * capability or reauthorization is needed). */
  twitchMarker?: (
    request: AutomationTwitchMarkerRequest,
  ) => Promise<boolean>;
  /** Looks up a Twitch user through the tenant's SPMT provider grant
   * (users:read, already registered with no scopes; Helix GET /users
   * needs no user scope). Undefined when unbound or not found. */
  twitchUserInfo?: (
    request: AutomationTwitchUserInfoRequest,
  ) => Promise<AutomationTwitchUserInfo | undefined>;
  /** Deletes one Twitch chat message, or clears the chat when no message
   * id is given, through the tenant's SPMT provider grant
   * (chat-messages:manage, registered in twitch-grants with
   * moderator:manage:chat_messages; broadcaster authorization picks the
   * scope up from that map, so existing authorizations need one
   * reauthorization before this road answers). */
  twitchChatModeration?: (
    request: AutomationTwitchChatModerationRequest,
  ) => Promise<boolean>;
  /** Sets Twitch slow mode through the tenant's SPMT provider grant
   * (chat-settings:manage, registered in twitch-grants with
   * moderator:manage:chat_settings; broadcaster authorization picks
   * the scope up from that map, so existing authorizations need one
   * reauthorization before this road answers). */
  twitchSlowMode?: (
    request: AutomationTwitchSlowModeRequest,
  ) => Promise<boolean>;
  /** Starts/cancels a Twitch raid through the tenant's SPMT provider
   * grant (raids:manage, registered in twitch-grants with
   * channel:manage:raids; broadcaster authorization picks the scope
   * up from that map, so existing authorizations need one
   * reauthorization before this road answers). */
  twitchRaid?: (
    request: AutomationTwitchRaidRequest,
  ) => Promise<boolean>;
  /** Creates/ends a Twitch poll through the tenant's SPMT provider
   * grant (polls:manage, registered in twitch-grants with
   * channel:manage:polls; broadcaster authorization picks the scope
   * up from that map, so existing authorizations need one
   * reauthorization before this road answers). */
  twitchPoll?: (
    request: AutomationTwitchPollRequest,
  ) => Promise<boolean>;
  /** Sends a Discord message through the tenant's SPMT Discord
   * provider grant (the same provider-chat grant Chat Gateway sends
   * with; its access token is the bot token). The optional embed is
   * present only when the step's Send as Embed flag is set; unset
   * sends plain content exactly as before. */
  discordSend?: (tenantId: string, channelId: string, message: string, embed?: AutomationDiscordEmbed) => Promise<void>;
  /** Sends a Discord DM through the tenant's SPMT Discord provider
   * grant (the same provider-chat grant as discordSend). */
  discordSendDM?: (tenantId: string, userId: string, message: string) => Promise<void>;
  /** Adds/removes a Discord guild role through the tenant's SPMT
   * Discord provider grant (the same provider-chat grant as
   * discordSend; the bot still needs Discord's Manage Roles
   * permission in that guild, and Discord's refusal surfaces). */
  discordRole?: (tenantId: string, operation: "add" | "remove", guildId: string, userId: string, roleId: string) => Promise<void>;
  /** Creates/deletes a Discord guild channel through the tenant's
   * SPMT Discord provider grant (the same provider-chat grant as
   * discordSend; the bot still needs Discord's Manage Channels
   * permission in that guild, and Discord's refusal surfaces).
   * Create uses guildId/channelName/channelType; delete uses
   * channelId. */
  discordChannel?: (tenantId: string, operation: "create" | "delete", guildId: string, channelName: string, channelType: string, channelId: string) => Promise<void>;
  /** Adds a Discord message reaction through the tenant's SPMT
   * Discord provider grant (the same provider-chat grant as
   * discordSend; the bot still needs Discord's Add Reactions
   * permission in that channel, and Discord's refusal surfaces). */
  discordReaction?: (tenantId: string, channelId: string, messageId: string, emoji: string) => Promise<void>;
  /** Updates the Discord bot's presence. Presence is gateway-only
   * (opcode 3, no REST road), so this does not ride the provider
   * grant: provider-runtime forwards it to Chat Gateway, which owns
   * the Discord socket, and an unavailable socket fails plainly. */
  discordPresence?: (tenantId: string, status: string, activity: string, activityType: string) => Promise<void>;
  /** Sends a YouTube live chat message through the tenant's SPMT
   * YouTube provider grant (the same provider-chat grant Chat
   * Gateway sends with; the message lands in the channel's active
   * live chat). */
  youtubeSend?: (tenantId: string, message: string) => Promise<void>;
  /** Deletes a YouTube live chat message through the tenant's SPMT
   * YouTube provider grant (the same provider-chat grant as
   * youtubeSend; the channel account must be a moderator of the
   * live chat, and YouTube's refusal surfaces). */
  youtubeDelete?: (tenantId: string, messageId: string) => Promise<void>;
  /** Times out a YouTube live chat user (temporary liveChatBan)
   * through the tenant's SPMT YouTube provider grant (the same
   * provider-chat grant as youtubeSend; the channel account must
   * moderate the live chat, and YouTube's refusal surfaces). */
  youtubeTimeout?: (tenantId: string, userId: string, durationSeconds: number) => Promise<void>;
  /** Bans a YouTube live chat user permanently (permanent
   * liveChatBan) through the tenant's SPMT YouTube provider grant
   * (the same provider-chat grant as youtubeSend; the channel
   * account must moderate the live chat, and YouTube's refusal
   * surfaces). */
  youtubeBan?: (tenantId: string, userId: string) => Promise<void>;
  /** Lifts a permanent YouTube live chat ban Apollo recorded at ban
   * time (liveChatBans delete by the id insert returned; YouTube
   * has no list road, so bans made outside Apollo cannot be lifted
   * here and fail plainly) through the tenant's SPMT YouTube
   * provider grant (the same provider-chat grant as youtubeSend;
   * the channel account must moderate the live chat, and
   * YouTube's refusal surfaces). */
  youtubeUnban?: (tenantId: string, userId: string) => Promise<void>;
  /** Adds a YouTube live chat moderator (liveChatModerator insert)
   * through the tenant's SPMT YouTube provider grant (the same
   * provider-chat grant as youtubeSend; YouTube requires the
   * request be authorized by the owner of the live chat's channel,
   * and YouTube's refusal surfaces). */
  youtubeMod?: (tenantId: string, userId: string) => Promise<void>;
  /** Removes a YouTube live chat moderator (liveChatModerators list
   * to find the moderator id for the channel, then delete) through
   * the tenant's SPMT YouTube provider grant (the same provider-chat
   * grant as youtubeSend; YouTube requires the request be authorized
   * by the owner of the live chat's channel, and YouTube's refusal
   * surfaces). */
  youtubeUnmod?: (tenantId: string, userId: string) => Promise<void>;
  /** Reads the concurrent viewer count of the tenant's active
   * YouTube broadcast (liveBroadcasts list to find the broadcast,
   * then videos liveStreamingDetails.concurrentViewers) through
   * the tenant's SPMT YouTube provider grant (the same
   * provider-chat grant as youtubeSend). YouTube only reports the
   * count while the broadcast has active viewers and the owner
   * has not hidden it; a missing count surfaces plainly instead
   * of a fake zero. */
  youtubeViewerCount?: (tenantId: string) => Promise<number>;
  /** Sets the title of the tenant's active YouTube broadcast
   * (liveBroadcasts list to find the broadcast, then
   * liveBroadcasts update part=snippet) through the tenant's SPMT
   * YouTube provider grant (the same provider-chat grant as
   * youtubeSend). Update overrides the mutable snippet fields, so
   * the existing description and schedule are read first and sent
   * back unchanged; a broadcast without the required
   * scheduledStartTime surfaces plainly instead of guessing one. */
  youtubeSetBroadcastTitle?: (tenantId: string, title: string) => Promise<void>;
  /** Sets the description of the tenant's active YouTube broadcast
   * (liveBroadcasts list to find the broadcast, then
   * liveBroadcasts update part=snippet) through the tenant's SPMT
   * YouTube provider grant (the same provider-chat grant as
   * youtubeSend). Update overrides the mutable snippet fields, so
   * the existing title and schedule are read first and sent back
   * unchanged; a broadcast without the required title or
   * scheduledStartTime surfaces plainly instead of guessing one.
   * An empty description clears it; YouTube caps it at 5000
   * characters. */
  youtubeSetBroadcastDescription?: (tenantId: string, description: string) => Promise<void>;
  /** Reads the tenant's active YouTube broadcast info
   * (liveBroadcasts list part=snippet,status,statistics) through
   * the tenant's SPMT YouTube provider grant (the same
   * provider-chat grant as youtubeSend). No active broadcast
   * surfaces plainly; a viewer count YouTube does not report is
   * null, never a fake zero. */
  youtubeStreamInfo?: (tenantId: string) => Promise<AutomationYouTubeStreamInfo>;
  /** Runs one AI conversation turn with server-side memory for the
   * triggering chatter (registry id 7010) and resolves with the
   * assistant's reply text. The consumer binds this to the SPMT
   * community assistant with remember=true and a stable per-user
   * conversation id; unbound or unavailable fails plainly. */
  aiMemoryConversation?: (
    tenantId: string,
    request: AutomationAiMemoryRequest,
  ) => Promise<AutomationAiMemoryResult>;
  /** The tenant's configured bot name, for `{{BOT_NAME}}` command triggers. */
  botName?: (tenantId: string) => string | undefined;
  /** The tenant's Twitch channel login, for `%broadcastUser%` variables. */
  broadcastUser?: (tenantId: string) => string | undefined;
  /** The tenant's OBS configuration section (scene-name mappings). */
  obsConfig?: (tenantId: string) => Record<string, unknown>;
  /** Toggles the tenant's welcome-wagon mode between chat and
   * overlay-only welcome messages (the presentation settings the
   * welcome observer reads) and returns the new mode. */
  welcomeWagonToggle?: (tenantId: string) => "chat" | "overlay";
  /** Queues a Play Sound (registry id 1) overlay event
   * (streamweaver.media.playback.v1, kind sound-player) for the
   * tenant. Resolves once queued; Apollo cannot prove the overlay
   * finished playing, so no completion is claimed. */
  playSound?: (
    tenantId: string,
    request: AutomationPlaySoundRequest,
  ) => Promise<void>;
}

let services: AutomationHostServices = {};

export function bindAutomationHostServices(
  next: AutomationHostServices,
): void {
  services = { ...services, ...next };
}

function requireTenant(explicit?: string): string {
  const tenantId =
    explicit ?? currentAutomationContext()?.tenantId ?? "default";
  return tenantId;
}

/** The economy identity for a donor username: the triggering chatter resolves
 * to their linked identity; anyone else is keyed by the name the donor used. */
function resolveEconomyUserId(user: string, explicitTenant?: string): string {
  const context = currentAutomationContext();
  if (
    context &&
    context.userId &&
    context.username &&
    context.username.toLowerCase() === user.toLowerCase() &&
    (explicitTenant === undefined || explicitTenant === context.tenantId)
  ) {
    return context.userId;
  }
  return user;
}

function requireEconomy(): StreamWeaverEconomyStoreV1 {
  if (!services.economy) {
    throw new Error("Automation economy is not bound in this process");
  }
  return services.economy;
}

export interface AutomationPointsResult {
  points: number;
  pointsDisplay: string;
  totalEarned: number;
  /** Donor level formula (src/services/points.ts): one level per 100 points. */
  level: number;
}

function pointsResult(
  wallet: ReturnType<StreamWeaverEconomyStoreV1["getWallet"]>,
): AutomationPointsResult {
  return {
    points: wallet.balance,
    pointsDisplay: formatCompactPointAmount(wallet.balance),
    totalEarned: wallet.totalEarned,
    level: Math.max(1, Math.floor(wallet.balance / 100) + 1),
  };
}

export async function runAiMemoryConversation(
  request: AutomationAiMemoryRequest,
  tenantId?: string,
): Promise<AutomationAiMemoryResult> {
  // Unbound must not look like a reply: the consumer binds this to
  // the SPMT community assistant, and a host without it has no AI
  // road and no memory to remember with.
  if (!services.aiMemoryConversation) {
    throw new Error(
      "AI memory conversation is not connected to the Apollo automation host",
    );
  }
  const context = currentAutomationContext();
  if (
    !context?.userId ||
    !context.username ||
    context.username.toLowerCase() !== request.username.toLowerCase()
  ) {
    throw new Error(
      "AI memory conversation runs for the triggering chatter only; no identity road exists for another username",
    );
  }
  return services.aiMemoryConversation(requireTenant(tenantId), { ...request, userId: context.userId });
}

export async function getPoints(
  user: string,
  options?: { tenantId?: string; username?: string },
): Promise<AutomationPointsResult> {
  const economy = requireEconomy();
  const wallet = economy.getWallet(
    requireTenant(options?.tenantId),
    resolveEconomyUserId(user, options?.tenantId),
  );
  return pointsResult(wallet);
}

export async function addPoints(
  user: string,
  amount: bigint | number,
  _reason?: string,
  options?: { tenantId?: string; username?: string },
): Promise<AutomationPointsResult> {
  const economy = requireEconomy();
  const wallet = economy.adjustBalance(
    requireTenant(options?.tenantId),
    resolveEconomyUserId(user, options?.tenantId),
    Math.trunc(Number(amount)),
    Number(amount) > 0,
  );
  return pointsResult(wallet);
}

export async function setPoints(
  user: string,
  amount: bigint | number,
  options?: { tenantId?: string; username?: string },
): Promise<AutomationPointsResult> {
  const economy = requireEconomy();
  const wallet = economy.setBalance(
    requireTenant(options?.tenantId),
    resolveEconomyUserId(user, options?.tenantId),
    Math.trunc(Number(amount)),
  );
  return pointsResult(wallet);
}

export async function getLeaderboard(
  limit = 10,
  tenantId?: string,
): Promise<
  Array<{ user: string; points: number; pointsDisplay: string; rank: number }>
> {
  const economy = requireEconomy();
  return economy
    .listLeaderboard(requireTenant(tenantId), Math.max(1, Math.trunc(limit)))
    .map((entry) => ({
      user: entry.userId,
      points: entry.balance,
      pointsDisplay: formatCompactPointAmount(entry.balance),
      rank: entry.rank,
    }));
}

export async function transferPoints(
  fromUser: string,
  toUser: string,
  amount: bigint | number,
  options?: { tenantId?: string },
): Promise<{ from: AutomationPointsResult; to: AutomationPointsResult }> {
  const economy = requireEconomy();
  const tenantId = requireTenant(options?.tenantId);
  const moved = economy.transfer(
    tenantId,
    resolveEconomyUserId(fromUser, options?.tenantId),
    resolveEconomyUserId(toUser, options?.tenantId),
    Math.trunc(Number(amount)),
  );
  return { from: pointsResult(moved.from), to: pointsResult(moved.to) };
}

/** Donor `sendChatMessage`: replies go out through the chat gateway egress
 * bound to the connection that triggered the automation. */
export async function sendChatMessage(
  text: string,
  _as: string = "bot",
  _channel?: string,
  _tenantId?: string,
): Promise<boolean> {
  const context = currentAutomationContext();
  if (!context?.sendChat) {
    console.warn(
      "[Automation] sendChatMessage called without a bound chat egress",
    );
    return false;
  }
  try {
    return await context.sendChat(String(text));
  } catch (error) {
    console.error("[Automation] sendChatMessage failed:", error);
    return false;
  }
}

/** Donor `generateTTS`: Apollo's strict-free DM voice synthesis, returned as
 * the data URI the donor's voice-reply sub-action broadcasts to the overlay. */
export async function generateTTS(
  text: string,
  _voice?: string,
  _tenantId?: string,
  _options?: { requireActiveConsumer?: boolean },
): Promise<string> {
  const clip = await synthesizeDmVoice(text);
  return `data:${clip.contentType};base64,${clip.bytes.toString("base64")}`;
}

export async function banUser(
  userName: string,
  reason?: string,
  tenantId?: string,
): Promise<boolean> {
  if (!services.twitchModeration) return false;
  return services.twitchModeration({
    operation: "ban",
    userName,
    ...(reason ? { reason } : {}),
    tenantId: requireTenant(tenantId),
  });
}

export async function timeoutUser(
  userName: string,
  durationSeconds?: number,
  reason?: string,
  tenantId?: string,
): Promise<boolean> {
  if (!services.twitchModeration) return false;
  return services.twitchModeration({
    operation: "timeout",
    userName,
    ...(durationSeconds !== undefined ? { durationSeconds } : {}),
    ...(reason ? { reason } : {}),
    tenantId: requireTenant(tenantId),
  });
}

export async function unbanUser(
  userName: string,
  tenantId?: string,
): Promise<boolean> {
  if (!services.twitchModeration) return false;
  return services.twitchModeration({
    operation: "unban",
    userName,
    tenantId: requireTenant(tenantId),
  });
}

export async function setTwitchChannelTitle(
  title: string,
  tenantId?: string,
): Promise<boolean> {
  if (!services.twitchChannel) return false;
  return services.twitchChannel({
    operation: "set-title",
    value: title,
    tenantId: requireTenant(tenantId),
  });
}

export async function setTwitchChannelGame(
  game: string,
  tenantId?: string,
): Promise<boolean> {
  if (!services.twitchChannel) return false;
  return services.twitchChannel({
    operation: "set-game",
    value: game,
    tenantId: requireTenant(tenantId),
  });
}

export async function sendTwitchShoutout(
  userName: string,
  tenantId?: string,
): Promise<boolean> {
  if (!services.twitchShoutout) return false;
  return services.twitchShoutout({
    userName,
    tenantId: requireTenant(tenantId),
  });
}

export async function updateTwitchReward(
  rewardId: string,
  updates: Record<string, unknown>,
  tenantId?: string,
): Promise<boolean> {
  if (!services.twitchReward) return false;
  return services.twitchReward({
    rewardId,
    updates,
    tenantId: requireTenant(tenantId),
  });
}

export async function runTwitchCommercial(
  durationSeconds: number,
  tenantId?: string,
): Promise<boolean> {
  if (!services.twitchCommercial) return false;
  return services.twitchCommercial({
    durationSeconds,
    tenantId: requireTenant(tenantId),
  });
}

export async function createTwitchMarker(
  description: string,
  tenantId?: string,
): Promise<boolean> {
  if (!services.twitchMarker) return false;
  return services.twitchMarker({
    description,
    tenantId: requireTenant(tenantId),
  });
}

export async function getTwitchUserInfo(
  userName: string,
  tenantId?: string,
): Promise<AutomationTwitchUserInfo | undefined> {
  if (!services.twitchUserInfo) return undefined;
  return services.twitchUserInfo({
    userName,
    tenantId: requireTenant(tenantId),
  });
}

export async function deleteTwitchChatMessage(
  messageId: string,
  tenantId?: string,
): Promise<boolean> {
  if (!services.twitchChatModeration) return false;
  return services.twitchChatModeration({
    messageId,
    tenantId: requireTenant(tenantId),
  });
}

export async function clearTwitchChat(
  tenantId?: string,
): Promise<boolean> {
  if (!services.twitchChatModeration) return false;
  return services.twitchChatModeration({
    tenantId: requireTenant(tenantId),
  });
}

export async function setTwitchSlowMode(
  enabled: boolean,
  waitSeconds: number,
  tenantId?: string,
): Promise<boolean> {
  if (!services.twitchSlowMode) return false;
  return services.twitchSlowMode({
    enabled,
    waitSeconds,
    tenantId: requireTenant(tenantId),
  });
}

export async function startTwitchRaid(
  userName: string,
  tenantId?: string,
): Promise<boolean> {
  if (!services.twitchRaid) return false;
  return services.twitchRaid({
    operation: "start",
    userName,
    tenantId: requireTenant(tenantId),
  });
}

export async function cancelTwitchRaid(
  tenantId?: string,
): Promise<boolean> {
  if (!services.twitchRaid) return false;
  return services.twitchRaid({
    operation: "cancel",
    tenantId: requireTenant(tenantId),
  });
}

export async function createTwitchPoll(
  title: string,
  choices: string[],
  durationSeconds: number,
  tenantId?: string,
): Promise<boolean> {
  if (!services.twitchPoll) return false;
  return services.twitchPoll({
    operation: "create",
    title,
    choices,
    durationSeconds,
    tenantId: requireTenant(tenantId),
  });
}

export async function endTwitchPoll(
  pollId: string,
  status: string,
  tenantId?: string,
): Promise<boolean> {
  if (!services.twitchPoll) return false;
  return services.twitchPoll({
    operation: "end",
    pollId,
    status,
    tenantId: requireTenant(tenantId),
  });
}

export async function sendDiscordMessage(
  channelId: string,
  message: string,
  tenantId?: string,
  embed?: AutomationDiscordEmbed,
): Promise<void> {
  if (!services.discordSend) {
    throw new Error(
      "Discord message sending is not connected to the Apollo automation host",
    );
  }
  await services.discordSend(requireTenant(tenantId), channelId, message, embed);
}

export async function sendDiscordDM(
  userId: string,
  message: string,
  tenantId?: string,
): Promise<void> {
  if (!services.discordSendDM) {
    throw new Error(
      "Discord DM sending is not connected to the Apollo automation host",
    );
  }
  await services.discordSendDM(requireTenant(tenantId), userId, message);
}

export async function addDiscordRole(
  guildId: string,
  userId: string,
  roleId: string,
  tenantId?: string,
): Promise<void> {
  if (!services.discordRole) {
    throw new Error(
      "Discord add role is not connected to the Apollo automation host",
    );
  }
  await services.discordRole(requireTenant(tenantId), "add", guildId, userId, roleId);
}

export async function removeDiscordRole(
  guildId: string,
  userId: string,
  roleId: string,
  tenantId?: string,
): Promise<void> {
  if (!services.discordRole) {
    throw new Error(
      "Discord remove role is not connected to the Apollo automation host",
    );
  }
  await services.discordRole(requireTenant(tenantId), "remove", guildId, userId, roleId);
}

export async function createDiscordChannel(
  guildId: string,
  channelName: string,
  channelType: string,
  tenantId?: string,
): Promise<void> {
  if (!services.discordChannel) {
    throw new Error(
      "Discord create channel is not connected to the Apollo automation host",
    );
  }
  await services.discordChannel(requireTenant(tenantId), "create", guildId, channelName, channelType, "");
}

export async function deleteDiscordChannel(
  channelId: string,
  tenantId?: string,
): Promise<void> {
  if (!services.discordChannel) {
    throw new Error(
      "Discord delete channel is not connected to the Apollo automation host",
    );
  }
  await services.discordChannel(requireTenant(tenantId), "delete", "", "", "", channelId);
}

export async function addDiscordReaction(
  channelId: string,
  messageId: string,
  emoji: string,
  tenantId?: string,
): Promise<void> {
  if (!services.discordReaction) {
    throw new Error(
      "Discord add reaction is not connected to the Apollo automation host",
    );
  }
  await services.discordReaction(requireTenant(tenantId), channelId, messageId, emoji);
}

export async function updateDiscordPresence(
  status: string,
  activity: string,
  activityType: string,
  tenantId?: string,
): Promise<void> {
  if (!services.discordPresence) {
    throw new Error(
      "Discord update presence is not connected to the Apollo automation host",
    );
  }
  await services.discordPresence(requireTenant(tenantId), status, activity, activityType);
}

export async function sendYouTubeMessage(
  message: string,
  tenantId?: string,
): Promise<void> {
  if (!services.youtubeSend) {
    throw new Error(
      "YouTube send chat message is not connected to the Apollo automation host",
    );
  }
  await services.youtubeSend(requireTenant(tenantId), message);
}

export async function deleteYouTubeMessage(
  messageId: string,
  tenantId?: string,
): Promise<void> {
  if (!services.youtubeDelete) {
    throw new Error(
      "YouTube delete chat message is not connected to the Apollo automation host",
    );
  }
  await services.youtubeDelete(requireTenant(tenantId), messageId);
}

export async function timeoutYouTubeUser(
  userId: string,
  durationSeconds: number,
  tenantId?: string,
): Promise<void> {
  if (!services.youtubeTimeout) {
    throw new Error(
      "YouTube timeout user is not connected to the Apollo automation host",
    );
  }
  await services.youtubeTimeout(requireTenant(tenantId), userId, durationSeconds);
}

export async function banYouTubeUser(
  userId: string,
  tenantId?: string,
): Promise<void> {
  if (!services.youtubeBan) {
    throw new Error(
      "YouTube ban user is not connected to the Apollo automation host",
    );
  }
  await services.youtubeBan(requireTenant(tenantId), userId);
}

export async function unbanYouTubeUser(
  userId: string,
  tenantId?: string,
): Promise<void> {
  if (!services.youtubeUnban) {
    throw new Error(
      "YouTube unban user is not connected to the Apollo automation host",
    );
  }
  await services.youtubeUnban(requireTenant(tenantId), userId);
}

export async function modYouTubeUser(
  userId: string,
  tenantId?: string,
): Promise<void> {
  if (!services.youtubeMod) {
    throw new Error(
      "YouTube mod user is not connected to the Apollo automation host",
    );
  }
  await services.youtubeMod(requireTenant(tenantId), userId);
}

export async function unmodYouTubeUser(
  userId: string,
  tenantId?: string,
): Promise<void> {
  if (!services.youtubeUnmod) {
    throw new Error(
      "YouTube unmod user is not connected to the Apollo automation host",
    );
  }
  await services.youtubeUnmod(requireTenant(tenantId), userId);
}

export async function getYouTubeViewerCount(
  tenantId?: string,
): Promise<number> {
  if (!services.youtubeViewerCount) {
    throw new Error(
      "YouTube get viewer count is not connected to the Apollo automation host",
    );
  }
  return services.youtubeViewerCount(requireTenant(tenantId));
}

export async function setYouTubeBroadcastTitle(
  title: string,
  tenantId?: string,
): Promise<void> {
  if (!services.youtubeSetBroadcastTitle) {
    throw new Error(
      "YouTube set broadcast title is not connected to the Apollo automation host",
    );
  }
  await services.youtubeSetBroadcastTitle(requireTenant(tenantId), title);
}

export async function setYouTubeBroadcastDescription(
  description: string,
  tenantId?: string,
): Promise<void> {
  if (!services.youtubeSetBroadcastDescription) {
    throw new Error(
      "YouTube set broadcast description is not connected to the Apollo automation host",
    );
  }
  await services.youtubeSetBroadcastDescription(requireTenant(tenantId), description);
}

export async function getYouTubeStreamInfo(
  tenantId?: string,
): Promise<AutomationYouTubeStreamInfo> {
  if (!services.youtubeStreamInfo) {
    throw new Error(
      "YouTube get stream info is not connected to the Apollo automation host",
    );
  }
  return services.youtubeStreamInfo(requireTenant(tenantId));
}

/** Donor local-config stand-ins: Apollo keeps OBS scene mappings in the
 * tenant's bound configuration; an unconfigured tenant gets the donor's
 * empty-section default. */
export async function initializeLocalConfig(): Promise<void> {}

export async function getConfigSection(
  section: string,
): Promise<Record<string, any>> {
  if (section === "obs") {
    const context = currentAutomationContext();
    return services.obsConfig?.(context?.tenantId ?? "default") ?? { scenes: {} };
  }
  return {};
}

/** The donor's audio sink was a browser media element; the server runtime
 * has no local playback device, so applying a saved sink is a no-op here —
 * playback sub-actions that need a device run on the overlay/companion. */
export async function applySavedSink(_audio: unknown): Promise<void> {}

/** The donor's `%broadcastUser%` built-in: the channel the automation runs
 * in. Apollo resolves it per tenant from the tenant's bound Twitch
 * connection; an unconfigured tenant gets no name rather than another
 * streamer's. A leading `#`/`@` (IRC/mention spelling) is stripped. */
export function getBroadcastUser(tenantId?: string): string {
  const resolvedTenant = requireTenant(tenantId);
  const raw = services.broadcastUser?.(resolvedTenant);
  return typeof raw === "string" ? raw.trim().replace(/^[#@]+/, "") : "";
}

export function getAIConfig(tenantId?: string): { botName: string } {
  const context = currentAutomationContext();
  const resolvedTenant = tenantId ?? context?.tenantId ?? "default";
  return { botName: services.botName?.(resolvedTenant) ?? "AI Bot" };
}

export async function getActionById(
  actionId: string,
  tenantId?: string,
): Promise<{ subActions?: SubAction[] } | undefined> {
  return services.actionById?.(requireTenant(tenantId), actionId);
}

/** The donor's Set Action State sub-action: flips a saved action's enabled
 * flag in the tenant's engine. Returns false when no host is bound or the
 * action does not exist, so the handler can fail plainly instead of
 * reporting a state change that never happened. */
export function setAutomationActionState(
  actionId: string,
  state: "enable" | "disable" | "toggle",
  tenantId?: string,
): boolean {
  return services.setActionState?.(requireTenant(tenantId), actionId, state) ?? false;
}

/* ------------------------------------------------------------------ */
/* Pokémon: the donor reached its own HTTP API for pack opening and    */
/* collection reads; Apollo serves the same operations from the        */
/* StreamWeaver Pokémon store.                                         */
/* ------------------------------------------------------------------ */

export interface PokemonCard {
  id?: string;
  name: string;
  number?: string;
  rarity?: string;
  hp?: number | string;
  types?: string[];
  setCode?: string;
  imageUrl?: string;
  [key: string]: unknown;
}

function pokemonActor(username: string): {
  id: string;
  displayName: string;
  owner: boolean;
} {
  return {
    id: resolveEconomyUserId(username),
    displayName: username,
    owner: false,
  };
}

function requirePokemon(): StreamWeaverPokemonStore {
  if (!services.pokemon) {
    throw new Error("Automation Pokémon store is not bound in this process");
  }
  return services.pokemon;
}

export async function openPokemonPackForUser(
  username: string,
  tenantId?: string,
  setCode?: string,
): Promise<{ cards: PokemonCard[]; setName: string } | null> {
  try {
    const store = requirePokemon();
    const result = store.act(requireTenant(tenantId), pokemonActor(username), {
      action: "open",
      requestId: randomUUID(),
      ...(setCode ? { set: setCode } : {}),
    }) as { pack?: { pack?: PokemonCard[]; setName?: string } };
    const pack = result.pack;
    if (!pack || !Array.isArray(pack.pack)) return null;
    return { cards: pack.pack, setName: pack.setName ?? "Pokemon" };
  } catch (error) {
    console.error("[Automation] Pokémon pack open failed:", error);
    return null;
  }
}

export async function getPokemonCollectionForUser(
  username: string,
  tenantId?: string,
): Promise<{ cards: PokemonCard[]; packs: number } | null> {
  try {
    const store = requirePokemon();
    const result = store.act(requireTenant(tenantId), pokemonActor(username), {
      action: "collection",
      requestId: randomUUID(),
    }) as {
      collection?: { cards?: PokemonCard[]; packsOpened?: number };
    };
    const collection = result.collection;
    if (!collection) return null;
    return {
      cards: collection.cards ?? [],
      packs: collection.packsOpened ?? 0,
    };
  } catch (error) {
    console.error("[Automation] Pokémon collection read failed:", error);
    return null;
  }
}

export async function openBoosterPack(
  setCode: string,
  username: string,
): Promise<{ pack: PokemonCard[]; setName: string } | null> {
  const opened = await openPokemonPackForUser(
    username,
    currentAutomationContext()?.tenantId,
    setCode,
  );
  if (!opened) return null;
  return { pack: opened.cards, setName: opened.setName };
}

export async function loadSetData(setCode: string): Promise<PokemonCard[]> {
  const store = requirePokemon();
  const tenantId = requireTenant(undefined);
  const actor = pokemonActor("automation-catalog");
  const cards: PokemonCard[] = [];
  let offset = 0;
  for (;;) {
    const page = store.pokedex(tenantId, actor, "", offset, 100) as {
      cards: Array<PokemonCard & { setCode?: string }>;
      total: number;
      nextOffset: number | null;
    };
    for (const card of page.cards) {
      if (card.setCode === setCode) {
        cards.push({ ...card, id: `${setCode}-${card.number ?? ""}` });
      }
    }
    if (page.nextOffset === null || page.nextOffset <= offset) break;
    offset = page.nextOffset;
  }
  return cards;
}

export async function getPokemonUserStats(
  username: string,
  tenantId?: string,
): Promise<{
  cardCollection: string[];
  totalCards: number;
  rareCards: number;
}> {
  const collection = await getPokemonCollectionForUser(username, tenantId);
  const cards = collection?.cards ?? [];
  return {
    cardCollection: cards.map(
      (card) => `${card.setCode ?? ""}-${card.number ?? ""}`,
    ),
    totalCards: cards.length,
    rareCards: cards.filter((card) =>
      String(card.rarity ?? "").toLowerCase().includes("rare"),
    ).length,
  };
}

export async function initiatePokemonTrade(
  username: string,
  targetUser: string,
  tenantId?: string,
): Promise<boolean> {
  try {
    const store = requirePokemon();
    store.act(requireTenant(tenantId), pokemonActor(username), {
      action: "trade",
      requestId: randomUUID(),
      userId: resolveEconomyUserId(targetUser, tenantId),
    });
    return true;
  } catch (error) {
    console.error("[Automation] Pokémon trade initiation failed:", error);
    return false;
  }
}

export interface AutomationExecuteCommandRequest {
  commandId: string;
  user?: string;
  message: string;
  platform?: string;
  /** Run Action / voice-command stack, carried so a command whose
   * action contains Process Voice Command cannot recurse into itself. */
  actionStack?: string[];
}

export interface AutomationExecuteCommandResult {
  executed: boolean;
  actionCount: number;
  reason?: string;
}

export async function getAllAutomationCommands(
  tenantId?: string,
): Promise<Array<{ id?: string; command: string; enabled: boolean }>> {
  // Unbound must not look like "this tenant has no commands": the
  // consumer binds commandsList to the tenant engine's CommandManager,
  // and a host without it cannot answer honestly.
  if (!services.commandsList) {
    throw new Error(
      "Get commands is not connected to the Apollo automation host",
    );
  }
  return services.commandsList(requireTenant(tenantId));
}

/** Executes a matched command through the tenant engine. Unbound must
 * not look like a command that ran: Process Voice Command fails
 * plainly instead of reporting a match as an execution. */
export async function executeAutomationCommand(
  request: AutomationExecuteCommandRequest,
  tenantId?: string,
): Promise<AutomationExecuteCommandResult> {
  if (!services.executeCommand) {
    throw new Error(
      "Command execution is not connected to the Apollo automation host, so the matched command was not executed.",
    );
  }
  return services.executeCommand(requireTenant(tenantId), request);
}

export function toggleWelcomeWagonMode(
  tenantId?: string,
): "chat" | "overlay" {
  // Unbound must not look like a toggle that happened: the consumer
  // binds this to the tenant's presentation settings, and a host
  // without it cannot change where welcomes land.
  if (!services.welcomeWagonToggle) {
    throw new Error(
      "Welcome wagon toggle is not connected to the Apollo automation host",
    );
  }
  return services.welcomeWagonToggle(requireTenant(tenantId));
}

/** Queues one Play Sound overlay event through the bound host road.
 * Unbound fails plainly: nothing was queued and nothing played. */
export async function playAutomationSound(
  request: Omit<AutomationPlaySoundRequest, "tenantId">,
  tenantId?: string,
): Promise<void> {
  if (!services.playSound) {
    throw new Error(
      "Play sound is not connected in Apollo yet, so nothing was played.",
    );
  }
  const tenant = requireTenant(tenantId);
  await services.playSound(tenant, { ...request, tenantId: tenant });
}

export type { Action };
