import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { SqliteDshLiveMonitor } from "./live-monitor.js";
import { DshLoungeStateStore, type DshLoungeFeatureV1, type DshLoungeStateV1 } from "./lounge-state.js";
import { DshRaidPileStore, type DshRaidPileViewV1 } from "./raid-pile.js";
import { DshRaidTrainStore, type DshRaidTrainSlotV1 } from "./raid-train.js";
import { isDshSystemOwnedTwitchLogin } from "./system-live-channels.js";

/**
 * Lounge presence writer + command lane (Wave 1B: shoutouts/online,
 * raid pile/train, check-ins).
 *
 * The Lounge overlay state (features[]/pileIds[]) previously had no writer:
 * the DSH live worker that owns live-monitor reconciliation only starts when
 * a tenant runtime config is provisioned, so the on-screen cards were seeded
 * placeholders. This service runs inside the always-on DSH web server on
 * Node 1 (no new service, no extra node cost) and writes the same lounge
 * state record the overlay already reads, from sources that exist today:
 *
 * - Discord presence (gateway PRESENCE_UPDATE / GUILD_CREATE, with the
 *   public guild-widget JSON as a REST fallback when the privileged
 *   presence/message-content intents are not enabled for the bot).
 *   A Discord "streaming" activity carries the Twitch URL, so live
 *   creators feed the shoutout rotation before Twitch bot OAuth lands.
 * - DSH live-monitor live members/streams (Twitch presence, once the
 *   live worker / bot OAuth feeds it).
 * - Raid Pile membership/target and the next Raid Train slot.
 * - Check-ins and shoutout requests recorded by the command lane.
 *
 * Commands (!checkin/!partner/!crew/!mod, !raidpile join|leave|next,
 * !raidtrain, !so <login>, !online) are parsed once here and can arrive
 * from Discord gateway messages today, or from the authenticated HTTP
 * command endpoint (the lane chat-gateway/Twitch will use when the bot
 * OAuth accounts are authorized). Replies only ever answer a command in
 * the channel it came from; nothing is broadcast unsolicited.
 */

export type DshCheckinGroupV1 = "community" | "partner" | "crew" | "mod";

export interface DshLoungeCheckinV1 {
  tenantId: string;
  userId: string;
  displayName: string;
  group: DshCheckinGroupV1;
  twitchLogin?: string;
  checkedInAt: string;
}

export interface DshLoungeShoutoutRequestV1 {
  tenantId: string;
  twitchLogin: string;
  requestedBy: string;
  createdAt: string;
}

export interface DshDiscordPresenceMemberV1 {
  discordUserId: string;
  displayName: string;
  status: string;
  activityName?: string;
  /** Twitch login extracted from a Discord streaming activity URL. */
  twitchLogin?: string;
  streamTitle?: string;
}

export interface DshLoungeLiveCreatorV1 {
  twitchLogin: string;
  displayName: string;
  title?: string;
  gameName?: string;
  viewerCount?: number;
  group?: string;
}

export interface DshLoungePresenceSnapshotV1 {
  discordOnline: DshDiscordPresenceMemberV1[];
  liveCreators: DshLoungeLiveCreatorV1[];
  piles: DshRaidPileViewV1[];
  checkins: DshLoungeCheckinV1[];
  shoutouts: DshLoungeShoutoutRequestV1[];
  raidTrainNext?: DshRaidTrainSlotV1;
}

export type DshLoungeCommandV1 =
  | { type: "checkin"; group: DshCheckinGroupV1 }
  | { type: "raid-pile-join" }
  | { type: "raid-pile-leave" }
  | { type: "raid-pile-next" }
  | { type: "raid-pile-status" }
  | { type: "raid-train-next" }
  | { type: "shoutout"; twitchLogin: string }
  | { type: "online" }
  | { type: "lounge-status" };

export interface DshLoungeCommandActorV1 {
  userId: string;
  displayName: string;
  twitchLogin?: string;
  isMod?: boolean;
}

export interface DshLoungeCommandResultV1 {
  handled: true;
  command: DshLoungeCommandV1;
  reply: string;
  state: DshLoungeStateV1;
}

