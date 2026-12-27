import { parseNebulaMessage } from "./game-hub.js";
import { nebulaGuideReplies } from "./game-guide.js";
import { SpmtClient } from "@spmt/sdk";

export const NEBULA_TAG_STATE_VERSION = 1 as const;
export const NEBULA_TAG_PLAYER_JOINED = "nebula.arcade.tag.player.joined.v1";
export const NEBULA_TAG_PLAYER_LEFT = "nebula.arcade.tag.player.left.v1";
export const NEBULA_TAG_TAG_COMPLETED = "nebula.arcade.tag.completed.v1";
export const NEBULA_TAG_FREE_FOR_ALL_STARTED = "nebula.arcade.tag.free-for-all.started.v1";
export const NEBULA_TAG_PLAYER_AVAILABILITY_CHANGED = "nebula.arcade.tag.player.availability.changed.v1";
export const NEBULA_TAG_PASS_GRANTED = "nebula.arcade.tag.pass.granted.v1";
export const NEBULA_TAG_CROWN_SET = "nebula.arcade.tag.crown.set.v1";
export const NEBULA_TAG_CROWNS_CLEARED = "nebula.arcade.tag.crowns.cleared.v1";

export const NEBULA_TAG_EVENT_TYPES = [
  NEBULA_TAG_PLAYER_JOINED,
  NEBULA_TAG_PLAYER_LEFT,
  NEBULA_TAG_TAG_COMPLETED,
  NEBULA_TAG_FREE_FOR_ALL_STARTED,
  NEBULA_TAG_PLAYER_AVAILABILITY_CHANGED,
  NEBULA_TAG_PASS_GRANTED,
  NEBULA_TAG_CROWN_SET,
  NEBULA_TAG_CROWNS_CLEARED,
] as const;

export interface NebulaTagPlayerStateV1 {
  userId: string;
  username: string;
  avatarUrl?: string;
  joinedAt: string;
  lastActiveAt: string;
  score: number;
  tagsMade: number;
  timesTagged: number;
  passCount: number;
  eligible?: boolean;
  sleeping: boolean;
  offline: boolean;
  timedImmunityUntil: string | null;
  noTagbackFromUserId: string | null;
}

export interface NebulaTagHistoryEntryV1 {
  id: string;
  commandId: string;
  kind: "tag" | "pass" | "free-for-all";
  actorUserId: string;
  targetUserId: string | null;
  channelId: string;
  occurredAt: string;
  doublePoints: boolean;
  scoreAwarded: number;
}

export interface NebulaTagXpAwardV1 {
  userId: string;
  delta: number;
  reason: "nebula-arcade.tag" | "nebula-arcade.pass" | "nebula-arcade.crown";
  idempotencyKey: string;
}

export interface NebulaTagMonthlyWinnerV1 {
  userId: string;
  username: string;
  place: 1 | 2 | 3;
  monthKey: string;
  selectedAt: string;
}

export interface NebulaTagPublicEventV1 {
  type: (typeof NEBULA_TAG_EVENT_TYPES)[number];
  idempotencyKey: string;
  payload: Record<string, unknown>;
}

export type NebulaTagCommandKindV1 =
  | "join"
  | "leave"
  | "tag"
  | "pass"
  | "sleep"
  | "wake"
  | "record-activity"
  | "grant-pass"
  | "set-it"
  | "trigger-ffa"
  | "set-winner"
  | "clear-winners"
  | "reset-scores"
  | "award-points"
  | "clear-all-away"
  | "pin-tag";

interface NebulaTagCommandBaseV1 {
  schemaVersion: 1;
  tenantId: string;
  commandId: string;
  actorUserId: string;
  occurredAt: string;
  channelId: string;
  avatarUrl?: string;
  isModerator?: boolean;
}

export type NebulaTagCommandV1 =
  | (NebulaTagCommandBaseV1 & { kind: "join"; username: string })
  | (NebulaTagCommandBaseV1 & { kind: "leave" })
  | (NebulaTagCommandBaseV1 & { kind: "tag"; targetUserId: string })
  | (NebulaTagCommandBaseV1 & { kind: "pass"; targetUserId: string })
  | (NebulaTagCommandBaseV1 & { kind: "sleep"; targetUserId?: string })
  | (NebulaTagCommandBaseV1 & { kind: "wake"; targetUserId?: string })
  | (NebulaTagCommandBaseV1 & { kind: "record-activity" })
  | (NebulaTagCommandBaseV1 & { kind: "grant-pass"; targetUserId: string })
  | (NebulaTagCommandBaseV1 & { kind: "set-it"; targetUserId: string })
  | (NebulaTagCommandBaseV1 & { kind: "trigger-ffa" })
  | (NebulaTagCommandBaseV1 & { kind: "set-winner"; targetUserId: string; place: 1 | 2 | 3 })
  | (NebulaTagCommandBaseV1 & { kind: "clear-winners" })
  | (NebulaTagCommandBaseV1 & { kind: "reset-scores" })
  | (NebulaTagCommandBaseV1 & { kind: "clear-all-away" })
  | (NebulaTagCommandBaseV1 & { kind: "pin-tag"; targetUserId: string })
  | (NebulaTagCommandBaseV1 & { kind: "award-points"; targetUserId: string; amount: number });

export interface NebulaTagCommandResultV1 {
  schemaVersion: 1;
  tenantId: string;
  commandId: string;
  kind: NebulaTagCommandKindV1;
  status: "applied" | "rejected" | "duplicate";
  code: string;
  message: string;
  stateChanged: boolean;
  event?: NebulaTagPublicEventV1;
  xpAward?: NebulaTagXpAwardV1;
}

export interface NebulaTagStateV1 {
  schemaVersion: typeof NEBULA_TAG_STATE_VERSION;
  tenantId: string;
  currentItUserId: string | null;
  lastTagAt: string | null;
  players: Record<string, NebulaTagPlayerStateV1>;
  history: NebulaTagHistoryEntryV1[];
  monthlyWinners: NebulaTagMonthlyWinnerV1[];
  crownAwardKeys: string[];
  pinCounts?: Record<string, number>;
  appliedCommands: Record<string, NebulaTagCommandResultV1>;
}

