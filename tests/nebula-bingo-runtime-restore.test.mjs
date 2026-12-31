import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BINGO_CENTER_PLACEHOLDER,
  NEBULA_SHARED_BINGO_SPOKEN_PHRASES,
  defaultNebulaGameRuntimeState,
  defaultNebulaSharedBingoState,
  getNebulaChannelGameRunId,
  joinNebulaGame,
  nebulaSharedBingoSnapshot,
  normalizeNebulaGameRuntimeState,
  resolveNebulaSharedBingoPhrases,
  setNebulaChannelGameRunning,
} from "../apps/nebula-arcade/dist/index.js";
import { SqliteNebulaTabletopRuntime } from "../apps/nebula-arcade/dist/tabletop-runtime.js";

// Donor game-hub-state setChannelGameRunning: start/stop/restart run identity.
test("channel game restart opens a new run, re-start keeps it, same-ms bumps sequence", () => {
  const state = defaultNebulaGameRuntimeState();
  assert.equal(getNebulaChannelGameRunId(state, "captain", "bingo"), "initial");

  const t0 = new Date("2026-12-26T12:00:00.000Z");
  setNebulaChannelGameRunning(state, "#Captain", "bingo", true, t0);
  assert.equal(getNebulaChannelGameRunId(state, "captain", "bingo"), t0.toISOString());
  assert.equal(state.channels.captain.gameStartedAt.bingo, t0.toISOString());

  // Already running: donor keeps the run id and start stamp.
  setNebulaChannelGameRunning(state, "captain", "bingo", true, new Date("2026-12-26T12:05:00.000Z"));
  assert.equal(getNebulaChannelGameRunId(state, "captain", "bingo"), t0.toISOString());
  assert.equal(state.channels.captain.gameStartedAt.bingo, t0.toISOString());

  // Stop then restart at a later time: new run, new start stamp.
  setNebulaChannelGameRunning(state, "captain", "bingo", false, new Date("2026-12-26T12:10:00.000Z"));
  const t1 = new Date("2026-12-26T12:11:00.000Z");
  setNebulaChannelGameRunning(state, "captain", "bingo", true, t1);
  assert.equal(getNebulaChannelGameRunId(state, "captain", "bingo"), t1.toISOString());
  assert.equal(state.channels.captain.gameStartedAt.bingo, t1.toISOString());

  // Stop then restart within the same millisecond: #sequence, no collision.
  setNebulaChannelGameRunning(state, "captain", "bingo", false, t1);
  setNebulaChannelGameRunning(state, "captain", "bingo", true, t1);
  assert.equal(getNebulaChannelGameRunId(state, "captain", "bingo"), `${t1.toISOString()}#2`);
  setNebulaChannelGameRunning(state, "captain", "bingo", false, t1);
  setNebulaChannelGameRunning(state, "captain", "bingo", true, t1);
  assert.equal(getNebulaChannelGameRunId(state, "captain", "bingo"), `${t1.toISOString()}#3`);
});

test("run identity survives runtime restore and drops unknown games", () => {
  const restored = normalizeNebulaGameRuntimeState({
    channels: {
      Captain: {
        extraGameIds: ["bingo"],
        stoppedGameIds: [],
        gameStartedAt: { bingo: "2026-12-26T12:00:00.000Z", "not-a-game": "x", wordstorm: "" },
        gameRunIds: { bingo: "2026-12-26T12:00:00.000Z#2", bogus: "y" },
      },
    },
  });
  assert.deepEqual(restored.channels.captain.gameStartedAt, { bingo: "2026-12-26T12:00:00.000Z" });
  assert.deepEqual(restored.channels.captain.gameRunIds, { bingo: "2026-12-26T12:00:00.000Z#2" });
  assert.equal(getNebulaChannelGameRunId(restored, "captain", "bingo"), "2026-12-26T12:00:00.000Z#2");
  assert.equal(getNebulaChannelGameRunId(restored, "captain", "wordstorm"), "initial");
});

