import { timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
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
 * - Twitch Helix with an APP access token (client_credentials from the
 *   existing TWITCH_CLIENT_ID/TWITCH_CLIENT_SECRET): live status for
 *   community creators needs NO user OAuth — OAuth is only for
 *   chat/bot/ads. Creator logins come from the member directory,
 *   live-monitor tracked members, raid pile, check-ins/shoutouts,
 *   Discord streaming presence, and LOUNGE_CREATOR_LOGINS config.
 * - DSH live-monitor live members/streams.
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
  /** Discord username (often the same handle as their Twitch login). */
  username?: string;
  status: string;
  activityName?: string;
  /** Twitch login extracted from a Discord streaming activity URL. */
  twitchLogin?: string;
  streamTitle?: string;
}

/** How a live creator was matched to the community. MT (2026-12-17):
 * real live people are acceptable proof even when the list is not final,
 * so Discord-handle matches stay — labeled honestly, never tightened away
 * before the panels prove out. Strongest source wins per login. */
export type DshLoungeCreatorAttributionV1 =
  | "seed" | "directory" | "live-monitor" | "raid-pile" | "checkin"
  | "shoutout" | "streaming" | "discord-handle";

export interface DshLoungeLiveCreatorV1 {
  twitchLogin: string;
  attribution?: DshLoungeCreatorAttributionV1;
  displayName: string;
  title?: string;
  gameName?: string;
  viewerCount?: number;
  group?: string;
  /** Helix users profile_image_url. */
  avatarUrl?: string;
  thumbnailUrl?: string;
  startedAt?: string;
  source?: "twitch-helix" | "discord-streaming" | "live-monitor";
}

export interface DshLoungeChatMessageV1 {
  displayName: string;
  text: string;
  at: string;
  source: "discord" | "twitch";
}

/** Honest ChatTag numbers: live = live community creators right now.
 * players = real ChatTag/Nebula players when a tag-state provider is
 * wired; until then it is Discord-online Mountaineers, labeled via
 * playersSource, and itName/itMinutes stay null (IT TIME shows "—")
 * instead of borrowing an unrelated game clock. Never fabricated. */
export interface DshLoungeTagStatsV1 {
  live: number;
  online: number;
  players: number;
  playersSource: "nebula-tag" | "discord-online";
  itName: string | null;
  itSince: string | null;
  itMinutes: number | null;
  itSource: "nebula-tag" | "unavailable";
}

/** Top 5 row: real SPMT XP leaderboard when reachable (points = lifetime
 * XP, source "spmt-xp"); otherwise top live creators by real viewer
 * count (source "live-viewers"). The label travels with the row so the
 * panel never calls viewers "points" or invents a balance. */
export interface DshLoungeTopCreatorV1 {
  displayName: string;
  source: "spmt-xp" | "live-viewers";
  twitchLogin?: string;
  viewerCount?: number;
  points?: number;
  spendableXp?: number;
  level?: number;
  rank?: number;
  avatarUrl?: string;
  attribution?: DshLoungeCreatorAttributionV1;
}

export interface DshLoungeXpLeaderboardRowV1 {
  userId?: string;
  displayName?: string;
  lifetimeXp?: number;
  spendableXp?: number;
  level?: number;
  rank?: number;
}

export interface DshLoungeTagStateV1 {
  itName?: string | null;
  itSince?: string | null;
  players?: number;
}