export interface NebulaTagRulesV1 {
  tagSuccessPoints: number;
  taggedPenaltyPoints: number;
  immunityMs: number;
  maxPasses: number;
  passSpendLimit: number;
  passSpendWindowMs: number;
}

export interface NebulaTagRotationRulesV1 {
  rotateAfterMs: number;
  forceRandomAfterMs: number;
  freeForAllReminderMs: number;
  /** Donor: at/after this age the forced assignment is silent (no broadcast). */
  staleSilentAfterMs?: number;
  /** Donor: minimum gap before re-announcing a null/free-for-all state. */
  nullStateCooldownMs?: number;
}

export interface NebulaTagRotationPlanV1 {
  /** True when the donor schedule suppresses the announcement (stale state, 6h+). */
  silent?: boolean;
  action: "none" | "assign" | "free-for-all";
  reason: "not-due" | "no-players" | "initial-assignment" | "active-holder-timeout" | "inactive-holder-timeout" | "forced-timeout" | "free-for-all-reminder" | "no-eligible-player";
  command?: NebulaTagCommandV1;
}

export const DEFAULT_NEBULA_TAG_RULES: NebulaTagRulesV1 = {
  tagSuccessPoints: 100,
  taggedPenaltyPoints: 50,
  immunityMs: 20 * 60 * 1_000,
  maxPasses: 3,
  passSpendLimit: 3,
  passSpendWindowMs: 24 * 60 * 60 * 1_000,
};

export const DEFAULT_NEBULA_TAG_ROTATION_RULES: NebulaTagRotationRulesV1 = {
  rotateAfterMs: 40 * 60 * 1_000,
  forceRandomAfterMs: 5 * 60 * 60 * 1_000,
  freeForAllReminderMs: 60 * 60 * 1_000,
  staleSilentAfterMs: 6 * 60 * 60 * 1_000,
  nullStateCooldownMs: 30 * 60 * 1_000,
};

/** Donor periodic schedule check cadence (bot.js setInterval 240000). */
export const NEBULA_TAG_SCHEDULE_CHECK_MS = 4 * 60 * 1_000;

export type NebulaTagScheduleDecisionV1 =
  | { action: "none"; reason: "not-due" | "cooldown" | "no-players"; silent: boolean }
  | { action: "assign"; reason: "initial-assignment" | "active-holder-timeout" | "forced-timeout"; silent: boolean }
  | { action: "free-for-all"; reason: "inactive-holder-timeout" | "free-for-all-reminder" | "null-state-reminder" | "no-eligible-player"; silent: boolean };

/**
 * Pure donor schedule evaluation (GAME_COMMANDS.md auto-rotate table + bot.js
 * cooldowns): rotate an active holder after rotateAfterMs, free-for-all an
 * inactive holder, force a random assignment at forceRandomAfterMs, stay
 * silent once the state is stale, and re-announce a null/free-for-all state
 * only after the null-state cooldown. planNebulaTagRotation executes the
 * assign/free-for-all outcomes; this decides timing/announcement only.
 */
export function evaluateNebulaTagSchedule(
  stateValue: NebulaTagStateV1,
  input: { now: string; liveUserIds?: string[]; lastAnnouncedAt?: string | null; rules?: NebulaTagRotationRulesV1 },
): NebulaTagScheduleDecisionV1 {
  const state = assertNebulaTagStateV1(stateValue);
  const nowMs = Date.parse(input.now);
  if (!Number.isFinite(nowMs)) throw new Error("now must be an ISO timestamp");
  const rules = input.rules ?? DEFAULT_NEBULA_TAG_ROTATION_RULES;
  const staleSilentAfterMs = rules.staleSilentAfterMs ?? DEFAULT_NEBULA_TAG_ROTATION_RULES.staleSilentAfterMs!;
  const nullStateCooldownMs = rules.nullStateCooldownMs ?? DEFAULT_NEBULA_TAG_ROTATION_RULES.nullStateCooldownMs!;
  const players = Object.values(state.players).filter((player) => player.eligible !== false);
  if (!players.length) return { action: "none", reason: "no-players", silent: true };
  const elapsed = state.lastTagAt ? nowMs - Date.parse(state.lastTagAt) : Number.POSITIVE_INFINITY;
  const silent = elapsed >= staleSilentAfterMs;
  if (!state.currentItUserId) {
    if (!state.lastTagAt) return { action: "assign", reason: "initial-assignment", silent: false };
    const announcedMs = input.lastAnnouncedAt ? Date.parse(input.lastAnnouncedAt) : Number.NaN;
    const sinceAnnounce = Number.isFinite(announcedMs) ? nowMs - announcedMs : elapsed;
    if (sinceAnnounce < nullStateCooldownMs) return { action: "none", reason: "cooldown", silent: true };
    if (elapsed < rules.freeForAllReminderMs) return { action: "free-for-all", reason: "null-state-reminder", silent };
    return { action: "free-for-all", reason: "free-for-all-reminder", silent };
  }
  if (elapsed < rules.rotateAfterMs) return { action: "none", reason: "not-due", silent: true };
  if (elapsed >= rules.forceRandomAfterMs) return { action: "assign", reason: "forced-timeout", silent };
  const current = state.players[state.currentItUserId];
  const live = new Set(input.liveUserIds ?? []);
  const holderActive = Boolean(current) && (live.has(current!.userId) || nowMs - Date.parse(current!.lastActiveAt) < rules.rotateAfterMs);
  return holderActive
    ? { action: "assign", reason: "active-holder-timeout", silent }
    : { action: "free-for-all", reason: "inactive-holder-timeout", silent };
}

export type NebulaTagParsedCommandV1 =
  | { kind: "join" | "leave" | "status" | "score" | "rank" | "players" | "sleep" | "wake" | "toggle-away" | "rules" | "help" | "info" | "trigger-ffa" }
  | { kind: "tag" | "pass" | "grant-pass" | "set-it"; targetUsername: string };

export interface NebulaTagInboundMessageV1 {
  schemaVersion: 1;
  provider: "twitch" | "discord" | "kick" | "youtube";
  tenantId: string;
  channelId: string;
  messageId: string;
  userId: string;
  username: string;
  avatarUrl?: string;
  text: string;
  occurredAt: string;
  roles?: Array<"broadcaster" | "moderator" | "member">;
  mentions?: Array<{ token: string; userId: string; username: string }>;
}