/** Check-ins + shoutout requests, in the shared DSH sqlite database. */
export class DshLoungePresenceStore {
  private readonly db: DatabaseSync;
  constructor(path: string, private readonly now: () => string = () => new Date().toISOString()) {
    this.db = new DatabaseSync(path, { timeout: 5_000 });
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS dsh_lounge_checkins(
        tenant_id TEXT NOT NULL,user_id TEXT NOT NULL,day TEXT NOT NULL,
        display_name TEXT NOT NULL,grp TEXT NOT NULL,twitch_login TEXT,
        checked_in_at TEXT NOT NULL,PRIMARY KEY(tenant_id,user_id,day)) STRICT;
      CREATE TABLE IF NOT EXISTS dsh_lounge_shoutouts(
        tenant_id TEXT NOT NULL,twitch_login TEXT NOT NULL,requested_by TEXT NOT NULL,
        created_at TEXT NOT NULL,PRIMARY KEY(tenant_id,twitch_login)) STRICT;`);
  }
  close() { this.db.close(); }

  checkin(tenantId: string, input: { userId: string; displayName: string; group: DshCheckinGroupV1; twitchLogin?: string }): { duplicate: boolean; checkin: DshLoungeCheckinV1 } {
    const at = this.now(), day = at.slice(0, 10);
    const displayName = cleanText(input.displayName, 100) || input.userId;
    const twitchLogin = input.twitchLogin ? cleanLogin(input.twitchLogin) : undefined;
    const prior = this.db.prepare("SELECT grp FROM dsh_lounge_checkins WHERE tenant_id=? AND user_id=? AND day=?").get(tenantId, input.userId, day) as { grp: string } | undefined;
    this.db.prepare(`INSERT INTO dsh_lounge_checkins(tenant_id,user_id,day,display_name,grp,twitch_login,checked_in_at)
      VALUES(?,?,?,?,?,?,?) ON CONFLICT(tenant_id,user_id,day) DO UPDATE SET
      display_name=excluded.display_name,grp=excluded.grp,
      twitch_login=COALESCE(excluded.twitch_login,dsh_lounge_checkins.twitch_login),
      checked_in_at=excluded.checked_in_at`)
      .run(tenantId, input.userId, day, displayName, input.group, twitchLogin ?? null, at);
    return {
      duplicate: prior?.grp === input.group,
      checkin: { tenantId, userId: input.userId, displayName, group: input.group, ...(twitchLogin ? { twitchLogin } : {}), checkedInAt: at },
    };
  }

  recentCheckins(tenantId: string, sinceIso: string, limit = 50): DshLoungeCheckinV1[] {
    const rows = this.db.prepare("SELECT user_id AS userId,display_name AS displayName,grp,twitch_login AS twitchLogin,checked_in_at AS checkedInAt FROM dsh_lounge_checkins WHERE tenant_id=? AND checked_in_at>=? ORDER BY checked_in_at DESC LIMIT ?")
      .all(tenantId, sinceIso, limit) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      tenantId,
      userId: String(row.userId),
      displayName: String(row.displayName),
      group: (["partner", "crew", "mod"].includes(String(row.grp)) ? String(row.grp) : "community") as DshCheckinGroupV1,
      ...(row.twitchLogin ? { twitchLogin: String(row.twitchLogin) } : {}),
      checkedInAt: String(row.checkedInAt),
    }));
  }

  requestShoutout(tenantId: string, twitchLogin: string, requestedBy: string): DshLoungeShoutoutRequestV1 {
    const login = cleanLogin(twitchLogin);
    if (!login) throw new Error("A valid Twitch login is required for a shoutout");
    const createdAt = this.now();
    this.db.prepare("INSERT INTO dsh_lounge_shoutouts(tenant_id,twitch_login,requested_by,created_at) VALUES(?,?,?,?) ON CONFLICT(tenant_id,twitch_login) DO UPDATE SET requested_by=excluded.requested_by,created_at=excluded.created_at")
      .run(tenantId, login, cleanText(requestedBy, 100) || "community", createdAt);
    return { tenantId, twitchLogin: login, requestedBy, createdAt };
  }

  recentShoutouts(tenantId: string, sinceIso: string, limit = 20): DshLoungeShoutoutRequestV1[] {
    const rows = this.db.prepare("SELECT twitch_login AS twitchLogin,requested_by AS requestedBy,created_at AS createdAt FROM dsh_lounge_shoutouts WHERE tenant_id=? AND created_at>=? ORDER BY created_at DESC LIMIT ?")
      .all(tenantId, sinceIso, limit) as Array<Record<string, unknown>>;
    return rows.map((row) => ({ tenantId, twitchLogin: String(row.twitchLogin), requestedBy: String(row.requestedBy), createdAt: String(row.createdAt) }));
  }
}

/** In-memory Discord presence cache, fed by gateway-shaped payloads. */
export class DshDiscordPresenceCache {
  private readonly members = new Map<string, DshDiscordPresenceMemberV1>();
  clear() { this.members.clear(); }
  get size() { return this.online().length; }

  applyGuildCreate(payload: Record<string, unknown>): void {
    const names = new Map<string, string>();
    for (const raw of asArray(payload.members)) {
      const member = asRecord(raw), user = asRecord(member?.user);
      const id = snowflake(user?.id);
      if (!id) continue;
      names.set(id, cleanText(String(member?.nick ?? user?.global_name ?? user?.username ?? id), 100) || id);
    }
    for (const raw of asArray(payload.presences)) this.applyPresence(asRecord(raw), names);
  }

  applyPresenceUpdate(payload: Record<string, unknown>): void {
    this.applyPresence(payload, new Map());
  }

  /** Guild widget JSON: { presence_count, members: [{ id, username, status, game }] }. */
  applyWidget(payload: Record<string, unknown>): number {
    let applied = 0;
    for (const raw of asArray(payload.members)) {
      const member = asRecord(raw), id = snowflake(member?.id) ?? cleanText(String(member?.username ?? ""), 100);
      if (!id) continue;
      const game = asRecord(member?.game);
      const activityName = game?.name ? cleanText(String(game.name), 100) : undefined;
      this.members.set(id, {
        discordUserId: id,
        displayName: cleanText(String(member?.username ?? id), 100) || id,
        status: cleanStatus(member?.status),
        ...(activityName ? { activityName } : {}),
      });
      applied += 1;
    }
    return applied;
  }

  online(): DshDiscordPresenceMemberV1[] {
    // Widget members carry no snowflake (username-keyed) while gateway
    // presences carry the real id; dedupe by display name, preferring the
    // snowflake/activity/streaming record.
    const byName = new Map<string, DshDiscordPresenceMemberV1>();
    for (const member of this.members.values()) {
      if (member.status === "offline") continue;
      const key = member.displayName.toLowerCase();
      const score = (m: DshDiscordPresenceMemberV1) => (snowflake(m.discordUserId) ? 2 : 0) + (m.twitchLogin ? 2 : 0) + (m.activityName ? 1 : 0);
      const existing = byName.get(key);
      if (!existing || score(member) > score(existing)) byName.set(key, member);
    }
    return [...byName.values()].sort((a, b) => a.displayName.localeCompare(b.displayName));
  }

  private applyPresence(payload: Record<string, unknown> | undefined, names: Map<string, string>): void {
    if (!payload) return;
    const user = asRecord(payload.user), id = snowflake(user?.id);
    if (!id) return;
    const status = cleanStatus(payload.status);
    if (status === "offline") { this.members.delete(id); return; }
    let activityName: string | undefined, twitchLogin: string | undefined, streamTitle: string | undefined;
    for (const raw of asArray(payload.activities)) {
      const activity = asRecord(raw);
      if (!activity) continue;
      if (Number(activity.type) === 1) { // Streaming
        twitchLogin = twitchLoginFromUrl(String(activity.url ?? "")) ?? twitchLogin;
        streamTitle = cleanText(String(activity.details ?? activity.name ?? ""), 180) || streamTitle;
        activityName = cleanText(String(activity.name ?? "Streaming"), 100) || activityName;
      } else if (!activityName && activity.name) {
        activityName = cleanText(String(activity.name), 100) || undefined;
      }
    }
    const prior = this.members.get(id);
    const nameCandidate = cleanText(String(user?.global_name ?? user?.username ?? ""), 100);
    const displayName = names.get(id) ?? (nameCandidate || prior?.displayName || id);
    this.members.set(id, {
      discordUserId: id,
      displayName,
      status,
      ...(activityName ? { activityName } : {}),
      ...(twitchLogin ? { twitchLogin } : {}),
      ...(streamTitle ? { streamTitle } : {}),
    });
  }
}

export function parseDshLoungeCommand(text: string): DshLoungeCommandV1 | undefined {
  const value = String(text ?? "").trim().toLowerCase().replace(/\s+/g, " ");
  if (!value || value.length > 200) return undefined;
  let match = /^(?:!|spmt )(?:checkin|check-in)(?: (partner|crew|mod|community))?$/.exec(value);
  if (match) return { type: "checkin", group: (match[1] as DshCheckinGroupV1 | undefined) ?? "community" };
  match = /^!(partner|crew|mod)$/.exec(value);
  if (match) return { type: "checkin", group: match[1] as DshCheckinGroupV1 };
  match = /^!(?:raidpile|raid-pile|pile)(?: (join|leave|next|status))?$/.exec(value);
  if (match) {
    const action = match[1] ?? "status";
    return { type: action === "join" ? "raid-pile-join" : action === "leave" ? "raid-pile-leave" : action === "next" ? "raid-pile-next" : "raid-pile-status" };
  }
  if (/^!(?:raidtrain|raid-train)(?: (?:next|status))?$/.test(value)) return { type: "raid-train-next" };
  match = /^!(?:so|shoutout) @?([a-z0-9_]{1,25})$/.exec(value);
  if (match) return { type: "shoutout", twitchLogin: match[1]! };
  if (value === "!online") return { type: "online" };
  if (value === "!lounge") return { type: "lounge-status" };
  return undefined;
}

const FEATURE_PRIORITY: Record<DshLoungeFeatureV1["kind"], number> = { creator: 0, partner: 1, event: 2, community: 3, nebula: 4, message: 5 };

export function buildDshLoungeFeatures(snapshot: DshLoungePresenceSnapshotV1): DshLoungeFeatureV1[] {
  const features: DshLoungeFeatureV1[] = [];
  const seen = new Set<string>();
  const push = (feature: DshLoungeFeatureV1) => {
    if (seen.has(feature.id) || features.length >= 50) return;
    seen.add(feature.id);
    features.push({
      ...feature,
      title: cleanText(feature.title, 180) || feature.id,
      ...(feature.detail ? { detail: cleanText(feature.detail, 300) } : {}),
    });
  };
  for (const creator of snapshot.liveCreators) {
    const login = cleanLogin(creator.twitchLogin);
    if (!login || isDshSystemOwnedTwitchLogin(login)) continue;
    const detail = [creator.title, creator.gameName ? `Playing ${creator.gameName}` : "", creator.viewerCount !== undefined ? `${creator.viewerCount} viewers` : ""]
      .filter(Boolean).join(" · ");
    push({
      kind: creator.group === "Partners" ? "partner" : "creator",
      id: `live:${login}`,
      title: `${cleanText(creator.displayName, 100) || login} is LIVE`,
      ...(detail ? { detail } : {}),
      url: `https://twitch.tv/${login}`,
    });
  }
  for (const shoutout of snapshot.shoutouts) {
    const login = cleanLogin(shoutout.twitchLogin);
    if (!login || isDshSystemOwnedTwitchLogin(login)) continue;
    push({
      kind: "creator",
      id: `live:${login}`,
      title: `Shoutout: ${login}`,
      detail: `Requested by ${cleanText(shoutout.requestedBy, 100) || "the community"} — go show them some love!`,
      url: `https://twitch.tv/${login}`,
    });
  }
  const train = snapshot.raidTrainNext;
  if (train?.userId) {
    push({
      kind: "event",
      id: `raid-train:${train.date}-${String(train.hour).padStart(2, "0")}`,
      title: `Raid Train: ${cleanText(train.displayName ?? train.username ?? "next conductor", 100)}`,
      detail: `Next slot ${train.date} ${String(train.hour).padStart(2, "0")}:00 UTC${train.twitchUsername ? ` · twitch.tv/${train.twitchUsername}` : ""}`,
      ...(train.twitchUsername && cleanLogin(train.twitchUsername) ? { url: `https://twitch.tv/${cleanLogin(train.twitchUsername)}` } : {}),
    });
  }
  for (const checkin of snapshot.checkins) {
    if (checkin.group === "community") continue;
    push({
      kind: checkin.group === "partner" ? "partner" : "community",
      id: `checkin:${checkin.userId}`,
      title: `${cleanText(checkin.displayName, 100) || checkin.userId} checked in`,
      detail: checkin.group === "partner" ? "Space Mountain Partner" : checkin.group === "crew" ? "Space Mountain Crew" : "Community Mod",
      ...(checkin.twitchLogin && cleanLogin(checkin.twitchLogin) ? { url: `https://twitch.tv/${cleanLogin(checkin.twitchLogin)}` } : {}),
    });
  }
  const online = snapshot.discordOnline;
  if (online.length) {
    const names = online.slice(0, 8).map((member) => member.displayName).join(", ");
    push({
      kind: "community",
      id: "discord-online",
      title: `${online.length} Mountaineer${online.length === 1 ? "" : "s"} online in Discord`,
      detail: online.length > 8 ? `${names} +${online.length - 8} more` : names,
    });
  }
  const pileMembers = snapshot.piles.flatMap((pile) => pile.members);
  if (pileMembers.length) {
    const target = snapshot.piles.find((pile) => pile.target)?.target;
    push({
      kind: "message",
      id: "raid-pile",
      title: `Raid Pile: ${pileMembers.length} creator${pileMembers.length === 1 ? "" : "s"}`,
      detail: `${pileMembers.slice(0, 8).map((member) => `${member.isLive ? "🔴" : "⚫"} ${member.displayName}`).join(" · ")}${target ? ` — next target: ${target.displayName}` : ""} · !raidpile join`,
    });
  }
  const todaysCheckins = snapshot.checkins.length;
  if (todaysCheckins) {
    push({
      kind: "message",
      id: "checkins",
      title: `${todaysCheckins} check-in${todaysCheckins === 1 ? "" : "s"} in the Lounge`,
      detail: `${snapshot.checkins.slice(0, 8).map((checkin) => checkin.displayName).join(", ")} · !checkin to join them`,
    });
  }
  return features.sort((a, b) => FEATURE_PRIORITY[a.kind] - FEATURE_PRIORITY[b.kind] || a.title.localeCompare(b.title));
}

