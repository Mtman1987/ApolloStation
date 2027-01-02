import test from "node:test";
import assert from "node:assert/strict";
import {
  RocketArenaStore,
  ROCKET_ARENA_SETTLEMENT_POLICY,
  applyRocketArenaSettlement,
  rocketArenaAwardForScore,
} from "../apps/nebula-arcade/dist/rocket-arena.js";

// Ledger row: Rocket Arena/easter-egg surfaces, IMPROVE. Preserve match-local
// kill score and settle capped completion/win/milestone XP once per verified
// match; no per-kill canonical XP. Proof: match/reward/idempotency/cap/
// leaderboard tests.

function liveMatch(store, { tenantId = "tenant-1", matchId = "match-1", killTarget = 2 } = {}) {
  store.createMatch({ tenantId, matchId, hostUserId: "alice", hostDisplayName: "Alice", killTarget });
  store.joinMatch(tenantId, matchId, "bob", "Bob");
  store.startMatch(tenantId, matchId, "alice");
  return store.getMatch(tenantId, matchId);
}

function killOnce(store, tenantId, matchId, shooter, target, nowMs) {
  // Four confirmed 25-damage hits kill a 100 hp player; aim at the target's
  // server-side position each time, respecting the shot cooldown.
  let result;
  for (let shot = 0; shot < 4; shot += 1) {
    const match = store.getMatch(tenantId, matchId);
    const victim = match.players.find((player) => player.userId === target);
    result = store.shoot(tenantId, matchId, shooter, target, { x: victim.x, y: victim.y }, nowMs + shot * 250);
  }
  return result;
}

test("verified match: server decides hits, kills, winner; kills award no canonical XP", async () => {
  const store = new RocketArenaStore();
  liveMatch(store);
  // A wild aim misses even though the client picked a real target.
  const bob = store.getMatch("tenant-1", "match-1").players.find((p) => p.userId === "bob");
  const miss = store.shoot("tenant-1", "match-1", "alice", "bob", { x: bob.x + 500, y: bob.y }, 1_000);
  assert.equal(miss.hit, false);
  assert.equal(miss.targetHp, 100);
  // Cooldown refuses an immediate second shot.
  assert.throws(
    () => store.shoot("tenant-1", "match-1", "alice", "bob", { x: bob.x, y: bob.y }, 1_100),
    /still cycling/,
  );
  const firstKill = killOnce(store, "tenant-1", "match-1", "alice", "bob", 2_000);
  assert.equal(firstKill.killed, true);
  assert.equal(firstKill.match.players.find((p) => p.userId === "alice").kills, 1);
  assert.equal(firstKill.match.players.find((p) => p.userId === "bob").deaths, 1);
  assert.equal(firstKill.match.status, "live");
  // No settlement exists mid-match: per-kill canonical XP is not a road.
  assert.equal(firstKill.match.settlement, null);
  assert.throws(() => store.settleMatch("tenant-1", "match-1"), /must finish/);
  const finalKill = killOnce(store, "tenant-1", "match-1", "alice", "bob", 4_000);
  assert.equal(finalKill.match.status, "finished");
  assert.equal(finalKill.match.winnerUserId, "alice");
  assert.throws(
    () => store.shoot("tenant-1", "match-1", "alice", "bob", { x: 0, y: 0 }, 9_000),
    /not live/,
  );
});