export type NebulaTagMessagePlanV1 =
  | { kind: "ignored" }
  | { kind: "response"; code: string; message: string }
  | { kind: "rejected"; code: string; message: string }
  | { kind: "command"; command: NebulaTagCommandV1 };

function normalizeUsername(value: string): string {
  return value.trim().toLowerCase().replace(/^@+/, "");
}

function isValidIso(value: string): boolean {
  return Number.isFinite(Date.parse(value));
}

function credentialFreeHttps(value: string): string {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password) throw new Error("Nebula Arcade player avatarUrl must use credential-free HTTPS");
  return url.toString();
}

function eventFor(
  command: NebulaTagCommandV1,
  type: NebulaTagPublicEventV1["type"],
  payload: Record<string, unknown>,
): NebulaTagPublicEventV1 {
  return {
    type,
    idempotencyKey: `nebula-arcade:${command.kind}:${command.commandId}`,
    payload: {
      schemaVersion: 1,
      commandId: command.commandId,
      channelId: command.channelId,
      occurredAt: command.occurredAt,
      ...payload,
    },
  };
}

function resultFor(
  command: NebulaTagCommandV1,
  status: "applied" | "rejected",
  code: string,
  message: string,
  extras: Pick<NebulaTagCommandResultV1, "event" | "xpAward"> = {},
): NebulaTagCommandResultV1 {
  return {
    schemaVersion: 1,
    tenantId: command.tenantId,
    commandId: command.commandId,
    kind: command.kind,
    status,
    code,
    message,
    stateChanged: status === "applied",
    ...extras,
  };
}

function remember(state: NebulaTagStateV1, result: NebulaTagCommandResultV1): NebulaTagCommandResultV1 {
  state.appliedCommands[result.commandId] = structuredClone(result);
  const keys = Object.keys(state.appliedCommands);
  for (const key of keys.slice(0, Math.max(0, keys.length - 500))) delete state.appliedCommands[key];
  return result;
}

function requireModerator(command: NebulaTagCommandV1): NebulaTagCommandResultV1 | null {
  return command.isModerator
    ? null
    : resultFor(command, "rejected", "moderator-required", "A broadcaster or moderator must perform this command.");
}

function availabilityDenial(player: NebulaTagPlayerStateV1, actorUserId: string, nowMs: number): string | null {
  if (player.sleeping) return "target-sleeping";
  if (player.offline) return "target-offline";
  if (player.noTagbackFromUserId === actorUserId) return "target-no-tagback";
  const immuneUntil = player.timedImmunityUntil ? Date.parse(player.timedImmunityUntil) : 0;
  if (Number.isFinite(immuneUntil) && immuneUntil > nowMs) return "target-timed-immunity";
  return null;
}

function cloneState(state: NebulaTagStateV1): NebulaTagStateV1 {
  return structuredClone(state);
}

export function createNebulaTagState(tenantId: string): NebulaTagStateV1 {
  if (!tenantId.trim()) throw new Error("tenantId is required");
  return {
    schemaVersion: NEBULA_TAG_STATE_VERSION,
    tenantId,
    currentItUserId: null,
    lastTagAt: null,
    players: {},
    history: [],
    monthlyWinners: [],
    crownAwardKeys: [],
    appliedCommands: {},
  };
}

export function assertNebulaTagStateV1(value: unknown, tenantId?: string): NebulaTagStateV1 {
  if (!value || typeof value !== "object") throw new Error("Nebula Arcade tag game state must be an object");
  const state = value as NebulaTagStateV1;
  if (state.schemaVersion !== NEBULA_TAG_STATE_VERSION) throw new Error("Unsupported Nebula Arcade tag game state version");
  if (!state.tenantId || (tenantId && state.tenantId !== tenantId)) throw new Error("Nebula Arcade tag game tenant mismatch");
  if (!state.players || !state.history || !state.appliedCommands) throw new Error("Nebula Arcade tag game state is incomplete");
  const normalized = cloneState(state);
  normalized.monthlyWinners = Array.isArray(normalized.monthlyWinners) ? normalized.monthlyWinners : [];
  normalized.crownAwardKeys = Array.isArray(normalized.crownAwardKeys) ? normalized.crownAwardKeys : [];
  for (const player of Object.values(normalized.players)) if (player.avatarUrl) player.avatarUrl = credentialFreeHttps(player.avatarUrl);
  return normalized;
}

/** Exact donor Tag command-word aliases (bot.js, Discord chat route, GAME_COMMANDS.md).
 * Canonical words map to themselves; every other donor spelling resolves here and nowhere else. */
export const NEBULA_TAG_COMMAND_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  join: "join", leave: "leave", tag: "tag", pass: "pass", givepass: "givepass",
  status: "status", whosit: "status", score: "score", stats: "score", rank: "rank",
  players: "players", more: "more", live: "live", sleep: "sleep", wake: "wake", away: "away",
  rules: "rules", help: "help", commands: "help", info: "info",
  support: "support", ticket: "support", doctor: "support",
  mod: "mod", admin: "mod", mute: "mute", unmute: "unmute", kick: "kick",
  optout: "optout", "opt-out": "optout", pinrank: "pinrank",
  discord: "discord", twitch: "twitch", setit: "setit", "set-it": "setit", it: "setit",
  ffa: "ffa", freeforall: "ffa", "free-for-all": "ffa",
});

/** Donor namespace words that prefix a Tag action (legacy compound spelling, or `taggame`). */
export const NEBULA_TAG_NAMESPACE_WORDS: ReadonlySet<string> = new Set([["chat", "tag"].join(""), "taggame"]);

export function resolveNebulaTagCommandAlias(word: string): string | null {
  return NEBULA_TAG_COMMAND_ALIASES[String(word ?? "").trim().toLowerCase()] ?? null;
}

