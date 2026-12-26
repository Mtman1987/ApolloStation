import test from "node:test";
import assert from "node:assert/strict";
import { validateNebulaGameAction } from "../apps/nebula-arcade/dist/game-actions.js";

// Donor shared live Bingo board: tabletop-runtime executes
// shared/suggest/flip/free/shared-status, but validateNebulaGameAction
// rejected them, so the HTTP action gate (nebula-runtime-host-base
// handleAction) could never reach them. Chat bypassed the gate.
test("shared bingo actions pass the HTTP action gate", () => {
  assert.deepEqual(validateNebulaGameAction("bingo", "shared", ["b4"]), { action: "shared", args: ["B4"] });
  assert.deepEqual(validateNebulaGameAction("bingo", "flip", ["E5"]), { action: "flip", args: ["E5"] });
  assert.deepEqual(
    validateNebulaGameAction("bingo", "suggest", ["a1", "nice", "play"]),
    { action: "suggest", args: ["A1", "nice", "play"] },
  );
  assert.deepEqual(validateNebulaGameAction("bingo", "free", []), { action: "free", args: [] });
  assert.deepEqual(validateNebulaGameAction("bingo", "shared-status", []), { action: "shared-status", args: [] });
});

test("shared bingo gate still rejects bad coordinates and missing phrase", () => {
  for (const [action, args] of [
    ["shared", ["F1"]], ["shared", ["A6"]], ["shared", []], ["shared", ["B4", "extra"]],
    ["flip", ["13"]], ["suggest", ["B4"]], ["suggest", ["Z9", "phrase"]],
    ["free", ["B4"]], ["shared-status", ["B4"]],
  ]) {
    assert.throws(() => validateNebulaGameAction("bingo", action, args), /Unsupported bingo action/, `${action} ${args}`);
  }
});

test("personal bingo actions unchanged", () => {
  assert.deepEqual(validateNebulaGameAction("bingo", "claim", ["13"]), { action: "claim", args: ["13"] });
  assert.deepEqual(validateNebulaGameAction("bingo", "card", []), { action: "card", args: [] });
  assert.throws(() => validateNebulaGameAction("bingo", "claim", ["26"]), /Unsupported bingo action/);
});