test("settlement: capped completion/win/milestone XP once, duplicate re-settle pays nothing new", async () => {
  const store = new RocketArenaStore();
  liveMatch(store, { killTarget: 10 });
  let now = 10_000;
  for (let kill = 0; kill < 10; kill += 1) {
    killOnce(store, "tenant-1", "match-1", "alice", "bob", now);
    now += 2_000;
  }
  const { duplicate, settlement } = store.settleMatch("tenant-1", "match-1");
  assert.equal(duplicate, false);
  const alice = settlement.awards.find((award) => award.userId === "alice");
  const bob = settlement.awards.find((award) => award.userId === "bob");
  // Winner: 10 completion + 25 win + 15 milestones = 50 uncapped, cap binds.
  assert.equal(alice.completionXp + alice.winXp + alice.milestoneXp, 50);
  assert.equal(alice.xp, ROCKET_ARENA_SETTLEMENT_POLICY.capXp);
  assert.equal(alice.capped, true);
  assert.equal(bob.xp, ROCKET_ARENA_SETTLEMENT_POLICY.completionXp);
  assert.equal(alice.idempotencyKey, "rocket-arena:tenant-1:match-1:alice");
  const again = store.settleMatch("tenant-1", "match-1");
  assert.equal(again.duplicate, true);
  assert.deepEqual(again.settlement, settlement);
  // Applying twice replays identical deterministic keys, never fresh ones.
  const calls = [];
  const client = {
    publishEvent: async (...args) => calls.push(["event", ...args]),
    awardXp: async (...args) => calls.push(["xp", ...args]),
  };
  await applyRocketArenaSettlement(client, settlement);
  await applyRocketArenaSettlement(client, again.settlement);
  const xpKeys = calls.filter(([kind]) => kind === "xp").map((call) => call[5]);
  assert.deepEqual(xpKeys, [
    "rocket-arena:tenant-1:match-1:alice",
    "rocket-arena:tenant-1:match-1:bob",
    "rocket-arena:tenant-1:match-1:alice",
    "rocket-arena:tenant-1:match-1:bob",
  ]);
  // Pure arithmetic: no score, however large, exceeds the cap.
  for (const kills of [0, 4, 5, 9, 10, 25, 10_000]) {
    const award = rocketArenaAwardForScore({ tenantId: "t", matchId: "m", userId: "u", kills, won: true });
    assert.ok(award.xp <= ROCKET_ARENA_SETTLEMENT_POLICY.capXp, `kills=${kills}`);
  }
});

test("practice never settles, solo verified refused, leaderboard counts settled matches only", () => {
  const store = new RocketArenaStore();
  store.createMatch({ tenantId: "tenant-1", matchId: "solo", hostUserId: "alice" });
  assert.throws(() => store.startMatch("tenant-1", "solo", "alice"), /at least two players/);
  store.createMatch({ tenantId: "tenant-1", matchId: "practice", hostUserId: "alice", practice: true, killTarget: 1 });
  store.joinMatch("tenant-1", "practice", "drone-pilot");
  store.startMatch("tenant-1", "practice", "alice");
  killOnce(store, "tenant-1", "practice", "alice", "drone-pilot", 1_000);
  assert.equal(store.getMatch("tenant-1", "practice").status, "finished");
  assert.throws(() => store.settleMatch("tenant-1", "practice"), /never settle/);
  assert.deepEqual(store.leaderboard("tenant-1"), []);

  liveMatch(store, { matchId: "real-1", killTarget: 1 });
  killOnce(store, "tenant-1", "real-1", "bob", "alice", 5_000);
  // Finished but unsettled still does not count.
  assert.deepEqual(store.leaderboard("tenant-1"), []);
  store.settleMatch("tenant-1", "real-1");
  const board = store.leaderboard("tenant-1");
  assert.equal(board[0].userId, "bob");
  assert.deepEqual(
    board.map(({ userId, matches, wins, kills, deaths }) => ({ userId, matches, wins, kills, deaths })),
    [
      { userId: "bob", matches: 1, wins: 1, kills: 1, deaths: 0 },
      { userId: "alice", matches: 1, wins: 0, kills: 0, deaths: 1 },
    ],
  );
  // Tenant isolation and snapshot/restore keep settlement idempotency.
  assert.deepEqual(store.leaderboard("tenant-2"), []);
  const restored = RocketArenaStore.restore(store.snapshot());
  assert.equal(restored.settleMatch("tenant-1", "real-1").duplicate, true);
  assert.deepEqual(restored.leaderboard("tenant-1"), board);
});