export function parseNebulaTagCommandText(message: string): NebulaTagParsedCommandV1 | null {
  const parsed = parseNebulaMessage(message);
  if (!parsed || (parsed.gameId && parsed.gameId !== "tag")) return null;
  if (!parsed.gameId && ["help","commands","rules"].includes(parsed.command)) return null;
  const name = resolveNebulaTagCommandAlias(parsed.command) ?? parsed.command;
  if (!name) return null;
  if (["join", "leave", "status", "score", "rank", "players", "sleep", "wake", "rules", "help", "info"].includes(name)) {
    return ["join","leave","status","score","rank","players","sleep","wake","rules","help","info"].includes(name) ? { kind: name as "join"|"leave"|"status"|"score"|"rank"|"players"|"sleep"|"wake"|"rules"|"help"|"info" } : null;
  }
  if (name === "away") return { kind: "toggle-away" };
  if (name === "tag" || name === "pass" || name === "givepass" || name === "setit") {
    const targetUsername = normalizeUsername(parsed.args[0] ?? "");
    if (!targetUsername) return null;
    return { kind: name === "givepass" ? "grant-pass" : name === "setit" ? "set-it" : name, targetUsername };
  }
  if (name === "ffa") return { kind: "trigger-ffa" };
  return null;
}

export function planNebulaTagMessage(stateValue: NebulaTagStateV1, message: NebulaTagInboundMessageV1): NebulaTagMessagePlanV1 {
  const state = assertNebulaTagStateV1(stateValue, message.tenantId);
  const mentionMap = new Map((message.mentions ?? []).map((mention) => [mention.token, `@${mention.username}`]));
  const normalizedText = message.text.split(/(\s+)/).map((part) => mentionMap.get(part) ?? part).join("");
  const parsed = parseNebulaTagCommandText(normalizedText);
  if (!parsed) return { kind: "ignored" };
  const actor = state.players[message.userId];
  const isModerator = Boolean(message.roles?.some((role) => role === "broadcaster" || role === "moderator"));
  const base = {
    schemaVersion: 1 as const,
    tenantId: message.tenantId,
    commandId: `${message.provider}:${message.messageId}`,
    actorUserId: message.userId,
    occurredAt: message.occurredAt,
    channelId: message.channelId,
    ...(message.avatarUrl ? { avatarUrl: message.avatarUrl } : {}),
    isModerator,
  };

  if (parsed.kind === "status") {
    const status = getNebulaTagStatus(state);
    return { kind: "response", code: "status", message: status.freeForAll ? `Nebula Arcade tag game is free for all with ${status.playerCount} players.` : `${status.currentItUsername} is it. ${status.playerCount} players are joined.` };
  }
  if (parsed.kind === "score") {
    return actor
      ? { kind: "response", code: "score", message: `${actor.username}: ${actor.score} points, ${actor.tagsMade} tags, ${actor.passCount} passes.` }
      : { kind: "rejected", code: "not-a-player", message: "Join Nebula Arcade tag game first with spmt join." };
  }
  if (parsed.kind === "rank") {
    const leaders = getNebulaTagLeaderboard(state).slice(0, 3);
    return { kind: "response", code: "rank", message: leaders.length ? leaders.map((player, index) => `#${index + 1} ${player.username} ${player.score}`).join(" | ") : "No Nebula Arcade tag game players yet." };
  }
  if (parsed.kind === "players") {
    const players = Object.values(state.players).filter((player) => !player.sleeping && !player.offline);
    return { kind: "response", code: "players", message: players.length ? players.map((player) => player.username).join(", ") : "No available Nebula Arcade tag game players." };
  }
  if (parsed.kind === "rules" || parsed.kind === "help" || parsed.kind === "info") {
    return { kind: "response", code: parsed.kind, message: nebulaGuideReplies(`spmt tag ${parsed.kind === "rules" ? "rules" : "help"}`,["tag"])!.join(" ") };
  }
  if (parsed.kind === "join") return { kind: "command", command: { ...base, kind: "join", username: message.username, ...(message.avatarUrl ? { avatarUrl: message.avatarUrl } : {}) } };
  if (parsed.kind === "leave") return { kind: "command", command: { ...base, kind: "leave" } };
  if (parsed.kind === "sleep" || parsed.kind === "wake") return { kind: "command", command: { ...base, kind: parsed.kind } };
  if (parsed.kind === "toggle-away") return { kind: "command", command: { ...base, kind: actor?.sleeping || actor?.offline ? "wake" : "sleep" } };
  if (parsed.kind === "trigger-ffa") return { kind: "command", command: { ...base, kind: "trigger-ffa" } };
  if (parsed.kind !== "tag" && parsed.kind !== "pass" && parsed.kind !== "grant-pass" && parsed.kind !== "set-it") return { kind: "ignored" };

  const target = resolveNebulaTagTarget(state, parsed.targetUsername);
  if (target.kind !== "found") return { kind: "rejected", code: target.kind === "ambiguous" ? "target-ambiguous" : "target-not-a-player", message: target.kind === "ambiguous" ? `More than one player matches ${parsed.targetUsername}.` : `${parsed.targetUsername} is not in Nebula Arcade tag game.` };
  if (parsed.kind === "grant-pass") return { kind: "command", command: { ...base, kind: "grant-pass", targetUserId: target.userId } };
  if (parsed.kind === "set-it") return { kind: "command", command: { ...base, kind: "set-it", targetUserId: target.userId } };
  return { kind: "command", command: { ...base, kind: parsed.kind, targetUserId: target.userId } };
}

export function resolveNebulaTagTarget(state: NebulaTagStateV1, rawTarget: string): { kind: "found"; userId: string } | { kind: "ambiguous" | "not-found" } {
  const target = normalizeUsername(rawTarget);
  const players = Object.values(state.players).filter(player=>player.eligible!==false);
  const exact = players.find((player) => normalizeUsername(player.username) === target);
  if (exact) return { kind: "found", userId: exact.userId };
  const compactTarget = target.replaceAll("_", "");
  const compact = players.filter((player) => normalizeUsername(player.username).replaceAll("_", "") === compactTarget);
  if (compact.length === 1) return { kind: "found", userId: compact[0]!.userId };
  if (target.length >= 4) {
    const prefix = players.filter((player) => normalizeUsername(player.username).startsWith(target));
    if (prefix.length === 1) return { kind: "found", userId: prefix[0]!.userId };
    if (prefix.length > 1) return { kind: "ambiguous" };
  }
  return { kind: "not-found" };
}