export interface DshLoungePresenceSnapshotV1 {
  discordOnline: DshDiscordPresenceMemberV1[];
  liveCreators: DshLoungeLiveCreatorV1[];
  chatFeed?: DshLoungeChatMessageV1[];
  tagStats?: DshLoungeTagStatsV1;
  top5?: DshLoungeTopCreatorV1[];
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

/** Check-ins, shoutout requests + chat ring, in the shared DSH sqlite database. */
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
        created_at TEXT NOT NULL,PRIMARY KEY(tenant_id,twitch_login)) STRICT;
      CREATE TABLE IF NOT EXISTS dsh_lounge_chat(
        id INTEGER PRIMARY KEY AUTOINCREMENT,tenant_id TEXT NOT NULL,
        display_name TEXT NOT NULL,text TEXT NOT NULL,source TEXT NOT NULL,
        at TEXT NOT NULL) STRICT;`);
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

  /** Persist one chat-ring message; prune >24h and beyond the newest 30
   * per tenant so the table can never grow past the ring it backs. */
  recordChat(tenantId: string, message: DshLoungeChatMessageV1): void {
    const since = new Date(Date.parse(message.at) - 24 * 3_600_000).toISOString();
    this.db.prepare("INSERT INTO dsh_lounge_chat(tenant_id,display_name,text,source,at) VALUES(?,?,?,?,?)")
      .run(tenantId, message.displayName, message.text, message.source, message.at);
    this.db.prepare("DELETE FROM dsh_lounge_chat WHERE at<?").run(since);
    this.db.prepare(`DELETE FROM dsh_lounge_chat WHERE tenant_id=? AND id NOT IN
      (SELECT id FROM dsh_lounge_chat WHERE tenant_id=? ORDER BY id DESC LIMIT 30)`)
      .run(tenantId, tenantId);
  }

  /** Newest <=30 messages within the window, oldest first (feed order).
   * Prunes expired rows on load so a restart also cleans up. */
  recentChat(tenantId: string, sinceIso: string, limit = 30): DshLoungeChatMessageV1[] {
    this.db.prepare("DELETE FROM dsh_lounge_chat WHERE at<?").run(sinceIso);
    const rows = this.db.prepare("SELECT display_name AS displayName,text,source,at FROM dsh_lounge_chat WHERE tenant_id=? AND at>=? ORDER BY id DESC LIMIT ?")
      .all(tenantId, sinceIso, Math.min(30, Math.max(1, limit))) as Array<Record<string, unknown>>;
    return rows.reverse().map((row) => ({
      displayName: String(row.displayName),
      text: String(row.text),
      at: String(row.at),
      source: row.source === "twitch" ? "twitch" as const : "discord" as const,
    }));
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
    const usernames = new Map<string, string>();
    for (const raw of asArray(payload.members)) {
      const member = asRecord(raw), user = asRecord(member?.user);
      const id = snowflake(user?.id);
      if (!id) continue;
      names.set(id, cleanText(String(member?.nick ?? user?.global_name ?? user?.username ?? id), 100) || id);
      const username = cleanText(String(user?.username ?? ""), 100);
      if (username) usernames.set(id, username);
    }
    for (const raw of asArray(payload.presences)) this.applyPresence(asRecord(raw), names, usernames);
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

  private applyPresence(payload: Record<string, unknown> | undefined, names: Map<string, string>, usernames: Map<string, string> = new Map()): void {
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
    const username = usernames.get(id) ?? cleanText(String(user?.username ?? ""), 100) ?? prior?.username;
    this.members.set(id, {
      discordUserId: id,
      displayName,
      ...(username ? { username } : {}),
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
    const detail = [creator.title, creator.gameName ? `Playing ${creator.gameName}` : "", creator.viewerCount !== undefined ? `${creator.viewerCount} viewers` : "", attributionLabel(creator.attribution)]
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
  /** Twitch app credentials for Helix app-token live checks (no user OAuth). */
  twitchClientId?: string;
  twitchClientSecret?: string;
  /** Extra community creator logins to poll (LOUNGE_CREATOR_LOGINS). */
  creatorLogins?: string[];
  /** Helix poll cache window; default 60s. */
  twitchCacheMs?: number;
  /** SPMT authority origin + DSH service credential for the real XP
   * leaderboard (Top 5). Defaults to SPMT_ORIGIN / DSH_WORKER_CREDENTIAL
   * already present in the Node 1 DSH web process; no new secret. */
  xpOrigin?: string;
  xpCredential?: string;
  /** XP tenant override; default resolves the real workspace tenant from
   * LOUNGE_XP_TENANT_ID or the DSH runtime config (the synthetic lounge
   * tenant "spacemountainlive" has no XP rows of its own). */
  xpTenantId?: string;
  /** Injected XP leaderboard reader (tests / alternate wiring). */
  xpLeaderboard?: (tenantId: string, limit: number) => Promise<DshLoungeXpLeaderboardRowV1[]>;
  /** Injected ChatTag/Nebula tag-state reader (tests / alternate wiring);
   * takes precedence over the Nebula poll below when it returns a value. */
  tagState?: () => DshLoungeTagStateV1 | undefined;
  /** Nebula origin on Node 2 for GET /v1/nebula-arcade/tag/state.
   * Defaults like lounge-games: NEBULA_ARCADE_ORIGIN /
   * APOLLO_NODE2_ORIGIN / the Node 2 Hostless app. "" disables polling. */
  nebulaOrigin?: string;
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
  private readonly directoryDb: DatabaseSync;
  private readonly cache = new DshDiscordPresenceCache();
  private readonly chatRing: DshLoungeChatMessageV1[] = [];
  private helixCreators: DshLoungeLiveCreatorV1[] = [];
  private helixCheckedAt: string | undefined;
  private helixError: string | undefined;
  private helixTrackedCount = 0;
  private helixInFlight: Promise<void> | undefined;
  private xpTop5: DshLoungeTopCreatorV1[] = [];
  private xpCheckedAt: string | undefined;
  private xpError: string | undefined;
  private xpInFlight: Promise<void> | undefined;
  private xpToken: { value: string; expiresAtMs: number } | undefined;
  private xpTenantResolved: string | undefined;
  private xpRowCount = 0;
  private xpStep: string | undefined;
  private xpErrorStep: string | undefined;
  private tagCache: DshLoungeTagStateV1 | undefined;
  private tagCheckedAt: string | undefined;
  private tagFetchedAt: string | undefined;
  private tagError: string | undefined;
  private tagInFlight: Promise<void> | undefined;
  private appToken: { value: string; expiresAtMs: number } | undefined;
  private readonly avatarCache = new Map<string, { url: string; expiresAtMs: number }>();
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
    this.directoryDb = new DatabaseSync(options.databasePath, { timeout: 5_000 });
    // Chat ring survives restarts/deploys: reload <=30 from the last 24h.
    try {
      const since = new Date(Date.parse(this.now()) - 24 * 3_600_000).toISOString();
      this.chatRing.push(...this.store.recentChat(this.tenantId, since, 30));
    } catch { /* chat persistence degrades to the in-memory ring */ }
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
    this.store.close(); this.raidTrain.close(); this.raidPile.close(); this.monitor.close(); this.lounge.close(); this.directoryDb.close();
  }

  snapshot(): DshLoungePresenceSnapshotV1 {
    const nowMs = Date.parse(this.now());
    const liveByLogin = new Map<string, DshLoungeLiveCreatorV1>();
    for (const creator of this.helixCreators) {
      const login = cleanLogin(creator.twitchLogin);
      if (login && !isDshSystemOwnedTwitchLogin(login)) liveByLogin.set(login, creator);
    }
    for (const member of this.monitor.getLiveMembers(this.tenantId)) {
      const stream = this.monitor.getLiveStream(this.tenantId, member.canonicalUserId);
      const login = cleanLogin(member.twitchLogin);
      if (!login) continue;
      const helix = liveByLogin.get(login);
      const title = helix?.title ?? stream?.title;
      const gameName = helix?.gameName ?? stream?.gameName;
      const viewerCount = helix?.viewerCount ?? stream?.viewerCount;
      const avatarUrl = helix?.avatarUrl ?? stream?.avatarUrl;
      const thumbnailUrl = helix?.thumbnailUrl ?? stream?.thumbnailUrl;
      const startedAt = helix?.startedAt ?? stream?.startedAt;
      liveByLogin.set(login, {
        twitchLogin: login,
        displayName: helix?.displayName ?? stream?.displayName ?? member.displayName ?? login,
        ...(title ? { title } : {}),
        ...(gameName ? { gameName } : {}),
        ...(viewerCount !== undefined ? { viewerCount } : {}),
        group: member.group,
        ...(avatarUrl ? { avatarUrl } : {}),
        ...(thumbnailUrl ? { thumbnailUrl } : {}),
        ...(startedAt ? { startedAt } : {}),
        source: helix ? "twitch-helix" : "live-monitor",
        attribution: helix?.attribution ?? "live-monitor",
      });
    }
    const discordOnline = this.cache.online();
    for (const member of discordOnline) {
      if (!member.twitchLogin || liveByLogin.has(member.twitchLogin)) continue;
      liveByLogin.set(member.twitchLogin, {
        twitchLogin: member.twitchLogin,
        displayName: member.displayName,
        ...(member.streamTitle ? { title: member.streamTitle } : {}),
        source: "discord-streaming",
        attribution: "streaming",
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
    const liveCreators = [...liveByLogin.values()]
      .sort((a, b) => (b.viewerCount ?? -1) - (a.viewerCount ?? -1) || a.displayName.localeCompare(b.displayName));
    return {
      discordOnline,
      liveCreators,
      chatFeed: [...this.chatRing],
      tagStats: this.tagStats(liveCreators.length, discordOnline.length),
      top5: this.xpTop5.length ? [...this.xpTop5] : liveCreators.slice(0, 5).map((creator) => ({
        twitchLogin: creator.twitchLogin,
        displayName: creator.displayName,
        viewerCount: creator.viewerCount ?? 0,
        source: "live-viewers" as const,
        ...(creator.avatarUrl ? { avatarUrl: creator.avatarUrl } : {}),
        ...(creator.attribution ? { attribution: creator.attribution } : {}),
      })),
      piles: this.raidPile.piles(this.tenantId),
      checkins: this.store.recentCheckins(this.tenantId, new Date(nowMs - 12 * 3_600_000).toISOString()),
      shoutouts: this.store.recentShoutouts(this.tenantId, new Date(nowMs - 6 * 3_600_000).toISOString()),
      ...(raidTrainNext ? { raidTrainNext } : {}),
    };
  }

  async sync(): Promise<{ state: DshLoungeStateV1; changed: boolean }> {
    await Promise.all([
      this.refreshTwitchLive().catch(() => undefined),
      this.refreshXpTop5().catch(() => undefined),
      this.refreshTagState().catch(() => undefined),
    ]);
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


  /** Ring buffer of real community chat (Discord MESSAGE_CREATE today,
   * Twitch chat joins the same lane after bot OAuth). */
  recordChatMessage(displayName: string, text: string, source: "discord" | "twitch" = "discord"): void {
    const clean = cleanText(String(text ?? ""), 280);
    if (!clean) return;
    const name = cleanText(displayName, 100) || "Mountaineer";
    // The same Discord message can arrive via gateway AND chat-gateway
    // ingress; one copy in the feed is enough.
    const nowMs = Date.parse(this.now());
    const duplicate = this.chatRing.some((entry) => entry.displayName === name && entry.text === clean
      && Math.abs(nowMs - Date.parse(entry.at)) < 15_000);
    if (duplicate) return;
    const message: DshLoungeChatMessageV1 = { displayName: name, text: clean, at: this.now(), source };
    this.chatRing.push(message);
    if (this.chatRing.length > 30) this.chatRing.splice(0, this.chatRing.length - 30);
    try { this.store.recordChat(this.tenantId, message); } catch { /* ring still serves from memory */ }
  }

  private nebulaOrigin(): string {
    return String(this.options.nebulaOrigin
      ?? process.env.NEBULA_ARCADE_ORIGIN
      ?? process.env.APOLLO_NODE2_ORIGIN
      ?? "https://apollo-node-2.hostless.app").trim().replace(/\/$/, "");
  }

  /**
   * Real ChatTag state from Nebula on Node 2
   * (GET /v1/nebula-arcade/tag/state -> state.currentItUserId/players/
   * lastTagAt). 5s timeout, 60s cache window; any failure keeps the
   * last good state so a Node 2 blip never blanks IT/PLAYERS back to
   * the Discord-online relabel. Never fabricated.
   */
  async refreshTagState(force = false): Promise<DshLoungeTagStateV1 | undefined> {
    const origin = this.nebulaOrigin();
    if (!origin) return this.tagCache;
    if (!force && this.tagCheckedAt && Date.parse(this.now()) - Date.parse(this.tagCheckedAt) < 60_000) return this.tagCache;
    if (this.tagInFlight) { await this.tagInFlight.catch(() => undefined); return this.tagCache; }
    this.tagInFlight = (async () => {
      const response = await this.fetchImpl(`${origin}/v1/nebula-arcade/tag/state`, {
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(5_000),
      });
      if (!response.ok) throw new Error(`Nebula tag state ${response.status}`);
      this.tagCache = parseNebulaTagState(await response.json().catch(() => undefined));
      this.tagFetchedAt = this.now();
      this.tagError = undefined;
    })().catch((error) => {
      this.tagError = errorCause(error).slice(0, 200);
      this.logger.warn(`[lounge-presence] Nebula tag state degraded (last good kept): ${this.tagError}`);
    }).finally(() => { this.tagCheckedAt = this.now(); this.tagInFlight = undefined; });
    await this.tagInFlight;
    return this.tagCache;
  }

  /** Honest ChatTag stats: injected provider first, else the last good
   * Nebula poll, else null IT + Discord-online players (labeled). */
  private tagStats(live: number, online: number): DshLoungeTagStatsV1 {
    let tag: DshLoungeTagStateV1 | undefined;
    try { tag = this.options.tagState?.(); } catch { tag = undefined; }
    tag ??= this.tagCache;
    const itName = tag?.itName ? cleanText(tag.itName, 100) || null : null;
    const itSince = itName && tag?.itSince && Number.isFinite(Date.parse(tag.itSince)) ? tag.itSince : null;
    const players = tag && Number.isSafeInteger(tag.players) && Number(tag.players) >= 0 ? Number(tag.players) : undefined;
    return {
      live,
      online,
      players: players ?? online,
      playersSource: players !== undefined ? "nebula-tag" : "discord-online",
      itName,
      itSince,
      itMinutes: itSince ? Math.max(0, Math.floor((Date.parse(this.now()) - Date.parse(itSince)) / 60_000)) : null,
      itSource: itName ? "nebula-tag" : "unavailable",
    };
  }

  /**
   * Real Top 5 points: SPMT XP leaderboard (lifetime XP) from the Node 1
   * authority over loopback with the existing DSH service credential.
   * Cached 60s; any failure keeps the last good rows, else snapshot()
   * falls back to live creators labeled "live-viewers". Never fabricated.
   */
  async refreshXpTop5(force = false): Promise<DshLoungeTopCreatorV1[]> {
    const reader = this.options.xpLeaderboard;
    const origin = (this.options.xpOrigin ?? process.env.SPMT_ORIGIN ?? "").trim().replace(/\/$/, "");
    const credential = (this.options.xpCredential ?? process.env.DSH_WORKER_CREDENTIAL ?? "").trim();
    if (!reader && (!origin || !credential)) return this.xpTop5;
    if (!force && this.xpCheckedAt && Date.parse(this.now()) - Date.parse(this.xpCheckedAt) < 60_000) return this.xpTop5;
    if (this.xpInFlight) { await this.xpInFlight.catch(() => undefined); return this.xpTop5; }
    this.xpInFlight = (async () => {
      this.xpStep = reader ? "reader" : "service-token";
      const rows = reader ? await reader(this.xpTenant(), 5) : await this.fetchXpLeaderboard(origin, credential);
      this.xpRowCount = rows.length;
      const top = rows
        .filter((row) => Number.isFinite(row.lifetimeXp) && Number(row.lifetimeXp) > 0)
        .slice(0, 5)
        .map((row, index): DshLoungeTopCreatorV1 => ({
          displayName: cleanText(String(row.displayName ?? row.userId ?? "Mountaineer"), 100) || "Mountaineer",
          source: "spmt-xp",
          points: Math.trunc(Number(row.lifetimeXp)),
          ...(Number.isFinite(row.spendableXp) ? { spendableXp: Math.trunc(Number(row.spendableXp)) } : {}),
          ...(Number.isFinite(row.level) ? { level: Math.trunc(Number(row.level)) } : {}),
          rank: Number.isSafeInteger(row.rank) ? Number(row.rank) : index + 1,
        }));
      if (top.length) this.xpTop5 = top;
      this.xpError = undefined;
      this.xpErrorStep = undefined;
    })().catch((error) => {
      this.xpErrorStep = this.xpStep;
      this.xpError = `${this.xpStep ?? "xp"}: ${errorCause(error)}`.slice(0, 200);
      this.logger.warn(`[lounge-presence] XP leaderboard degraded: ${this.xpError}`);
    }).finally(() => { this.xpCheckedAt = this.now(); this.xpInFlight = undefined; });
    await this.xpInFlight;
    return this.xpTop5;
  }

  /** Real XP workspace tenant: explicit override, else the DSH runtime
   * config tenant matching our Discord guild (else its first tenant),
   * else the lounge tenant. Cached after first successful resolve. */
  private xpTenant(): string {
    const explicit = (this.options.xpTenantId ?? process.env.LOUNGE_XP_TENANT_ID ?? "").trim();
    if (explicit) return explicit;
    if (this.xpTenantResolved) return this.xpTenantResolved;
    try {
      const configPath = (process.env.DSH_RUNTIME_CONFIG_PATH ?? "").trim();
      if (configPath) {
        const config = asRecord(JSON.parse(readFileSync(configPath, "utf8")));
        const tenants = asArray(config?.tenants).map((raw) => asRecord(raw)).filter(Boolean) as Array<Record<string, unknown>>;
        const guildId = this.options.discordGuildId ?? process.env.DISCORD_GUILD_ID;
        const match = tenants.find((tenant) => guildId && asArray(tenant.discordGuildIds).map(String).includes(guildId)) ?? tenants[0];
        const tenantId = cleanText(String(match?.tenantId ?? ""), 180);
        if (tenantId) { this.xpTenantResolved = tenantId; return tenantId; }
      }
    } catch { /* runtime config absent/unreadable: lounge tenant fallback */ }
    return this.tenantId;
  }

  private async fetchXpLeaderboard(origin: string, credential: string): Promise<DshLoungeXpLeaderboardRowV1[]> {
    const url = new URL(origin);
    const loopback = ["127.0.0.1", "localhost", "::1"].includes(url.hostname);
    if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) throw new Error("XP origin must be HTTPS or loopback");
    const nowMs = Date.parse(this.now());
    if (!this.xpToken || this.xpToken.expiresAtMs < nowMs + 60_000) {
      this.xpStep = "service-token";
      const response = await this.fetchImpl(`${origin}/v1/auth/service-token`, {
        method: "POST",
        headers: { accept: "application/json", "content-type": "application/json" },
        body: JSON.stringify({ serviceId: "discord-stream-hub", credential }),
        // 20s: the authority journal scan on the tiny node outran 8s;
        // the incremental XP cache (authority-core) is the real fix.
        signal: AbortSignal.timeout(20_000),
      });
      if (!response.ok) throw new Error(`XP service token ${response.status}`);
      const payload = asRecord(await response.json().catch(() => undefined));
      const value = String(payload?.accessToken ?? "");
      if (!value) throw new Error("XP service token response had no accessToken");
      const expiresAt = Date.parse(String(payload?.accessExpiresAt ?? ""));
      this.xpToken = { value, expiresAtMs: Number.isFinite(expiresAt) ? expiresAt : nowMs + 10 * 60_000 };
    }
    this.xpStep = "leaderboard";
    const response = await this.fetchImpl(`${origin}/v1/xp/leaderboard?limit=5`, {
      headers: {
        accept: "application/json",
        authorization: `Bearer ${this.xpToken.value}`,
        "x-spmt-app": "discord-stream-hub",
        "x-spmt-tenant": this.xpTenant(),
      },
      signal: AbortSignal.timeout(20_000),
    });
    if (response.status === 401 || response.status === 403) this.xpToken = undefined;
    if (!response.ok) throw new Error(`XP leaderboard ${response.status}`);
    const payload = await response.json().catch(() => undefined);
    return asArray(payload).map((raw) => asRecord(raw) ?? {}) as DshLoungeXpLeaderboardRowV1[];
  }

  /** Community creator logins from every source that already exists:
   * config seed, member-directory Twitch links, live-monitor tracked
   * members, raid pile, recent check-ins/shoutouts, Discord streaming
   * presence, and Discord-handle matches. MT (2026-12-17): real live
   * people are acceptable proof even if the list is not final — handle
   * matches stay, labeled "discord-handle", instead of being tightened
   * away before the panels prove out. Strongest attribution wins. */
  creatorAttribution(): Map<string, DshLoungeCreatorAttributionV1> {
    const strength: Record<DshLoungeCreatorAttributionV1, number> = {
      seed: 7, directory: 6, "live-monitor": 5, "raid-pile": 4,
      checkin: 3, shoutout: 2, streaming: 8, "discord-handle": 1,
    };
    const logins = new Map<string, DshLoungeCreatorAttributionV1>();
    const add = (value: string | undefined, attribution: DshLoungeCreatorAttributionV1) => {
      const login = value ? cleanLogin(value) : undefined;
      // Twitch logins are 4-25 chars; one invalid user_login 400s the
      // whole Helix batch, so short handles never enter the poll.
      if (!login || login.length < 4 || isDshSystemOwnedTwitchLogin(login)) return;
      const prior = logins.get(login);
      if (!prior || strength[attribution] > strength[prior]) logins.set(login, attribution);
    };
    for (const login of this.options.creatorLogins ?? []) add(login, "seed");
    try { for (const member of this.monitor.listTrackedMembers(this.tenantId)) add(member.twitchLogin, "live-monitor"); } catch { /* table shape drift degrades */ }
    try {
      const row = this.directoryDb.prepare("SELECT body FROM dsh_member_directory WHERE tenant=?").get(this.tenantId) as { body: string | null } | undefined;
      const snapshot = row?.body ? asRecord(JSON.parse(row.body)) : undefined;
      for (const raw of asArray(snapshot?.twitch)) add(String(asRecord(raw)?.login ?? ""), "directory");
    } catch { /* directory not populated yet */ }
    try { for (const pile of this.raidPile.piles(this.tenantId)) for (const member of pile.members) add(member.twitchLogin, "raid-pile"); } catch { /* degrade */ }
    const nowMs = Date.parse(this.now());
    try { for (const checkin of this.store.recentCheckins(this.tenantId, new Date(nowMs - 30 * 86_400_000).toISOString(), 200)) add(checkin.twitchLogin, "checkin"); } catch { /* degrade */ }
    try { for (const shoutout of this.store.recentShoutouts(this.tenantId, new Date(nowMs - 7 * 86_400_000).toISOString(), 100)) add(shoutout.twitchLogin, "shoutout"); } catch { /* degrade */ }
    // The existing community list: everyone online in Discord right now.
    // A streaming activity URL is Discord-proven; username/display-name
    // candidates are handle matches — kept and labeled, per MT above.
    for (const member of this.cache.online()) {
      add(member.twitchLogin, "streaming");
      add(member.username, "discord-handle");
      for (const candidate of displayNameLoginCandidates(member.displayName)) add(candidate, "discord-handle");
    }
    return new Map([...logins.entries()].sort((a, b) => a[0].localeCompare(b[0])).slice(0, 500));
  }

  creatorLogins(): string[] {
    return [...this.creatorAttribution().keys()];
  }

  /**
   * Live creators via Twitch Helix with an APP token
   * (client_credentials) — public stream data, no user OAuth.
   * Cached 60s; any failure degrades to an empty Helix list (Discord /
   * live-monitor sources still show) and never breaks the overlay.
   */
  async refreshTwitchLive(force = false): Promise<DshLoungeLiveCreatorV1[]> {
    const clientId = this.options.twitchClientId?.trim(), clientSecret = this.options.twitchClientSecret?.trim();
    if (!clientId || !clientSecret) { this.helixCreators = []; return this.helixCreators; }
    const cacheMs = Math.max(5_000, this.options.twitchCacheMs ?? 60_000);
    if (!force && this.helixCheckedAt && Date.parse(this.now()) - Date.parse(this.helixCheckedAt) < cacheMs) return this.helixCreators;
    if (this.helixInFlight) { await this.helixInFlight.catch(() => undefined); return this.helixCreators; }
    this.helixInFlight = this.pollTwitchHelix(clientId, clientSecret)
      .catch((error) => {
        this.helixCreators = [];
        this.helixError = (error instanceof Error ? error.message : String(error)).slice(0, 200);
        this.logger.warn(`[lounge-presence] Twitch Helix live check degraded: ${this.helixError}`);
      })
      .finally(() => { this.helixCheckedAt = this.now(); this.helixInFlight = undefined; });
    await this.helixInFlight;
    return this.helixCreators;
  }

  private async pollTwitchHelix(clientId: string, clientSecret: string, retried = false): Promise<void> {
    const attribution = this.creatorAttribution();
    const logins = [...attribution.keys()];
    this.helixTrackedCount = logins.length;
    if (!logins.length) { this.helixCreators = []; this.helixError = undefined; return; }
    const token = await this.twitchAppToken(clientId, clientSecret);
    const headers = { "client-id": clientId, authorization: `Bearer ${token}`, accept: "application/json" };
    const streams: Array<Record<string, unknown>> = [];
    // One malformed user_login 400s the whole Helix batch. Community
    // candidates come from Discord handles, so bisect a rejected batch
    // and drop only the offending login instead of losing every card.
    const fetchBatch = async (batch: string[]): Promise<void> => {
      const url = new URL("https://api.twitch.tv/helix/streams");
      for (const login of batch) url.searchParams.append("user_login", login);
      const response = await this.fetchImpl(url, { headers, signal: AbortSignal.timeout(10_000) });
      if (response.status === 401 && !retried) { this.appToken = undefined; return this.pollTwitchHelix(clientId, clientSecret, true); }
      if (response.status === 400 && batch.length > 1) {
        const mid = Math.ceil(batch.length / 2);
        await fetchBatch(batch.slice(0, mid));
        await fetchBatch(batch.slice(mid));
        return;
      }
      if (response.status === 400) { this.logger.warn(`[lounge-presence] Helix rejected login ${batch[0]}; dropped from poll`); return; }
      if (!response.ok) throw new Error(`Helix streams ${response.status}`);
      const payload = asRecord(await response.json().catch(() => undefined));
      for (const raw of asArray(payload?.data)) { const row = asRecord(raw); if (row) streams.push(row); }
    };
    for (let i = 0; i < logins.length; i += 100) await fetchBatch(logins.slice(i, i + 100));
    const live = streams
      .map((row) => ({ row, login: cleanLogin(String(row.user_login ?? "")) }))
      .filter((entry): entry is { row: Record<string, unknown>; login: string } => Boolean(entry.login) && logins.includes(entry.login!));
    // Avatars for whoever is live (Helix users profile_image_url), cached 30m.
    const nowMs = Date.parse(this.now());
    const missing = live.map((entry) => entry.login).filter((login) => (this.avatarCache.get(login)?.expiresAtMs ?? 0) < nowMs);
    for (let i = 0; i < missing.length; i += 100) {
      try {
        const url = new URL("https://api.twitch.tv/helix/users");
        for (const login of missing.slice(i, i + 100)) url.searchParams.append("login", login);
        const response = await this.fetchImpl(url, { headers, signal: AbortSignal.timeout(10_000) });
        if (!response.ok) break;
        const payload = asRecord(await response.json().catch(() => undefined));
        for (const raw of asArray(payload?.data)) {
          const user = asRecord(raw), login = cleanLogin(String(user?.login ?? ""));
          const avatar = String(user?.profile_image_url ?? "");
          if (login && avatar.startsWith("https://")) this.avatarCache.set(login, { url: avatar, expiresAtMs: nowMs + 30 * 60_000 });
        }
      } catch { /* avatar is decoration; live status already proven */ }
    }
    this.helixCreators = live.map(({ row, login }) => {
      const avatarUrl = this.avatarCache.get(login)?.url;
      const thumbnail = String(row.thumbnail_url ?? "").replace("{width}", "320").replace("{height}", "180");
      return {
        twitchLogin: login,
        displayName: cleanText(String(row.user_name ?? login), 100) || login,
        ...(row.title ? { title: cleanText(String(row.title), 180) } : {}),
        ...(row.game_name ? { gameName: cleanText(String(row.game_name), 100) } : {}),
        viewerCount: Number.isSafeInteger(row.viewer_count) ? Number(row.viewer_count) : 0,
        ...(avatarUrl ? { avatarUrl } : {}),
        ...(thumbnail.startsWith("https://") ? { thumbnailUrl: thumbnail } : {}),
        ...(row.started_at ? { startedAt: String(row.started_at) } : {}),
        source: "twitch-helix" as const,
        attribution: attribution.get(login) ?? "discord-handle",
      };
    }).sort((a, b) => (b.viewerCount ?? 0) - (a.viewerCount ?? 0));
    this.helixError = undefined;
  }

  private async twitchAppToken(clientId: string, clientSecret: string): Promise<string> {
    const nowMs = Date.parse(this.now());
    if (this.appToken && this.appToken.expiresAtMs > nowMs + 60_000) return this.appToken.value;
    const response = await this.fetchImpl("https://id.twitch.tv/oauth2/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, grant_type: "client_credentials" }).toString(),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error(`Twitch app token ${response.status}`);
    const payload = asRecord(await response.json().catch(() => undefined));
    const value = String(payload?.access_token ?? "");
    if (!value) throw new Error("Twitch app token response had no access_token");
    const expiresIn = Number(payload?.expires_in) || 3600;
    this.appToken = { value, expiresAtMs: nowMs + expiresIn * 1000 };
    return value;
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
    const tagStats = snapshot.tagStats ?? this.tagStats(snapshot.liveCreators.length, snapshot.discordOnline.length);
    return {
      gatewayReady: this.gatewayReady,
      reducedIntents: this.reducedIntents,
      lastSyncAt: this.lastSyncAt ?? null,
      lastError: this.lastError ?? null,
      // No discordOnline array in the state view: 50 unused entries were
      // ~half the payload polled every 2s x 8 panels. Count only; the
      // snapshot/feature builder still uses the full list internally.
      discordOnlineCount: snapshot.discordOnline.length,
      liveCreators: snapshot.liveCreators,
      creators: snapshot.liveCreators,
      chatFeed: snapshot.chatFeed ?? [],
      tagStats,
      top5: snapshot.top5 ?? [],
      top5Source: this.xpTop5.length ? "spmt-xp" : "live-viewers",
      xpLeaderboard: {
        configured: Boolean(this.options.xpLeaderboard || ((this.options.xpOrigin ?? process.env.SPMT_ORIGIN) && (this.options.xpCredential ?? process.env.DSH_WORKER_CREDENTIAL))),
        checkedAt: this.xpCheckedAt ?? null,
        error: this.xpError ?? null,
        step: this.xpErrorStep ?? null,
        timeoutMs: 20_000,
        tenantId: this.xpTenant(),
        rows: this.xpRowCount,
      },
      tag: {
        configured: Boolean(this.options.tagState || this.nebulaOrigin()),
        checkedAt: this.tagCheckedAt ?? null,
        fetchedAt: this.tagFetchedAt ?? null,
        error: this.tagError ?? null,
        playersSource: tagStats.playersSource,
        itSource: tagStats.itSource,
      },
      twitchHelix: {
        configured: Boolean(this.options.twitchClientId && this.options.twitchClientSecret),
        checkedAt: this.helixCheckedAt ?? null,
        trackedLogins: this.helixTrackedCount,
        error: this.helixError ?? null,
      },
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
    // Transport-agnostic chat feed: Discord ingress today, Twitch chat
    // joins this exact lane after bot OAuth (source label travels with
    // the message; dedupe covers gateway+ingress double delivery).
    this.recordChatMessage(displayName, command.text, transport);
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
      const transport = body?.transport === "twitch" ? "twitch" : "discord";
      this.recordChatMessage(cleanText(String(actorRaw?.displayName ?? body?.displayName ?? userId), 100) || userId, text, transport);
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
    const chatDisplayName = cleanText(String(member?.nick ?? author.global_name ?? author.username ?? authorId), 100) || authorId;
    this.recordChatMessage(chatDisplayName, String(data.content ?? ""), "discord");
    // A streaming presence is the only Twitch link Discord itself proves;
    // raid-pile join from Discord uses it, otherwise the reply explains
    // linking in SpaceMountain (web join already resolves identity).
    const streamingLogin = this.cache.online().find((online) => online.discordUserId === authorId)?.twitchLogin;
    const result = this.handleCommand({
      userId: `discord:${authorId}`,
      displayName: chatDisplayName,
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

/** Error name + message, so a timeout reads as a timeout in diagnostics
 * (AbortSignal.timeout rejects with a bare DOMException message). */
function errorCause(error: unknown): string {
  if (error instanceof Error) return error.name && error.name !== "Error" ? `${error.name}: ${error.message}` : error.message;
  return String(error);
}

/** Nebula tag/state payload -> tag-state view. Defensive over shape
 * drift: state may nest under `state`, players may be a roster array
 * or a count, IT may carry only a user id (resolved via the roster). */
function parseNebulaTagState(payload: unknown): DshLoungeTagStateV1 {
  const root = asRecord(payload);
  const state = asRecord(root?.state) ?? root ?? {};
  const roster = asArray(state.players).map((raw) => asRecord(raw)).filter(Boolean) as Array<Record<string, unknown>>;
  const players = Array.isArray(state.players) ? roster.length
    : Number.isSafeInteger(state.players) && Number(state.players) >= 0 ? Number(state.players)
    : Number.isSafeInteger(state.playerCount) && Number(state.playerCount) >= 0 ? Number(state.playerCount)
    : undefined;
  const itId = cleanText(String(state.currentItUserId ?? state.itUserId ?? ""), 100);
  const itRow = itId ? roster.find((row) => String(row.userId ?? row.id ?? "") === itId) : undefined;
  const itName = cleanText(String(
    state.currentItDisplayName ?? state.itDisplayName ?? state.itName
    ?? itRow?.displayName ?? itRow?.username ?? itRow?.name ?? itId,
  ), 100) || null;
  const itSinceRaw = String(state.lastTagAt ?? state.itSince ?? state.currentItSince ?? "");
  return {
    itName,
    itSince: itName && Number.isFinite(Date.parse(itSinceRaw)) ? itSinceRaw : null,
    ...(players !== undefined ? { players } : {}),
  };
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
/** Candidate Twitch logins from a decorated Discord display name:
 * the longest [a-z0-9_] token (handles like Kyouya_66 / B3ARD3DDAD_91
 * survive decoration), plus the name with decoration stripped. */
export function displayNameLoginCandidates(displayName: string): string[] {
  const tokens = String(displayName ?? "").toLowerCase().match(/[a-z0-9_]{4,25}/g) ?? [];
  const stripped = String(displayName ?? "").toLowerCase().replace(/[^a-z0-9_]/g, "");
  const out = new Set<string>();
  for (const token of [...tokens].sort((a, b) => b.length - a.length).slice(0, 2)) out.add(token);
  if (stripped.length >= 4 && stripped.length <= 25) out.add(stripped);
  return [...out];
}

/** Short honest source label for creator cards. */
export function attributionLabel(attribution: DshLoungeCreatorAttributionV1 | undefined): string {
  switch (attribution) {
    case "seed": return "community seed list";
    case "directory": return "linked Twitch account";
    case "live-monitor": return "tracked community creator";
    case "raid-pile": return "Raid Pile creator";
    case "checkin": return "checked-in creator";
    case "shoutout": return "community shoutout";
    case "streaming": return "streaming in Discord";
    case "discord-handle": return "Discord handle match";
    default: return "";
  }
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
