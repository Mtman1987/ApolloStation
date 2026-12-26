import assert from "node:assert/strict";
import test from "node:test";
import {
  NEBULA_TAG_COMMAND_ALIASES,
  NEBULA_TAG_SCHEDULE_CHECK_MS,
  createNebulaTagState,
  evaluateNebulaTagProviderReward,
  evaluateNebulaTagSchedule,
  executeNebulaTagCommand,
  parseNebulaMessage,
  parseNebulaTagCommandText,
  planNebulaTagRotation,
  resolveNebulaTagCommandAlias,
} from "../apps/nebula-arcade/dist/index.js";

const TENANT = "tenant-alias";
const at = (minute) => new Date(Date.UTC(2026, 11, 26, 12, minute)).toISOString();
const command = (kind, commandId, actorUserId, minute, extra = {}) => ({
  schemaVersion: 1, tenantId: TENANT, channelId: "mtman1987", kind, commandId, actorUserId, occurredAt: at(minute), ...extra,
});

test("exact donor ChatTag alias table resolves every donor spelling", () => {
  assert.equal(resolveNebulaTagCommandAlias("whosit"), "status");
  assert.equal(resolveNebulaTagCommandAlias("stats"), "score");
  assert.equal(resolveNebulaTagCommandAlias("commands"), "help");
  assert.equal(resolveNebulaTagCommandAlias("opt-out"), "optout");
  assert.equal(resolveNebulaTagCommandAlias("doctor"), "support");
  assert.equal(resolveNebulaTagCommandAlias("ticket"), "support");
  assert.equal(resolveNebulaTagCommandAlias("admin"), "mod");
  assert.equal(resolveNebulaTagCommandAlias("set-it"), "setit");
  assert.equal(resolveNebulaTagCommandAlias("it"), "setit");
  assert.equal(resolveNebulaTagCommandAlias("free-for-all"), "ffa");
  assert.equal(resolveNebulaTagCommandAlias("freeforall"), "ffa");
  assert.equal(resolveNebulaTagCommandAlias("WHOSIT"), "status");
  assert.equal(resolveNebulaTagCommandAlias("not-a-command"), null);
  assert.equal(Object.isFrozen(NEBULA_TAG_COMMAND_ALIASES), true);
});

test("alias resolution feeds the existing Tag parser without new kinds", () => {
  assert.deepEqual(parseNebulaTagCommandText("spmt whosit"), { kind: "status" });
  assert.deepEqual(parseNebulaTagCommandText("spmt stats"), { kind: "score" });
  assert.deepEqual(parseNebulaTagCommandText("spmt tag commands"), { kind: "help" });
  assert.deepEqual(parseNebulaTagCommandText("spmt set-it @Beta"), { kind: "set-it", targetUsername: "beta" });
  assert.deepEqual(parseNebulaTagCommandText("spmt it @Beta"), { kind: "set-it", targetUsername: "beta" });
  assert.deepEqual(parseNebulaTagCommandText("spmt free-for-all"), { kind: "trigger-ffa" });
});

test("donor chattag/taggame namespaces route to Tag and default to status", () => {
  assert.deepEqual(parseNebulaMessage("spmt taggame status"), { body: "taggame status", gameId: "tag", command: "status", args: [] });
  assert.equal(parseNebulaMessage("spmt chattag").command, "status");
  assert.equal(parseNebulaMessage("spmt taggame").command, "status");
  assert.equal(parseNebulaMessage("spmt taggame opt-out").command, "opt-out");
  assert.equal(parseNebulaMessage("spmt tag doctor it broke").command, "doctor");
  assert.deepEqual(parseNebulaTagCommandText("spmt taggame whosit"), { kind: "status" });
});