export function planNebulaTagRotation(
  stateValue: NebulaTagStateV1,
  input: { now: string; channelId: string; liveUserIds?: string[]; random?: () => number; rules?: NebulaTagRotationRulesV1 },
): NebulaTagRotationPlanV1 {
  const state = assertNebulaTagStateV1(stateValue);
  const nowMs = Date.parse(input.now);
  if (!Number.isFinite(nowMs)) throw new Error("now must be an ISO timestamp");
  const rules = input.rules ?? DEFAULT_NEBULA_TAG_ROTATION_RULES;
  if (rules.rotateAfterMs < 1 || rules.forceRandomAfterMs < rules.rotateAfterMs || rules.freeForAllReminderMs < 1) throw new Error("rotation rules are invalid");
  const players = Object.values(state.players).filter(player=>player.eligible!==false);
  if (!players.length) return { action: "none", reason: "no-players" };
  const elapsed = state.lastTagAt ? nowMs - Date.parse(state.lastTagAt) : Number.POSITIVE_INFINITY;
  const dueAfterMs = state.currentItUserId ? rules.rotateAfterMs : rules.freeForAllReminderMs;
  if (state.lastTagAt && elapsed < dueAfterMs) return { action: "none", reason: "not-due" };
  const live = new Set(input.liveUserIds ?? []);
  const current = state.currentItUserId ? state.players[state.currentItUserId] : undefined;
  const eligible = players.filter((player) => player.userId !== current?.userId && !player.sleeping && !player.offline);
  const liveEligible = eligible.filter((player) => live.has(player.userId));
  const holderRecentlyActive = current ? nowMs - Date.parse(current.lastActiveAt) < rules.rotateAfterMs : false;
  const holderActive = current ? live.has(current.userId) || holderRecentlyActive : false;
  const forced = Boolean(current) && elapsed >= rules.forceRandomAfterMs;
  const pool = liveEligible.length ? liveEligible : eligible;
  const commandBase = {
    schemaVersion: 1 as const,
    tenantId: state.tenantId,
    commandId: `rotation:${state.lastTagAt ?? "initial"}`,
    actorUserId: "system:nebula-arcade-tag-rotation",
    occurredAt: input.now,
    channelId: input.channelId,
    isModerator: true,
  };
  if (!current && !state.lastTagAt && pool.length) {
    const target = chooseRotationPlayer(pool, input.random);
    return { action: "assign", reason: "initial-assignment", command: { ...commandBase, kind: "set-it", targetUserId: target.userId } };
  }
  if (!current && state.lastTagAt) {
    return { action: "free-for-all", reason: "free-for-all-reminder", command: { ...commandBase, kind: "trigger-ffa" } };
  }
  const silent = elapsed >= (rules.staleSilentAfterMs ?? DEFAULT_NEBULA_TAG_ROTATION_RULES.staleSilentAfterMs!);
  if ((forced || holderActive) && pool.length) {
    const target = chooseRotationPlayer(pool, input.random);
    return { action: "assign", reason: forced ? "forced-timeout" : "active-holder-timeout", silent, command: { ...commandBase, kind: "set-it", targetUserId: target.userId } };
  }
  return { action: "free-for-all", reason: pool.length ? "inactive-holder-timeout" : "no-eligible-player", silent, command: { ...commandBase, kind: "trigger-ffa" } };
}

function chooseRotationPlayer(players: NebulaTagPlayerStateV1[], random: (() => number) | undefined): NebulaTagPlayerStateV1 {
  const ordered = [...players].sort((left, right) => left.userId.localeCompare(right.userId));
  const raw = random ? random() : Math.random();
  return ordered[Math.max(0, Math.min(ordered.length - 1, Math.floor(raw * ordered.length)))]!;
}

