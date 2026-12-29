import assert from "node:assert/strict";
import test from "node:test";
import { SubActionExecutor } from "../apps/streamweaver/dist/automation/SubActionExecutor.js";
import { SubActionRegistry } from "../apps/streamweaver/dist/automation/subactions/SubActionRegistry.js";
import { TwitchHandlers } from "../apps/streamweaver/dist/automation/subactions/TwitchHandlers.js";
import { SubActionType } from "../apps/streamweaver/dist/automation/types.js";

// The Twitch shoutout/raid/reward/poll handlers and their host/provider
// roads were bound, but they had no SubActionType, no executor route, and
// no registry entry, so no automation could ever reach them. They now
// continue the existing Twitch id block (2001-2013) at 2014-2020.
const family = [
  [2014, "TWITCH_SEND_SHOUTOUT", "handleTwitchSendShoutout"],
  [2015, "TWITCH_START_RAID", "handleTwitchStartRaid"],
  [2016, "TWITCH_CANCEL_RAID", "handleTwitchCancelRaid"],
  [2017, "TWITCH_UPDATE_REWARD", "handleTwitchUpdateReward"],
  [2018, "TWITCH_PAUSE_REWARD", "handleTwitchPauseReward"],
  [2019, "TWITCH_CREATE_POLL", "handleTwitchCreatePoll"],
  [2020, "TWITCH_END_POLL", "handleTwitchEndPoll"],
];

test("registry and types agree on the Twitch family ids", () => {
  for (const [id, typeName, handler] of family) {
    assert.equal(SubActionType[typeName], id);
    const definition = SubActionRegistry.getDefinition(id);
    assert.ok(definition, `registry definition for ${id}`);
    assert.equal(definition.handler, handler);
  }
});

test("executor routes each Twitch family id to its handler", async () => {
  const executor = new SubActionExecutor();
  const ctx = { tenantId: "tenant-a", userName: "chatter", variables: {}, args: {} };
  const originals = new Map();
  const called = [];
  try {
    for (const [, , handler] of family) {
      originals.set(handler, TwitchHandlers[handler]);
      TwitchHandlers[handler] = async () => {
        called.push(handler);
        return { success: true };
      };
    }
    for (const [id] of family) {
      assert.equal(
        await executor.executeSubAction({ id: `s${id}`, type: id, enabled: true }, ctx),
        true,
      );
    }
  } finally {
    for (const [handler, original] of originals) {
      TwitchHandlers[handler] = original;
    }
  }
  assert.deepEqual(called, family.map(([, , handler]) => handler));
});

test("registry-shaped poll choices and reward updates are normalized", async () => {
  const ctx = { tenantId: "tenant-a", userName: "chatter", variables: {}, args: {} };
  // No host road is bound in this test, so a well-formed step reaches the
  // host road and fails plainly there; malformed JSON fails before it.
  const badJson = await TwitchHandlers.handleTwitchUpdateReward(
    { id: "a", type: 2017, enabled: true, rewardId: "r1", updates: "not json" },
    ctx,
  );
  assert.equal(badJson.success, false);
  assert.match(badJson.error, /JSON object/);

  const goodJson = await TwitchHandlers.handleTwitchUpdateReward(
    { id: "b", type: 2017, enabled: true, rewardId: "r1", updates: '{"cost": 200}' },
    ctx,
  );
  assert.equal(goodJson.success, false);
  assert.match(goodJson.error, /not connected|rejected/);

  const poll = await TwitchHandlers.handleTwitchCreatePoll(
    { id: "c", type: 2019, enabled: true, title: "Best?", choices: "Yes, No", duration: 60 },
    ctx,
  );
  assert.equal(poll.success, false);
  assert.match(poll.error, /not connected|rejected/);
});
