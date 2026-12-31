import test from "node:test";
import assert from "node:assert/strict";
import {
  BINGO_CENTER_INDEX,
  BINGO_WINNING_LINES,
  bingoWinningLine,
  normalizeBingoClaimChannel,
  BINGO_CENTER_PLACEHOLDER,
  bingoCardStats,
  claimPersonalBingoSquare,
  defaultBingoState,
  hasBingo,
  personalBingoView,
  resetPersonalBingoProgress,
  setPersonalBingoCenter,
} from "../apps/nebula-arcade/dist/index.js";

test("Bingo preserves 25-square card with personal center at index 12", () => {
  const state = defaultBingoState(Array.from({ length: 24 }, (_, index) => `Phrase ${index + 1}`));
  assert.equal(state.templatePhrases.length, 25);
  assert.equal(BINGO_CENTER_INDEX, 12);
  assert.equal(state.templatePhrases[12], BINGO_CENTER_PLACEHOLDER);
  assert.equal(bingoCardStats(state).sharedSquares, 24);
});

test("Bingo personal center must be set before the center can be claimed and locks after claim", () => {
  const state = defaultBingoState();
  assert.throws(() => claimPersonalBingoSquare(state, "User-A", 12), /personal Bingo phrase/);
  setPersonalBingoCenter(state, "User-A", "My catch phrase", new Date("2026-08-26T12:00:00Z"));
  claimPersonalBingoSquare(state, "User-A", 12, { actorUserId: "user-a" }, new Date("2026-08-26T12:01:00Z"));
  assert.throws(() => setPersonalBingoCenter(state, "User-A", "Changed"), /already claimed/);
  const view = personalBingoView(state, "User-A");
  assert.equal(view.centerPhrase, "My catch phrase");
  assert.ok(view.covered["12"]);
});

test("Bingo detects rows, columns and both diagonals", () => {
  const covered = (indexes) => Object.fromEntries(indexes.map((index) => [String(index), {}]));
  assert.equal(hasBingo(covered([0, 1, 2, 3, 4])), true);
  assert.equal(hasBingo(covered([1, 6, 11, 16, 21])), true);
  assert.equal(hasBingo(covered([0, 6, 12, 18, 24])), true);
  assert.equal(hasBingo(covered([4, 8, 12, 16, 20])), true);
  assert.equal(hasBingo(covered([0, 1, 2, 3])), false);
});

test("Bingo records a completed card once and reset clears claims without erasing personal center", () => {
  const state = defaultBingoState();
  setPersonalBingoCenter(state, "user-a", "Center");
  for (const square of [0, 1, 2, 3, 4]) claimPersonalBingoSquare(state, "user-a", square, {}, new Date(`2026-08-26T12:0${square}:00Z`));
  let stats = bingoCardStats(state);
  assert.equal(stats.players, 1);
  assert.equal(stats.claims, 5);
  assert.equal(stats.completedCards, 1);
  resetPersonalBingoProgress(state, new Date("2026-08-27T00:00:00Z"));
  stats = bingoCardStats(state);
  assert.equal(stats.claims, 0);
  assert.equal(stats.completedCards, 0);
  assert.equal(personalBingoView(state, "user-a").centerPhrase, "Center");
});

test("Bingo winning patterns are exactly the donor 12 lines, in donor order", () => {
  assert.equal(BINGO_WINNING_LINES.length, 12);
  const covered = (indexes) => Object.fromEntries(indexes.map((index) => [String(index), {}]));
  assert.deepEqual(bingoWinningLine(covered([20, 21, 22, 23, 24])), [20, 21, 22, 23, 24]);
  assert.deepEqual(bingoWinningLine(covered([4, 8, 12, 16, 20, 0, 1, 2, 3, 4])), [0, 1, 2, 3, 4]);
  // Donor has no four-corners or blackout-only variant.
  assert.equal(bingoWinningLine(covered([0, 4, 20, 24])), null);
  assert.equal(bingoWinningLine(covered([0, 1, 2, 3, 25, 26])), null);
});

test("Bingo one-claim-per-stream uses donor channel normalization", () => {
  assert.equal(normalizeBingoClaimChannel(" #MtMan1987 "), "mtman1987");
  const state = defaultBingoState();
  claimPersonalBingoSquare(state, "user-a", 0, { channel: "#Alpha" });
  assert.throws(() => claimPersonalBingoSquare(state, "user-a", 1, { channel: "alpha" }), /already contributed/);
  assert.throws(() => claimPersonalBingoSquare(state, "user-a", 1, { streamerChannel: "ALPHA" }), /already contributed/);
  const result = claimPersonalBingoSquare(state, "user-a", 1, { channel: "beta" });
  assert.equal(result.won, false);
  assert.equal(result.winningLine, null);
});


test("Bingo ruling: donor starter phrases, phrase edit keeps progress, roster validation", async () => {
  const { BINGO_DONOR_STARTER_TEMPLATE, updateBingoTemplatePhrase, validateBingoClaimRoster } = await import("../apps/nebula-arcade/dist/index.js");
  assert.equal(BINGO_DONOR_STARTER_TEMPLATE.length, 25);
  assert.equal(BINGO_DONOR_STARTER_TEMPLATE[0], "Streamer dies");
  assert.equal(BINGO_DONOR_STARTER_TEMPLATE[1], "Chat spams emotes");
  assert.equal(BINGO_DONOR_STARTER_TEMPLATE[12], BINGO_CENTER_PLACEHOLDER);
  assert.equal(BINGO_DONOR_STARTER_TEMPLATE[24], "Streamer mentions youtube");
  const state = defaultBingoState(BINGO_DONOR_STARTER_TEMPLATE);
  claimPersonalBingoSquare(state, "user-a", 0, { channel: "alpha" });
  updateBingoTemplatePhrase(state, 1, "Edited phrase");
  assert.equal(state.templatePhrases[1], "Edited phrase");
  assert.equal(Object.keys(state.personalBoards["user-a"].covered).length, 1);
  assert.throws(() => updateBingoTemplatePhrase(state, 12, "Nope"), /outer squares/);
  assert.equal(validateBingoClaimRoster("#Alpha", ["alpha", "beta"]), "alpha");
  assert.equal(validateBingoClaimRoster("alpha", []), "alpha");
  assert.throws(() => validateBingoClaimRoster("gamma", ["alpha"]), /community roster/);
});