export function executeNebulaTagCommand(
  inputState: NebulaTagStateV1,
  command: NebulaTagCommandV1,
  rules: NebulaTagRulesV1 = DEFAULT_NEBULA_TAG_RULES,
): { state: NebulaTagStateV1; result: NebulaTagCommandResultV1 } {
  const state = assertNebulaTagStateV1(inputState, command.tenantId);
  const prior = state.appliedCommands[command.commandId];
  if (prior) return { state, result: { ...structuredClone(prior), status: "duplicate", stateChanged: false } };
  if (!command.commandId.trim()) throw new Error("commandId is required");
  if (!isValidIso(command.occurredAt)) throw new Error("occurredAt must be an ISO timestamp");

  const nowMs = Date.parse(command.occurredAt);
  const actor = state.players[command.actorUserId];
  const targetId='targetUserId' in command?command.targetUserId:undefined;
  if(actor?.eligible===false || (targetId&&state.players[targetId]?.eligible===false))return{state,result:remember(state,resultFor(command,"rejected","player-ineligible","This player is excluded from Nebula Arcade."))};
  if(command.kind==="pin-tag"){
    if(!command.isModerator)return{state,result:remember(state,resultFor(command,"rejected","moderator-required","Only moderators can record Pin tags."))};
    if(!state.players[command.targetUserId])throw new Error("Target is not a player");
    state.pinCounts??={};state.pinCounts[command.targetUserId]=(state.pinCounts[command.targetUserId]??0)+1;
    return{state,result:remember(state,resultFor(command,"applied","pin-tag",`Pin tag recorded: ${state.pinCounts[command.targetUserId]}.`))};
  }
  if(command.kind==="reset-scores"||command.kind==="clear-all-away"||command.kind==="award-points"){
    if(!command.isModerator)return{state,result:remember(state,resultFor(command,"rejected","moderator-required","Only moderators can change Tag administration."))};
    if(command.kind==="award-points"){if(!Number.isSafeInteger(command.amount)||Math.abs(command.amount)>100000)throw new Error("Points must be an integer between -100000 and 100000.");const target=state.players[command.targetUserId];if(!target)throw new Error("Target is not a player");target.score+=command.amount;}
    else for(const player of Object.values(state.players)){if(command.kind==="reset-scores"){player.score=0;player.tagsMade=0;player.timesTagged=0;}else if(player.eligible!==false){player.sleeping=false;player.offline=false;}}
    return{state,result:remember(state,resultFor(command,"applied",command.kind,"Tag administration saved.",{event:eventFor(command,NEBULA_TAG_PLAYER_AVAILABILITY_CHANGED,{action:command.kind})}))};
  }
  if (actor && command.avatarUrl) actor.avatarUrl = credentialFreeHttps(command.avatarUrl);

  if (command.kind === "join") {
    if (actor) {
      const result = remember(state, resultFor(command, "rejected", "already-joined", "You are already in Nebula Arcade tag game."));
      return { state, result };
    }
    const username = normalizeUsername(command.username);
    if (!username) throw new Error("username is required");
    state.players[command.actorUserId] = {
      userId: command.actorUserId,
      username,
      ...(command.avatarUrl ? { avatarUrl: credentialFreeHttps(command.avatarUrl) } : {}),
      joinedAt: command.occurredAt,
      lastActiveAt: command.occurredAt,
      score: 0,
      tagsMade: 0,
      timesTagged: 0,
      passCount: 0,
      sleeping: false,
      offline: false,
      timedImmunityUntil: null,
      noTagbackFromUserId: null,
    };
    if (!state.currentItUserId) {
      state.currentItUserId = command.actorUserId;
      state.lastTagAt = command.occurredAt;
    }
    const result = remember(state, resultFor(command, "applied", "joined", `${username} joined Nebula Arcade tag game.`, {
      event: eventFor(command, NEBULA_TAG_PLAYER_JOINED, { userId: command.actorUserId, username }),
    }));
    return { state, result };
  }

  const moderatorMayActWithoutMembership = Boolean(command.isModerator) && (
    command.kind === "grant-pass" ||
    command.kind === "set-it" ||
    command.kind === "trigger-ffa" ||
    command.kind === "set-winner" ||
    command.kind === "clear-winners" ||
    ((command.kind === "sleep" || command.kind === "wake") && command.targetUserId !== undefined)
  );
  if (!actor && !moderatorMayActWithoutMembership) {
    const result = remember(state, resultFor(command, "rejected", "not-a-player", "Join Nebula Arcade tag game first with spmt join."));
    return { state, result };
  }
  const memberActor = actor as NebulaTagPlayerStateV1;

  if (command.kind === "record-activity") {
    memberActor.lastActiveAt = command.occurredAt;
    memberActor.sleeping = false;
    memberActor.offline = false;
    const result = remember(state, resultFor(command, "applied", "activity-recorded", "Player activity recorded."));
    return { state, result };
  }

  if (command.kind === "leave") {
    const wasIt = state.currentItUserId === command.actorUserId;
    delete state.players[command.actorUserId];
    if (wasIt) {
      state.currentItUserId = null;
      state.lastTagAt = command.occurredAt;
      state.history.push({
        id: `nebula-arcade-tag-history:${command.commandId}`,
        commandId: command.commandId,
        kind: "free-for-all",
        actorUserId: command.actorUserId,
        targetUserId: null,
        channelId: command.channelId,
        occurredAt: command.occurredAt,
        doublePoints: true,
        scoreAwarded: 0,
      });
    }
    const result = remember(state, resultFor(command, "applied", wasIt ? "left-free-for-all" : "left", `${memberActor.username} left Nebula Arcade tag game.`, {
      event: eventFor(command, NEBULA_TAG_PLAYER_LEFT, { userId: command.actorUserId, username: memberActor.username, freeForAll: wasIt }),
    }));
    return { state, result };
  }

  if (command.kind === "sleep" || command.kind === "wake") {
    const targetUserId = command.targetUserId ?? command.actorUserId;
    if (targetUserId !== command.actorUserId && !command.isModerator) {
      const result = remember(state, resultFor(command, "rejected", "moderator-required", "Only a moderator can change another player's availability."));
      return { state, result };
    }
    const target = state.players[targetUserId];
    if (!target) {
      const result = remember(state, resultFor(command, "rejected", "target-not-a-player", "The target is not in Nebula Arcade tag game."));
      return { state, result };
    }
    target.sleeping = command.kind === "sleep";
    if (command.kind === "wake") target.offline = false;
    const result = remember(state, resultFor(command, "applied", command.kind === "sleep" ? "sleeping" : "awake", `${target.username} is now ${command.kind === "sleep" ? "sleeping" : "awake"}.`, {
      event: eventFor(command, NEBULA_TAG_PLAYER_AVAILABILITY_CHANGED, { userId: targetUserId, sleeping: target.sleeping, offline: target.offline }),
    }));
    return { state, result };
  }

  if (command.kind === "grant-pass") {
    const denied = requireModerator(command);
    if (denied) {
      const result = remember(state, denied);
      return { state, result };
    }
    const target = state.players[command.targetUserId];
    if (!target) {
      const result = remember(state, resultFor(command, "rejected", "target-not-a-player", "The target is not in Nebula Arcade tag game."));
      return { state, result };
    }
    if (target.passCount >= rules.maxPasses) {
      const result = remember(state, resultFor(command, "rejected", "pass-wallet-full", `${target.username} already has the maximum number of passes.`));
      return { state, result };
    }
    target.passCount += 1;
    const result = remember(state, resultFor(command, "applied", "pass-granted", `${target.username} received a Nebula Arcade tag game pass.`, {
      event: eventFor(command, NEBULA_TAG_PASS_GRANTED, { userId: target.userId, username: target.username, passCount: target.passCount }),
    }));
    return { state, result };
  }

  if (command.kind === "set-winner" || command.kind === "clear-winners") {
    const denied = requireModerator(command);
    if (denied) {
      const result = remember(state, denied);
      return { state, result };
    }
    if (command.kind === "clear-winners") {
      state.monthlyWinners = [];
      const result = remember(state, resultFor(command, "applied", "crowns-cleared", "The displayed Nebula Arcade tag game crowns were cleared.", {
        event: eventFor(command, NEBULA_TAG_CROWNS_CLEARED, {}),
      }));
      return { state, result };
    }
    if (![1, 2, 3].includes(command.place)) throw new Error("place must be 1, 2, or 3");
    const target = state.players[command.targetUserId];
    if (!target) {
      const result = remember(state, resultFor(command, "rejected", "target-not-a-player", "The target is not in Nebula Arcade tag game."));
      return { state, result };
    }
    const monthKey = crownMonthKey(new Date(command.occurredAt));
    const awardKey = crownAwardKey(target.userId, command.place, monthKey);
    const alreadyAwarded = state.crownAwardKeys.includes(awardKey);
    state.monthlyWinners = state.monthlyWinners
      .filter((winner) => winner.place !== command.place && winner.userId !== target.userId)
      .concat({
        userId: target.userId,
        username: target.username,
        place: command.place,
        monthKey,
        selectedAt: command.occurredAt,
      })
      .sort((left, right) => left.place - right.place);
    if (!alreadyAwarded) state.crownAwardKeys.push(awardKey);
    const reward = crownXpReward(command.place);
    const result = remember(state, resultFor(command, "applied", alreadyAwarded ? "winner-updated" : "winner-crowned", `${target.username} is the #${command.place} Nebula Arcade tag game winner for ${monthKey}.`, {
      event: eventFor(command, NEBULA_TAG_CROWN_SET, {
        userId: target.userId,
        username: target.username,
        place: command.place,
        monthKey,
        xpAward: reward,
        alreadyAwarded,
      }),
      ...(!alreadyAwarded ? {
        xpAward: {
          userId: target.userId,
          delta: reward,
          reason: "nebula-arcade.crown",
          idempotencyKey: awardKey,
        },
      } : {}),
    }));
    return { state, result };
  }

  if (command.kind === "set-it" || command.kind === "trigger-ffa") {
    const denied = requireModerator(command);
    if (denied) {
      const result = remember(state, denied);
      return { state, result };
    }
    if (command.kind === "set-it") {
      const target = state.players[command.targetUserId];
      if (!target) {
        const result = remember(state, resultFor(command, "rejected", "target-not-a-player", "The target is not in Nebula Arcade tag game."));
        return { state, result };
      }
      state.currentItUserId = target.userId;
      state.lastTagAt = command.occurredAt;
      target.sleeping = false;
      target.offline = false;
      target.timedImmunityUntil = null;
      target.noTagbackFromUserId = null;
      const result = remember(state, resultFor(command, "applied", "it-assigned", `${target.username} is now it.`, {
        event: eventFor(command, NEBULA_TAG_PLAYER_AVAILABILITY_CHANGED, { userId: target.userId, isIt: true }),
      }));
      return { state, result };
    }
    state.currentItUserId = null;
    state.lastTagAt = command.occurredAt;
    state.history.push({
      id: `nebula-arcade-tag-history:${command.commandId}`,
      commandId: command.commandId,
      kind: "free-for-all",
      actorUserId: command.actorUserId,
      targetUserId: null,
      channelId: command.channelId,
      occurredAt: command.occurredAt,
      doublePoints: true,
      scoreAwarded: 0,
    });
    const result = remember(state, resultFor(command, "applied", "free-for-all", "Nebula Arcade tag game is now free for all.", {
      event: eventFor(command, NEBULA_TAG_FREE_FOR_ALL_STARTED, { actorUserId: command.actorUserId }),
    }));
    return { state, result };
  }

  if (command.kind !== "tag" && command.kind !== "pass") {
    const exhaustive: never = command;
    throw new Error(`Unsupported Nebula Arcade tag game command: ${JSON.stringify(exhaustive)}`);
  }

  const target = state.players[command.targetUserId];
  if (!target) {
    const result = remember(state, resultFor(command, "rejected", "target-not-a-player", "The target is not in Nebula Arcade tag game."));
    return { state, result };
  }
  if (target.userId === memberActor.userId) {
    const result = remember(state, resultFor(command, "rejected", "cannot-tag-self", "You cannot tag yourself."));
    return { state, result };
  }
  const usingPass = command.kind === "pass";
  if (!usingPass && state.currentItUserId && state.currentItUserId !== memberActor.userId) {
    const itName = state.players[state.currentItUserId]?.username ?? state.currentItUserId;
    const result = remember(state, resultFor(command, "rejected", "not-it", `${itName} is it.`));
    return { state, result };
  }
  if (usingPass) {
    if (memberActor.passCount <= 0) {
      const result = remember(state, resultFor(command, "rejected", "no-pass", "You do not have a Nebula Arcade tag game pass."));
      return { state, result };
    }
    const cutoff = nowMs - rules.passSpendWindowMs;
    const recentPasses = state.history.filter((entry) => entry.kind === "pass" && entry.actorUserId === memberActor.userId && Date.parse(entry.occurredAt) > cutoff && Date.parse(entry.occurredAt) <= nowMs).length;
    if (recentPasses >= rules.passSpendLimit) {
      const result = remember(state, resultFor(command, "rejected", "pass-spend-limit", "You already used the maximum number of passes in the last 24 hours."));
      return { state, result };
    }
  }
  const immunityCode = availabilityDenial(target, memberActor.userId, nowMs);
  if (immunityCode) {
    const result = remember(state, resultFor(command, "rejected", immunityCode, `${target.username} is currently immune.`));
    return { state, result };
  }

  const doublePoints = usingPass || state.currentItUserId === null;
  const scoreAwarded = rules.tagSuccessPoints * (doublePoints ? 2 : 1);
  if (usingPass) memberActor.passCount -= 1;
  memberActor.score += scoreAwarded;
  memberActor.tagsMade += 1;
  memberActor.lastActiveAt = command.occurredAt;
  memberActor.timedImmunityUntil = new Date(nowMs + rules.immunityMs).toISOString();
  memberActor.noTagbackFromUserId = null;
  target.score -= rules.taggedPenaltyPoints;
  target.timesTagged += 1;
  target.lastActiveAt = command.occurredAt;
  target.noTagbackFromUserId = memberActor.userId;
  state.currentItUserId = target.userId;
  state.lastTagAt = command.occurredAt;
  const history: NebulaTagHistoryEntryV1 = {
    id: `nebula-arcade-tag-history:${command.commandId}`,
    commandId: command.commandId,
    kind: usingPass ? "pass" : "tag",
    actorUserId: memberActor.userId,
    targetUserId: target.userId,
    channelId: command.channelId,
    occurredAt: command.occurredAt,
    doublePoints,
    scoreAwarded,
  };
  state.history.push(history);
  const idempotencyKey = `nebula-arcade:${command.kind}:${command.commandId}`;
  const result = remember(state, resultFor(command, "applied", usingPass ? "pass-completed" : "tag-completed", `${memberActor.username} tagged ${target.username}${doublePoints ? " for double points" : ""}.`, {
    event: eventFor(command, NEBULA_TAG_TAG_COMPLETED, {
      historyId: history.id,
      actorUserId: memberActor.userId,
      actorUsername: memberActor.username,
      targetUserId: target.userId,
      targetUsername: target.username,
      doublePoints,
      passUsed: usingPass,
      scoreAwarded,
    }),
    xpAward: {
      userId: memberActor.userId,
      delta: scoreAwarded,
      reason: usingPass ? "nebula-arcade.pass" : "nebula-arcade.tag",
      idempotencyKey,
    },
  }));
  return { state, result };
}