test("donor schedule evaluation: rotate, free-for-all, force, stale-silent, null cooldown", () => {
  assert.equal(NEBULA_TAG_SCHEDULE_CHECK_MS, 4 * 60 * 1000);
  let state = createNebulaTagState(TENANT);
  state = executeNebulaTagCommand(state, command("join", "join-a", "user-a", 0, { username: "Alpha" })).state;
  state = executeNebulaTagCommand(state, command("join", "join-b", "user-b", 1, { username: "Beta" })).state;
  const lastTagMs = Date.parse(state.lastTagAt);
  const iso = (ms) => new Date(lastTagMs + ms).toISOString();

  assert.deepEqual(evaluateNebulaTagSchedule(state, { now: iso(39 * 60_000), liveUserIds: ["user-a"] }),
    { action: "none", reason: "not-due", silent: true });
  assert.deepEqual(evaluateNebulaTagSchedule(state, { now: iso(40 * 60_000), liveUserIds: ["user-a"] }),
    { action: "assign", reason: "active-holder-timeout", silent: false });
  state.players["user-a"].lastActiveAt = at(0);
  assert.deepEqual(evaluateNebulaTagSchedule(state, { now: iso(41 * 60_000), liveUserIds: [] }),
    { action: "free-for-all", reason: "inactive-holder-timeout", silent: false });
  assert.deepEqual(evaluateNebulaTagSchedule(state, { now: iso(5 * 60 * 60_000), liveUserIds: [] }),
    { action: "assign", reason: "forced-timeout", silent: false });
  assert.deepEqual(evaluateNebulaTagSchedule(state, { now: iso(6 * 60 * 60_000), liveUserIds: [] }),
    { action: "assign", reason: "forced-timeout", silent: true });

  const plan = planNebulaTagRotation(state, { now: iso(6 * 60 * 60_000), channelId: "mtman1987", liveUserIds: ["user-b"], random: () => 0 });
  assert.equal(plan.action, "assign");
  assert.equal(plan.silent, true);

  const ffa = executeNebulaTagCommand(state, command("trigger-ffa", "ffa", "owner", 2, { isModerator: true })).state;
  const ffaMs = Date.parse(ffa.lastTagAt);
  const ffaIso = (ms) => new Date(ffaMs + ms).toISOString();
  assert.equal(evaluateNebulaTagSchedule(ffa, { now: ffaIso(20 * 60_000), lastAnnouncedAt: ffaIso(0) }).reason, "cooldown");
  assert.equal(evaluateNebulaTagSchedule(ffa, { now: ffaIso(31 * 60_000), lastAnnouncedAt: ffaIso(0) }).reason, "null-state-reminder");
  assert.equal(evaluateNebulaTagSchedule(ffa, { now: ffaIso(61 * 60_000), lastAnnouncedAt: ffaIso(0) }).reason, "free-for-all-reminder");
});

test("donor provider-event rewards grant one pass per qualifying support event", () => {
  const base = { channelId: "#MtMan1987", userId: "user-a", occurredAt: at(0) };
  for (const kind of ["follow", "subscription", "resub", "gift-subscriptions", "gift_sub", "submysterygift"]) {
    assert.equal(evaluateNebulaTagProviderReward({ ...base, kind }).grantPass, true, kind);
  }
  assert.equal(evaluateNebulaTagProviderReward({ ...base, kind: "subscription", isGift: true }).grantPass, false);
  assert.equal(evaluateNebulaTagProviderReward({ ...base, kind: "cheer", amount: 99 }).reason, "cheer-below-100-bits");
  assert.equal(evaluateNebulaTagProviderReward({ ...base, kind: "cheer", amount: 100 }).grantPass, true);
  assert.equal(evaluateNebulaTagProviderReward({ ...base, kind: "raid", amount: 25 }).reason, "raider-not-recently-live");
  assert.equal(evaluateNebulaTagProviderReward({ ...base, kind: "raid", amount: 25, recentlyLive: true }).grantPass, true);
  assert.equal(evaluateNebulaTagProviderReward({
    ...base, kind: "raid", amount: 25, recentlyLive: true,
    occurredAt: at(1), lastRewardAt: at(0),
  }).reason, "duplicate-raid-reward");
  assert.equal(evaluateNebulaTagProviderReward({ ...base, kind: "hype-train" }).grantPass, false);
  assert.equal(evaluateNebulaTagProviderReward({ ...base, kind: "follow" }).dedupeKey,
    "nebula-tag-provider-reward:follow:mtman1987:user-a");
});