/** The missing writer: presence snapshot -> lounge features[]/pileIds[]. */
export function syncDshLoungePresence(
  lounge: DshLoungeStateStore,
  tenantId: string,
  snapshot: DshLoungePresenceSnapshotV1,
): { state: DshLoungeStateV1; changed: boolean } {
  const features = buildDshLoungeFeatures(snapshot);
  const pileIds = snapshot.piles.filter((pile) => pile.members.length).map((pile) => pile.id);
  const announcedTarget = snapshot.piles.find((pile) => pile.target)?.target?.displayName;
  const current = lounge.view(tenantId);
  const unchanged = JSON.stringify(current.features) === JSON.stringify(features)
    && JSON.stringify(current.pileIds) === JSON.stringify(pileIds)
    && (current.announcedTarget ?? undefined) === announcedTarget;
  if (unchanged) return { state: current, changed: false };
  const state = lounge.update(tenantId, { features, pileIds, announcedTarget });
  return { state, changed: true };
}

export interface DshLoungePresenceServiceOptionsV1 {
  databasePath: string;
  tenantId?: string;
  discordBotToken?: string;
  discordGuildId?: string;
  /** Bearer credential for the HTTP command lane (DSH_SERVICE_SECRET). */
  serviceCredential?: string;
  /** False when lounge state lives in the async Turso read model: commands
   * and presence still record, but this service must not write sqlite state
   * the overlay is not reading. */
  writerEnabled?: boolean;
  syncIntervalMs?: number;
  fetchImpl?: typeof fetch;
  now?: () => string;
  logger?: Pick<Console, "info" | "warn">;
}