export function getNebulaTagStatus(state: NebulaTagStateV1): { freeForAll: boolean; currentItUserId: string | null; currentItUsername: string | null; playerCount: number } {
  const current = state.currentItUserId ? state.players[state.currentItUserId] : undefined;
  return {
    freeForAll: !current,
    currentItUserId: current?.userId ?? null,
    currentItUsername: current?.username ?? null,
    playerCount: Object.keys(state.players).length,
  };
}

export function getNebulaTagLeaderboard(state: NebulaTagStateV1): NebulaTagPlayerStateV1[] {
  return Object.values(state.players)
    .map((player) => structuredClone(player))
    .sort((left, right) => right.score - left.score || right.tagsMade - left.tagsMade || left.username.localeCompare(right.username));
}

/** Donor provider-event pass rewards (bot.js EventSub/TMI handlers): one pass
 * per qualifying support event, wallet cap enforced by grant-pass itself. */
export const NEBULA_TAG_CHEER_PASS_MIN_BITS = 100;
export const NEBULA_TAG_RAID_REWARD_DEDUPE_MS = 2 * 60 * 1_000;

export type NebulaTagProviderRewardKindV1 = "follow" | "subscription" | "resub" | "gift-subscriptions" | "cheer" | "raid";

export interface NebulaTagProviderRewardInputV1 {
  kind: string;
  /** Bits for cheer, gifted count for gift-subscriptions, viewers for raid. */
  amount?: number;
  channelId: string;
  userId: string;
  /** Raid only: donor requires the raider to have been live recently. */
  recentlyLive?: boolean;
  /** Gifted subscription notices are covered by the gifter event, not the recipient. */
  isGift?: boolean;
  occurredAt: string;
  /** Last reward time for the same dedupeKey, when the caller tracks it. */
  lastRewardAt?: string | null;
}

