import test from "node:test";
import assert from "node:assert/strict";
import { detectStreamWeaverVoiceBuiltin } from "../apps/streamweaver/dist/index.js";

// Donor Voice Commander built-in spoken triggers.
test("clip, BRB, back, translation triggers", () => {
  assert.deepEqual(detectStreamWeaverVoiceBuiltin("Clip that!"), { action: "clip" });
  assert.deepEqual(detectStreamWeaverVoiceBuiltin("be right back"), { action: "brb-start" });
  assert.deepEqual(detectStreamWeaverVoiceBuiltin("BRB."), { action: "brb-start" });
  assert.deepEqual(detectStreamWeaverVoiceBuiltin("I'm back"), { action: "brb-stop" });
  assert.deepEqual(detectStreamWeaverVoiceBuiltin("translation on"), { action: "translation", enabled: true });
  assert.deepEqual(detectStreamWeaverVoiceBuiltin("translation off"), { action: "translation", enabled: false });
});

test("shoutout trigger captures username, plain speech invents nothing", () => {
  assert.deepEqual(detectStreamWeaverVoiceBuiltin("shoutout @Captain"), { action: "voice-shoutout", username: "captain" });
  assert.deepEqual(detectStreamWeaverVoiceBuiltin("give a shout out to mtman1987"), { action: "voice-shoutout", username: "mtman1987" });
  assert.equal(detectStreamWeaverVoiceBuiltin("tell chat about the clip we made yesterday"), null);
  assert.equal(detectStreamWeaverVoiceBuiltin(""), null);
});