interface MinimalWebSocket {
  send(data: string): void;
  close(code?: number): void;
  addEventListener(type: string, listener: (event: any) => void): void;
}

const DISCORD_API = "https://discord.com/api/v10";
const GATEWAY_URL = "wss://gateway.discord.gg/?v=10&encoding=json";
// GUILDS | GUILD_PRESENCES | GUILD_MESSAGES | MESSAGE_CONTENT (last two privileged)
const FULL_INTENTS = 1 | 256 | 512 | 32768;
const REDUCED_INTENTS = 1 | 512;

export class DshLoungePresenceService {
  private readonly tenantId: string;
  private readonly lounge: DshLoungeStateStore;
  private readonly monitor: SqliteDshLiveMonitor;
  private readonly raidPile: DshRaidPileStore;
  private readonly raidTrain: DshRaidTrainStore;
  private readonly store: DshLoungePresenceStore;
  private readonly cache = new DshDiscordPresenceCache();
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => string;
  private readonly logger: Pick<Console, "info" | "warn">;
  private timer: ReturnType<typeof setInterval> | undefined;
  private heartbeat: ReturnType<typeof setInterval> | undefined;
  private reconnect: ReturnType<typeof setTimeout> | undefined;
  private socket: MinimalWebSocket | undefined;
  private botUserId: string | undefined;
  private gatewayReady = false;
  private reducedIntents = false;
  private reconnectDelayMs = 5_000;
  private closed = false;
  lastSyncAt: string | undefined;
  lastError: string | undefined;