export interface NebulaTagProviderRewardDecisionV1 {
  grantPass: boolean;
  kind: NebulaTagProviderRewardKindV1 | null;
  reason: string;
  dedupeKey: string;
}

const PROVIDER_REWARD_KINDS: Readonly<Record<string, NebulaTagProviderRewardKindV1>> = Object.freeze({
  follow: "follow",
  subscription: "subscription", subscribe: "subscription",
  resub: "resub", "subscription-message": "resub",
  "gift-subscriptions": "gift-subscriptions", gift_sub: "gift-subscriptions", submysterygift: "gift-subscriptions",
  cheer: "cheer", raid: "raid",
});

export function evaluateNebulaTagProviderReward(input: NebulaTagProviderRewardInputV1): NebulaTagProviderRewardDecisionV1 {
  const kind = PROVIDER_REWARD_KINDS[String(input.kind ?? "").trim().toLowerCase()] ?? null;
  const channel = String(input.channelId ?? "").trim().toLowerCase().replace(/^#/, "");
  const dedupeKey = `nebula-tag-provider-reward:${kind ?? "unknown"}:${channel}:${String(input.userId ?? "").trim().toLowerCase()}`;
  const deny = (reason: string): NebulaTagProviderRewardDecisionV1 => ({ grantPass: false, kind, reason, dedupeKey });
  if (!kind) return deny("unsupported-event");
  if (!channel || !String(input.userId ?? "").trim()) return deny("missing-identity");
  if (kind === "subscription" && input.isGift) return deny("gift-recipient-covered-by-gifter");
  if (kind === "cheer" && !(Number(input.amount) >= NEBULA_TAG_CHEER_PASS_MIN_BITS)) return deny("cheer-below-100-bits");
  if (kind === "raid") {
    if (!input.recentlyLive) return deny("raider-not-recently-live");
    const occurredMs = Date.parse(input.occurredAt);
    const lastMs = input.lastRewardAt ? Date.parse(input.lastRewardAt) : Number.NaN;
    if (Number.isFinite(occurredMs) && Number.isFinite(lastMs) && occurredMs - lastMs <= NEBULA_TAG_RAID_REWARD_DEDUPE_MS) return deny("duplicate-raid-reward");
  }
  return { grantPass: true, kind, reason: `provider-${kind}`, dedupeKey };
}

export function crownXpReward(place: number): number {
  return place === 1 ? 500 : place === 2 ? 250 : place === 3 ? 100 : 0;
}

export function crownMonthKey(date: Date = new Date()): string {
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}`;
}

export function crownAwardKey(userId: string, place: number, monthKey: string): string {
  return `crown:${monthKey}:${place}:${userId}`;
}

export function decorateNebulaTagCrowns(text: string, winners: NebulaTagMonthlyWinnerV1[]): string {
  let output = text;
  for (const winner of winners) {
    if (winner.username.length < 3) continue;
    const pattern = winner.username
      .split(/[\s_]+/)
      .filter(Boolean)
      .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
      .join("[\\s_]*");
    const matcher = new RegExp(`(^|[^\\w@./\\uD83D\\uDC51])(@?)(${pattern})(?![\\w])`, "gi");
    output = output.replace(matcher, (match, prefix: string, at: string, name: string, offset: number, full: string) => {
      const before = full.slice(0, offset + prefix.length);
      return /👑\s*#?\d*\s*@?$/.test(before) ? match : `${prefix}👑${at}${name}`;
    });
  }
  return output;
}

export async function publishNebulaTagCommandResult(client: SpmtClient, result: NebulaTagCommandResultV1): Promise<{ eventPublished: boolean; xpAwarded: boolean }> {
  let eventPublished = false;
  let xpAwarded = false;
  if (result.event) {
    await client.publishEvent(result.tenantId, result.event.type, result.event.payload, result.event.idempotencyKey);
    eventPublished = true;
  }
  if (result.xpAward) {
    await client.awardXp(result.tenantId, result.xpAward.userId, result.xpAward.delta, result.xpAward.reason, result.xpAward.idempotencyKey);
    xpAwarded = true;
  }
  return { eventPublished, xpAwarded };
}
