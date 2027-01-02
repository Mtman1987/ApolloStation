import assert from "node:assert/strict";
import test from "node:test";
import { SubActionHandlers } from "../apps/streamweaver/dist/automation/subactions/SubActionHandlers.js";
import { bindAutomationHostServices } from "../apps/streamweaver/dist/automation/automation-host.js";

// Set Action State was a TODO that logged and returned success without
// changing anything; Play Sound on the server broadcast to a global
// nothing assigns and still reported success; Run Action with no action
// ID also reported success. Set Action State now goes through the host
// road bound to the tenant engine's ActionManager (persisted via
// saveConfiguration); the other two fail plainly when nothing happens.
test("set action state fails plainly unbound, then really flips via the host road", async () => {
  const ctx = { tenantId: "tenant-a", userName: "chatter" };
  const unbound = await SubActionHandlers.Actions.handleSetActionState(
    { actionId: "a1", state: "disable" },
    ctx,
  );
  assert.equal(unbound.success, false);
  assert.match(unbound.error, /was not found/);

  const missing = await SubActionHandlers.Actions.handleSetActionState(
    { state: "enable" },
    ctx,
  );
  assert.equal(missing.success, false);
  assert.match(missing.error, /no action ID/);

  const calls = [];
  const enabled = new Map([["a1", true]]);
  bindAutomationHostServices({
    setActionState: (tenantId, actionId, state) => {
      calls.push([tenantId, actionId, state]);
      if (!enabled.has(actionId)) return false;
      enabled.set(
        actionId,
        state === "enable" ? true : state === "disable" ? false : !enabled.get(actionId),
      );
      return true;
    },
  });
  try {
    const off = await SubActionHandlers.Actions.handleSetActionState(
      { actionId: "a1", state: 0 },
      ctx,
    );
    assert.equal(off.success, true);
    assert.equal(enabled.get("a1"), false);
    const toggled = await SubActionHandlers.Actions.handleSetActionState(
      { actionId: "a1", state: "toggle" },
      ctx,
    );
    assert.equal(toggled.success, true);
    assert.equal(enabled.get("a1"), true);
    const unknown = await SubActionHandlers.Actions.handleSetActionState(
      { actionId: "nope", state: "enable" },
      ctx,
    );
    assert.equal(unknown.success, false);
    assert.deepEqual(calls, [
      ["tenant-a", "a1", "disable"],
      ["tenant-a", "a1", "toggle"],
      ["tenant-a", "nope", "enable"],
    ]);
  } finally {
    bindAutomationHostServices({ setActionState: undefined });
  }
});

test("play sound and run action fail plainly when nothing can happen", async () => {
  const ctx = { tenantId: "tenant-a", userName: "chatter" };
  const silent = await SubActionHandlers.Media.handlePlaySound(
    { soundFile: "https://assets.test/ding.mp3", volume: 50 },
    ctx,
  );
  assert.equal(silent.success, false);
  assert.match(silent.error, /Play sound is not connected/);

  const sent = [];
  bindAutomationHostServices({
    playSound: async (tenantId, request) => sent.push([tenantId, request]),
  });
  try {
    const played = await SubActionHandlers.Media.handlePlaySound(
      { soundFile: "https://assets.test/ding.mp3", volume: 50 },
      ctx,
    );
    assert.equal(played.success, true);
    assert.deepEqual(sent, [
      ["tenant-a", { soundUrl: "https://assets.test/ding.mp3", volume: 0.5, tenantId: "tenant-a" }],
    ]);
  } finally {
    bindAutomationHostServices({ playSound: undefined });
  }

  const noId = await SubActionHandlers.Actions.handleRunAction({}, ctx);
  assert.equal(noId.success, false);
  assert.match(noId.error, /no action ID/);
});
