import test from "node:test";
import assert from "node:assert/strict";
import {
  NEBULA_GAME_FOCUS_TTL_MS,
  defaultNebulaGameRuntimeState,
  normalizeNebulaGameRuntimeState,
  rememberNebulaPlayerGameFocus,
  resolveNebulaPlayerGameFocus,
  setNebulaChannelGameRunning,
} from "../apps/nebula-arcade/dist/index.js";

// Donor chat-tag game-hub-state playerGameFocus: remember/resolve/stop.
test("player focus remembers, resolves inside TTL, expires after", () => {
  const state = defaultNebulaGameRuntimeState();
  const t0 = Date.parse("2026-12-26T12:00:00.000Z");
  setNebulaChannelGameRunning(state, "captain", "bingo", true, new Date(t0));
  const focus = rememberNebulaPlayerGameFocus(state, "#Captain", "twitch:7", "bingo", t0);
  assert.equal(focus.gameId, "bingo");
  assert.equal(focus.runId, new Date(t0).toISOString());
  assert.equal(resolveNebulaPlayerGameFocus(state, "captain", "twitch:7", ["bingo", "wordstorm"], t0 + 60_000), "bingo");
  assert.equal(resolveNebulaPlayerGameFocus(state, "captain", "twitch:7", ["wordstorm"], t0 + 60_000), null);
  assert.equal(resolveNebulaPlayerGameFocus(state, "captain", "twitch:7", ["bingo"], t0 + NEBULA_GAME_FOCUS_TTL_MS + 1), null);
  assert.equal(rememberNebulaPlayerGameFocus(state, "captain", "twitch:7", "not-a-game", t0), null);
});

test("stopping a game clears focus; restart run mismatch does not resolve", () => {
  const state = defaultNebulaGameRuntimeState();
  const t0 = Date.parse("2026-12-26T12:00:00.000Z");
  setNebulaChannelGameRunning(state, "captain", "bingo", true, new Date(t0));
  rememberNebulaPlayerGameFocus(state, "captain", "twitch:7", "bingo", t0);
  rememberNebulaPlayerGameFocus(state, "captain", "twitch:8", "wordstorm", t0);
  setNebulaChannelGameRunning(state, "captain", "bingo", false, new Date(t0 + 1000));
  assert.equal(state.channels.captain.playerGameFocus["twitch:7"], undefined);
  assert.equal(state.channels.captain.playerGameFocus["twitch:8"].gameId, "wordstorm");
  assert.equal(resolveNebulaPlayerGameFocus(state, "captain", "twitch:7", ["bingo"], t0 + 2000), null);
});

test("focus survives restore, drops unknown games and bad stamps, caps at 500", () => {
  const restored = normalizeNebulaGameRuntimeState({
    channels: { Captain: { extraGameIds: ["bingo"], stoppedGameIds: [], gameRunIds: { bingo: "run-1" },
      playerGameFocus: {
        "twitch:7": { gameId: "bingo", runId: "run-1", lastUsedAt: "2026-12-26T12:00:00.000Z" },
        "twitch:8": { gameId: "bogus", runId: "run-1", lastUsedAt: "2026-12-26T12:00:00.000Z" },
        "twitch:9": { gameId: "bingo", runId: "run-1", lastUsedAt: "nope" },
      } } },
  });
  assert.deepEqual(Object.keys(restored.channels.captain.playerGameFocus), ["twitch:7"]);
  assert.equal(resolveNebulaPlayerGameFocus(restored, "captain", "twitch:7", ["bingo"], Date.parse("2026-12-26T12:10:00.000Z")), "bingo");
});