// Donor shared-bingo phraseSource.
test("shared bingo uses configured phrases only when speakable, else donor spoken defaults", () => {
  // Streamer-action template (donor common phrases) can never be spoken verbatim.
  const streamerActions = Array.from({ length: 25 }, (_, i) => `Streamer mentions topic ${i}`);
  assert.deepEqual(resolveNebulaSharedBingoPhrases(streamerActions), [...NEBULA_SHARED_BINGO_SPOKEN_PHRASES]);

  // Short/unconfigured templates fall back to spoken defaults, A1 stays "hello chat".
  assert.deepEqual(resolveNebulaSharedBingoPhrases([]), [...NEBULA_SHARED_BINGO_SPOKEN_PHRASES]);
  assert.equal(defaultNebulaSharedBingoState("captain", []).squares[0].phrase, "hello chat");

  // A moderator-configured template becomes the board; personal-center
  // placeholder resolves to the speakable donor center phrase.
  const custom = Array.from({ length: 25 }, (_, i) => `custom phrase ${i + 1}`);
  custom[12] = BINGO_CENTER_PLACEHOLDER;
  const resolved = resolveNebulaSharedBingoPhrases(custom);
  assert.equal(resolved[0], "custom phrase 1");
  assert.equal(resolved[12], "bingo");
  assert.equal(resolved[24], "custom phrase 25");
});

// Donor sharedBingoPublicSnapshot leaderboard: membership score/wins.
test("shared bingo snapshot leaderboard is donor score/wins when runtime is supplied", () => {
  const runtime = defaultNebulaGameRuntimeState();
  const alice = joinNebulaGame(runtime, { username: "alice", displayName: "Alice", gameId: "bingo" });
  alice.membership.score = 40; alice.membership.wins = 1;
  const bob = joinNebulaGame(runtime, { username: "bob", displayName: "Bob", gameId: "bingo" });
  bob.membership.score = 40; bob.membership.wins = 3;
  joinNebulaGame(runtime, { username: "carol", displayName: "Carol", gameId: "wordstorm" });

  const game = defaultNebulaSharedBingoState("captain", []);
  game.participants = { x: { username: "x", displayName: "X", actions: 99 } };
  const snapshot = nebulaSharedBingoSnapshot(game, { runtime });
  assert.deepEqual(snapshot.leaderboard, [
    { username: "Bob", score: 40, wins: 3 },
    { username: "Alice", score: 40, wins: 1 },
  ]);

  // Without a runtime the same shape comes from board participants.
  assert.deepEqual(nebulaSharedBingoSnapshot(game).leaderboard, [{ username: "X", score: 99, wins: 0 }]);
});

// Wiring: tabletop snapshot/ingest use the donor phrase source and leaderboard.
test("tabletop shared bingo board is speakable by default and snapshot carries score leaderboard", async () => {
  const directory = await mkdtemp(join(tmpdir(), "nebula-bingo-restore-"));
  const runtime = new SqliteNebulaTabletopRuntime(join(directory, "records.sqlite"));
  try {
    const now = Date.now();
    const triggered = runtime.ingestBingoTranscript("tenant-a", "room-a", "hello chat everyone", now);
    assert.deepEqual(triggered.triggered, ["A1"]);

    const claim = runtime.execute({
      schemaVersion: 1, tenantId: "tenant-a", provider: "twitch", connectionId: "connection-a",
      channelId: "room-a", messageId: "claim-1", text: "spmt bingo shared A1",
      occurredAt: new Date(now + 1000).toISOString(),
      actor: { providerUserId: "alice", canonicalUserId: "alice", username: "alice", displayName: "Alice", isBot: false, roles: [] },
      mentions: [],
    });
    assert.match(claim, /claimed A1/i);

    const board = runtime.snapshot("tenant-a", "room-a", "alice");
    // Donor starter template is streamer-action phrases, so the shared board
    // resolves to donor spoken defaults with a speakable "bingo" center.
    assert.equal(board.sharedBingo.cells[0].phrase, "hello chat");
    assert.equal(board.sharedBingo.cells[12].phrase, "what happened");
    assert.equal(board.sharedBingo.cells[0].status, "chat");
    assert.deepEqual(board.sharedBingo.leaderboard, [{ username: "Alice", score: 5, wins: 0 }]);

    const status = JSON.parse(runtime.execute({
      schemaVersion: 1, tenantId: "tenant-a", provider: "twitch", connectionId: "connection-a",
      channelId: "room-a", messageId: "status-1", text: "spmt bingo shared-status",
      occurredAt: new Date(now + 2000).toISOString(),
      actor: { providerUserId: "alice", canonicalUserId: "alice", username: "alice", displayName: "Alice", isBot: false, roles: [] },
      mentions: [],
    }));
    assert.deepEqual(status.leaderboard, [{ username: "Alice", score: 5, wins: 0 }]);
  } finally {
    runtime.close();
    await rm(directory, { recursive: true, force: true });
  }
});

