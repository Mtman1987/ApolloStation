import assert from "node:assert/strict";
import test from "node:test";
import { SubActionHandlers } from "../apps/streamweaver/dist/automation/subactions/SubActionHandlers.js";
import { bindAutomationHostServices } from "../apps/streamweaver/dist/automation/automation-host.js";
import { streamWeaverWidgetSnapshot } from "../apps/streamweaver/dist/overlay-widgets.js";

// Play Sound (registry id 1) queues streamweaver.media.playback.v1
// (kind sound-player) through the automation host road. Local or
// non-HTTPS paths fail plainly, and wait-for-finish is named as not
// waited because Apollo cannot prove overlay playback ended.
test("play sound queues HTTPS through the host road and fails local paths plainly", async () => {
  const ctx = { tenantId: "tenant-a", userName: "chatter" };
  const queued = [];
  bindAutomationHostServices({
    playSound: async (tenantId, request) => queued.push([tenantId, request]),
  });
  try {
    const played = await SubActionHandlers.Media.handlePlaySound(
      { soundFile: "https://assets.test/ding.mp3", volume: 25 },
      ctx,
    );
    assert.equal(played.success, true);
    assert.equal(played.variables.soundQueued, true);
    assert.equal(played.variables.soundFinishWaited, false);
    assert.deepEqual(queued, [
      ["tenant-a", { soundUrl: "https://assets.test/ding.mp3", volume: 0.25, tenantId: "tenant-a" }],
    ]);

    for (const soundFile of ["ding.mp3", "C:\\sounds\\ding.mp3", "http://assets.test/ding.mp3", "https://user:pass@assets.test/ding.mp3", ""]) {
      const refused = await SubActionHandlers.Media.handlePlaySound({ soundFile, volume: 50 }, ctx);
      assert.equal(refused.success, false, soundFile);
      assert.match(refused.error, /HTTPS sound URL/);
    }
    assert.equal(queued.length, 1);
  } finally {
    bindAutomationHostServices({ playSound: undefined });
  }
});

test("play sound wait-for-finish is honest: queued, not waited", async () => {
  const ctx = { tenantId: "tenant-a", userName: "chatter" };
  bindAutomationHostServices({ playSound: async () => {} });
  try {
    const played = await SubActionHandlers.Media.handlePlaySound(
      { soundFile: "https://assets.test/long.mp3", volume: 100, finishBeforeContinuing: true },
      ctx,
    );
    assert.equal(played.success, true);
    assert.equal(played.variables.soundFinishWaited, false);
    assert.match(played.variables.soundWaitNote, /cannot prove playback finished/);
  } finally {
    bindAutomationHostServices({ playSound: undefined });
  }
});

test("sound-player overlay event projects with volume and HTTPS media only", () => {
  const now = new Date().toISOString();
  const snapshot = streamWeaverWidgetSnapshot([
    { id: "s1", sourceAppId: "streamweaver", type: "streamweaver.media.playback.v1", createdAt: now, payload: { kind: "sound-player", mediaUrl: "https://assets.test/ding.mp3", volume: 0.25, text: "", durationMs: 600000 } },
    { id: "s2", sourceAppId: "streamweaver", type: "streamweaver.media.playback.v1", createdAt: now, payload: { kind: "sound-player", mediaUrl: "http://assets.test/ding.mp3", volume: 1 } },
  ], now, "sound-player");
  assert.equal(snapshot.items.length, 1);
  assert.equal(snapshot.items[0].kind, "sound-player");
  assert.equal(snapshot.items[0].mediaUrl, "https://assets.test/ding.mp3");
  assert.equal(snapshot.items[0].volume, 0.25);
});