  constructor(private readonly options: DshLoungePresenceServiceOptionsV1) {
    this.tenantId = options.tenantId?.trim() || "spacemountainlive";
    this.now = options.now ?? (() => new Date().toISOString());
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.logger = options.logger ?? console;
    this.lounge = new DshLoungeStateStore(options.databasePath, this.now);
    this.monitor = new SqliteDshLiveMonitor(options.databasePath);
    this.raidPile = new DshRaidPileStore(options.databasePath);
    this.raidTrain = new DshRaidTrainStore(options.databasePath, this.now);
    this.store = new DshLoungePresenceStore(options.databasePath, this.now);
  }

  start(): void {
    if (this.timer) return;
    const interval = Math.max(15_000, this.options.syncIntervalMs ?? 60_000);
    this.timer = setInterval(() => { void this.sync().catch(() => undefined); }, interval);
    this.timer.unref?.();
    void this.sync().catch(() => undefined);
    if (this.options.discordBotToken && this.options.discordGuildId) this.connectGateway();
    else this.logger.warn("[lounge-presence] Discord presence deferred: DISCORD_BOT_TOKEN/DISCORD_GUILD_ID not both configured; writer still runs from live-monitor/raid/check-in state.");
  }

  close(): void {
    this.closed = true;
    if (this.timer) clearInterval(this.timer);
    if (this.heartbeat) clearInterval(this.heartbeat);
    if (this.reconnect) clearTimeout(this.reconnect);
    try { this.socket?.close(1000); } catch { /* already gone */ }
    this.store.close(); this.raidTrain.close(); this.raidPile.close(); this.monitor.close(); this.lounge.close();
  }

  snapshot(): DshLoungePresenceSnapshotV1 {
    const nowMs = Date.parse(this.now());
    const liveByLogin = new Map<string, DshLoungeLiveCreatorV1>();
    for (const member of this.monitor.getLiveMembers(this.tenantId)) {
      const stream = this.monitor.getLiveStream(this.tenantId, member.canonicalUserId);
      const login = cleanLogin(member.twitchLogin);
      if (!login) continue;
      liveByLogin.set(login, {
        twitchLogin: login,
        displayName: stream?.displayName ?? member.displayName ?? login,
        ...(stream?.title ? { title: stream.title } : {}),
        ...(stream?.gameName ? { gameName: stream.gameName } : {}),
        ...(stream ? { viewerCount: stream.viewerCount } : {}),
        group: member.group,
      });
    }
    const discordOnline = this.cache.online();
    for (const member of discordOnline) {
      if (!member.twitchLogin || liveByLogin.has(member.twitchLogin)) continue;
      liveByLogin.set(member.twitchLogin, {
        twitchLogin: member.twitchLogin,
        displayName: member.displayName,
        ...(member.streamTitle ? { title: member.streamTitle } : {}),
      });
    }
    const piles = this.raidPile.piles(this.tenantId);
    for (const pile of piles) {
      for (const member of pile.members) {
        const stream = this.monitor.getLiveStream(this.tenantId, member.userId);
        const streaming = discordOnline.some((online) => online.twitchLogin === member.twitchLogin);
        this.raidPile.updatePresence(this.tenantId, member.userId, stream?.viewerCount ?? member.currentViewers, Boolean(stream) || streaming);
      }
    }
    const raidTrainNext = this.nextRaidTrainSlot();
    return {
      discordOnline,
      liveCreators: [...liveByLogin.values()],
      piles: this.raidPile.piles(this.tenantId),
      checkins: this.store.recentCheckins(this.tenantId, new Date(nowMs - 12 * 3_600_000).toISOString()),
      shoutouts: this.store.recentShoutouts(this.tenantId, new Date(nowMs - 6 * 3_600_000).toISOString()),
      ...(raidTrainNext ? { raidTrainNext } : {}),
    };
  }

  async sync(): Promise<{ state: DshLoungeStateV1; changed: boolean }> {
    if (this.options.writerEnabled === false) return { state: this.lounge.view(this.tenantId), changed: false };
    try {
      if (!this.gatewayReady && this.options.discordGuildId) await this.probeWidget().catch(() => 0);
      const result = syncDshLoungePresence(this.lounge, this.tenantId, this.snapshot());
      this.lastSyncAt = this.now();
      this.lastError = undefined;
      return result;
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error);
      throw error;
    }
  }

  private nextRaidTrainSlot(): DshRaidTrainSlotV1 | undefined {
    const guildId = this.options.discordGuildId;
    if (!guildId) return undefined;
    const now = new Date(this.now());
    for (const offset of [0, 1, 2]) {
      const date = new Date(now.getTime() + offset * 86_400_000).toISOString().slice(0, 10);
      for (const slot of this.raidTrain.schedule(this.tenantId, guildId, date)) {
        if (!slot.userId) continue;
        if (offset === 0 && slot.hour <= now.getUTCHours()) continue;
        return slot;
      }
    }
    return undefined;
  }

  /** Command lane entry point shared by Discord messages and HTTP callers. */
  handleCommand(actor: DshLoungeCommandActorV1, text: string): DshLoungeCommandResultV1 | undefined {
    const command = parseDshLoungeCommand(text);
    if (!command) return undefined;
    const displayName = cleanText(actor.displayName, 100) || actor.userId;
    let reply: string;
    switch (command.type) {
      case "checkin": {
        const { duplicate } = this.store.checkin(this.tenantId, {
          userId: actor.userId, displayName, group: command.group,
          ...(actor.twitchLogin ? { twitchLogin: actor.twitchLogin } : {}),
        });
        reply = duplicate
          ? `${displayName}, you're already checked in today — see you in the Lounge! 🚀`
          : `Welcome to the Lounge, ${displayName}! ${command.group === "community" ? "You're checked in." : `Checked in as ${command.group}.`} 🚀`;
        break;
      }
      case "raid-pile-join": {
        const login = actor.twitchLogin ? cleanLogin(actor.twitchLogin) : undefined;
        if (!login) { reply = `${displayName}, link your Twitch account in SpaceMountain first, then !raidpile join.`; break; }
        try {
          const result = this.raidPile.join(this.tenantId, { userId: actor.userId, twitchLogin: login, displayName });
          reply = result.duplicate
            ? `${displayName}, you're already in the Raid Pile.`
            : `${displayName} joined the Raid Pile! 🎯 ${result.piles.flatMap((pile) => pile.members).length} creators in the pile.`;
        } catch (error) {
          reply = error instanceof Error ? error.message : "Raid Pile join failed.";
        }
        break;
      }
      case "raid-pile-leave": {
        const result = this.raidPile.leave(this.tenantId, actor.userId);
        reply = result.removed ? `${displayName} left the Raid Pile.` : `${displayName}, you weren't in the Raid Pile.`;
        break;
      }
      case "raid-pile-next":
      case "raid-pile-status": {
        const piles = this.snapshot().piles;
        const pile = piles.find((entry) => entry.members.length);
        if (!pile) { reply = "The Raid Pile is empty — !raidpile join to start it. 🎯"; break; }
        let target = pile.target;
        if (command.type === "raid-pile-next" && actor.isMod) {
          target = this.raidPile.advance(this.tenantId, pile.id, "manual") ?? target;
        }
        const next = target ?? this.raidPile.next(this.tenantId, pile.id);
        reply = next
          ? `Raid Pile (${pile.members.length} creators): next target is ${next.displayName} — twitch.tv/${next.twitchLogin} 🎯`
          : `Raid Pile has ${pile.members.length} creators, but nobody is live right now.`;
        break;
      }
      case "raid-train-next": {
        const slot = this.nextRaidTrainSlot();
        reply = slot
          ? `🚂 Next Raid Train slot: ${slot.displayName ?? slot.username} at ${slot.date} ${String(slot.hour).padStart(2, "0")}:00 UTC${slot.twitchUsername ? ` — twitch.tv/${slot.twitchUsername}` : ""}`
          : "🚂 No Raid Train slots are claimed yet — sign up from the Discord schedule panel.";
        break;
      }
      case "shoutout": {
        if (isDshSystemOwnedTwitchLogin(command.twitchLogin)) { reply = "SpaceMountainLive is the Lounge itself — shout out a community creator instead! 🚀"; break; }
        this.store.requestShoutout(this.tenantId, command.twitchLogin, displayName);
        reply = `📣 Shoutout to ${command.twitchLogin}! Go show them some love: https://twitch.tv/${command.twitchLogin}`;
        break;
      }
      case "online": {
        const online = this.cache.online();
        reply = online.length
          ? `🟢 ${online.length} online in Discord: ${online.slice(0, 12).map((member) => member.displayName).join(", ")}${online.length > 12 ? ` +${online.length - 12} more` : ""}`
          : "No Discord presence is visible right now — check in with !checkin!";
        break;
      }
      case "lounge-status": {
        const snapshot = this.snapshot();
        reply = `🚀 Lounge: ${snapshot.liveCreators.length} live, ${snapshot.discordOnline.length} online in Discord, ${snapshot.piles.flatMap((pile) => pile.members).length} in the Raid Pile, ${snapshot.checkins.length} recent check-ins.`;
        break;
      }
    }
    const { state } = this.options.writerEnabled === false
      ? { state: this.lounge.view(this.tenantId) }
      : syncDshLoungePresence(this.lounge, this.tenantId, this.snapshot());
    return { handled: true, command, reply, state };
  }

  summary() {
    const snapshot = this.snapshot();
    const state = this.lounge.view(this.tenantId);
    return {
      gatewayReady: this.gatewayReady,
      reducedIntents: this.reducedIntents,
      lastSyncAt: this.lastSyncAt ?? null,
      lastError: this.lastError ?? null,
      discordOnline: snapshot.discordOnline.slice(0, 50),
      discordOnlineCount: snapshot.discordOnline.length,
      liveCreators: snapshot.liveCreators,
      checkins: snapshot.checkins,
      pileIds: state.pileIds,
      features: state.features,
    };
  }

  /** Delegate shape for the Node 1 lounge command ingress chain
   * (media lanes -> presence -> games). Chat-gateway forwards
   * !raidpile/!raidtrain/!so/!partner/!crew/!mod here; Twitch joins the
   * same lane after bot OAuth. */
  async handleIngress(command: { transport?: string; tenantId?: string; userId: string; displayName?: string; text: string; isMod?: boolean; isOwner?: boolean }): Promise<{ handled: boolean; ok: boolean; reply: string | null }> {
    const transport = command.transport === "twitch" ? "twitch" : "discord";
    const displayName = cleanText(command.displayName ?? command.userId, 100) || command.userId;
    const twitchLogin = transport === "twitch" ? cleanLogin(displayName) : undefined;
    const result = this.handleCommand({
      userId: command.userId.includes(":") ? command.userId : `${transport}:${command.userId}`,
      displayName,
      ...(twitchLogin ? { twitchLogin } : {}),
      ...(command.isMod || command.isOwner ? { isMod: true } : {}),
    }, command.text);
    return result ? { handled: true, ok: true, reply: result.reply } : { handled: false, ok: false, reply: null };
  }

  /** HTTP lane: POST command (service credential) + GET presence summary.
   * The overlay routes only the GET here; POST commands arrive through the
   * media-lane ingress delegate so media/games commands are never shadowed. */
  async handle(request: IncomingMessage, response: ServerResponse, url: URL): Promise<boolean> {
    const isCommand = url.pathname === "/api/discord-stream-hub/lounge/command" || url.pathname === "/apps/discord-stream-hub/api/lounge/command";
    const isPresence = url.pathname === "/api/discord-stream-hub/lounge/presence" || url.pathname === "/apps/discord-stream-hub/api/lounge/presence";
    if (!isCommand && !isPresence) return false;
    if (isPresence) {
      if (request.method !== "GET") { sendJson(response, 405, { error: "Use GET" }); return true; }
      sendJson(response, 200, { schemaVersion: 1, tenantId: this.tenantId, ...this.summary() });
      return true;
    }
    if (request.method !== "POST") { sendJson(response, 405, { error: "Use POST" }); return true; }
    if (!this.authorize(request)) { sendJson(response, 401, { error: "Unauthorized" }); return true; }
    try {
      const body = asRecord(await readJson(request));
      const actorRaw = asRecord(body?.actor);
      const userId = cleanText(String(actorRaw?.userId ?? body?.userId ?? ""), 200);
      const text = String(body?.text ?? "");
      if (!userId || !text) { sendJson(response, 400, { error: "actor.userId and text are required" }); return true; }
      const result = this.handleCommand({
        userId,
        displayName: cleanText(String(actorRaw?.displayName ?? body?.displayName ?? userId), 100) || userId,
        ...(actorRaw?.twitchLogin ? { twitchLogin: String(actorRaw.twitchLogin) } : {}),
        ...(actorRaw?.isMod === true || body?.isMod === true || body?.isOwner === true ? { isMod: true } : {}),
      }, text);
      if (!result) { sendJson(response, 200, { handled: false }); return true; }
      sendJson(response, 200, { handled: true, command: result.command, reply: result.reply, features: result.state.features, pileIds: result.state.pileIds });
    } catch (error) {
      sendJson(response, 400, { error: error instanceof Error ? error.message.slice(0, 300) : "Command failed" });
    }
    return true;
  }

  private authorize(request: IncomingMessage): boolean {
    const expected = this.options.serviceCredential ?? "";
    const header = String(request.headers.authorization ?? "");
    if (!expected || !header.startsWith("Bearer ")) return false;
    const supplied = header.slice(7);
    if (supplied.length !== expected.length) return false;
    return timingSafeEqual(Buffer.from(supplied), Buffer.from(expected));
  }

  /** REST presence fallback + bot identity probe (no message reads). */
  async probeWidget(): Promise<number> {
    const guildId = this.options.discordGuildId;
    if (!guildId) return 0;
    const response = await this.fetchImpl(`${DISCORD_API}/guilds/${guildId}/widget.json`, {
      headers: { accept: "application/json", ...(this.options.discordBotToken ? { authorization: `Bot ${this.options.discordBotToken}` } : {}) },
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) return 0;
    const payload = asRecord(await response.json().catch(() => undefined));
    return payload ? this.cache.applyWidget(payload) : 0;
  }

  async probeBotIdentity(): Promise<{ id: string; username?: string } | undefined> {
    if (!this.options.discordBotToken) return undefined;
    const response = await this.fetchImpl(`${DISCORD_API}/users/@me`, {
      headers: { accept: "application/json", authorization: `Bot ${this.options.discordBotToken}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) return undefined;
    const payload = asRecord(await response.json().catch(() => undefined));
    const id = snowflake(payload?.id);
    return id ? { id, ...(payload?.username ? { username: String(payload.username) } : {}) } : undefined;
  }

  private connectGateway(): void {
    if (this.closed) return;
    const WebSocketImpl = (globalThis as { WebSocket?: new (url: string) => MinimalWebSocket }).WebSocket;
    if (!WebSocketImpl) { this.logger.warn("[lounge-presence] No WebSocket implementation; Discord presence via widget fallback only."); return; }
    let sequence: number | null = null;
    const socket = new WebSocketImpl(GATEWAY_URL);
    this.socket = socket;
    socket.addEventListener("message", (event: { data?: unknown }) => {
      let payload: Record<string, unknown> | undefined;
      try { payload = asRecord(JSON.parse(String(event.data ?? ""))); } catch { return; }
      if (!payload) return;
      if (typeof payload.s === "number") sequence = payload.s;
      const data = asRecord(payload.d);
      switch (Number(payload.op)) {
        case 10: { // HELLO
          const interval = Number(data?.heartbeat_interval) || 41_250;
          if (this.heartbeat) clearInterval(this.heartbeat);
          this.heartbeat = setInterval(() => { try { socket.send(JSON.stringify({ op: 1, d: sequence })); } catch { /* closing */ } }, interval);
          this.heartbeat.unref?.();
          socket.send(JSON.stringify({
            op: 2,
            d: {
              token: this.options.discordBotToken,
              intents: this.reducedIntents ? REDUCED_INTENTS : FULL_INTENTS,
              properties: { os: "linux", browser: "spmt-dsh-lounge", device: "spmt-dsh-lounge" },
              presence: { status: "online", activities: [{ name: "the SpaceMountainLive Lounge", type: 3 }] },
            },
          }));
          break;
        }
        case 0: { // DISPATCH
          const type = String(payload.t ?? "");
          if (type === "READY") {
            this.botUserId = snowflake(asRecord(data?.user)?.id);
            this.gatewayReady = true;
            this.reconnectDelayMs = 5_000;
            this.logger.info("[lounge-presence] Discord gateway ready; presence + command lane live.");
          } else if (type === "GUILD_CREATE" && data && String(data.id ?? "") === this.options.discordGuildId) {
            this.cache.applyGuildCreate(data);
            void this.sync().catch(() => undefined);
          } else if (type === "PRESENCE_UPDATE" && data && String(data.guild_id ?? "") === this.options.discordGuildId) {
            this.cache.applyPresenceUpdate(data);
          } else if (type === "MESSAGE_CREATE" && data) {
            void this.onDiscordMessage(data).catch(() => undefined);
          }
          break;
        }
        case 7: // RECONNECT
          try { socket.close(4000); } catch { /* closing */ }
          break;
        case 9: // INVALID_SESSION
          try { socket.close(4000); } catch { /* closing */ }
          break;
        default:
          break;
      }
    });
    socket.addEventListener("close", (event: { code?: number }) => {
      this.gatewayReady = false;
      if (this.heartbeat) clearInterval(this.heartbeat);
      if (this.closed) return;
      if (Number(event.code) === 4014 && !this.reducedIntents) {
        // Privileged presence/message-content intents are not enabled for
        // this bot in the Discord developer portal. Degrade, don't die:
        // presence falls back to the guild widget, commands still arrive
        // when the bot is mentioned / in DMs, and the writer keeps running.
        this.reducedIntents = true;
        this.logger.warn("[lounge-presence] Discord privileged intents not enabled (4014); retrying reduced, presence via widget fallback.");
      }
      this.reconnect = setTimeout(() => this.connectGateway(), this.reconnectDelayMs);
      this.reconnect.unref?.();
      this.reconnectDelayMs = Math.min(60_000, this.reconnectDelayMs * 2);
    });
    socket.addEventListener("error", () => { try { socket.close(4000); } catch { /* closing */ } });
  }

  private async onDiscordMessage(data: Record<string, unknown>): Promise<void> {
    if (String(data.guild_id ?? "") !== this.options.discordGuildId) return; // guild channels only, never DMs
    const author = asRecord(data.author);
    if (!author || author.bot === true) return;
    const authorId = snowflake(author.id);
    const channelId = snowflake(data.channel_id);
    if (!authorId || !channelId || authorId === this.botUserId) return;
    const member = asRecord(data.member);
    // A streaming presence is the only Twitch link Discord itself proves;
    // raid-pile join from Discord uses it, otherwise the reply explains
    // linking in SpaceMountain (web join already resolves identity).
    const streamingLogin = this.cache.online().find((online) => online.discordUserId === authorId)?.twitchLogin;
    const result = this.handleCommand({
      userId: `discord:${authorId}`,
      displayName: cleanText(String(member?.nick ?? author.global_name ?? author.username ?? authorId), 100) || authorId,
      ...(streamingLogin ? { twitchLogin: streamingLogin } : {}),
    }, String(data.content ?? ""));
    if (!result || !this.options.discordBotToken) return;
    await this.fetchImpl(`${DISCORD_API}/channels/${channelId}/messages`, {
      method: "POST",
      headers: { authorization: `Bot ${this.options.discordBotToken}`, "content-type": "application/json" },
      body: JSON.stringify({ content: result.reply.slice(0, 1_900), allowed_mentions: { parse: [] } }),
      signal: AbortSignal.timeout(10_000),
    }).catch(() => undefined);
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
function asArray(value: unknown): unknown[] { return Array.isArray(value) ? value : []; }
function snowflake(value: unknown): string | undefined {
  const text = String(value ?? "");
  return /^\d{5,30}$/.test(text) ? text : undefined;
}
function cleanStatus(value: unknown): string {
  const status = String(value ?? "offline").toLowerCase();
  return ["online", "idle", "dnd", "offline"].includes(status) ? status : "offline";
}
function cleanText(value: string, max: number): string {
  return String(value ?? "").replace(/[\r\n\0]+/g, " ").trim().slice(0, max);
}
export function cleanLogin(value: string): string | undefined {
  const login = String(value ?? "").trim().toLowerCase().replace(/^@/, "");
  return /^[a-z0-9_]{1,25}$/.test(login) ? login : undefined;
}
function twitchLoginFromUrl(url: string): string | undefined {
  const match = /^https:\/\/(?:www\.)?twitch\.tv\/([a-z0-9_]{1,25})(?:[/?#]|$)/i.exec(url.trim());
  return match ? cleanLogin(match[1]!) : undefined;
}
async function readJson(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    size += buffer.length;
    if (size > 65_536) throw new Error("Request body is too large");
    chunks.push(buffer);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  return text ? JSON.parse(text) : undefined;
}
function sendJson(response: ServerResponse, status: number, body: unknown): void {
  const bytes = Buffer.from(JSON.stringify(body));
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": bytes.length, "cache-control": "no-store", "x-content-type-options": "nosniff" });
  response.end(bytes);
}
