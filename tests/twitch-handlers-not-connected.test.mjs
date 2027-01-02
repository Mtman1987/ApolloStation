import assert from "node:assert/strict";
import test from "node:test";
import { TwitchHandlers } from "../apps/streamweaver/dist/automation/subactions/TwitchHandlers.js";

// No Apollo host ever injects a Twitch service (setTwitchService has no
// caller). Every handler has a real host road (SPMT provider grants);
// unbound, each must fail plainly instead of reporting success for an
// action that never happened.
test("unbound Twitch handlers fail plainly, never fake success", async () => {
  const ctx = { tenantId: "tenant-a", userName: "chatter" };
  const cases = [
    [TwitchHandlers.handleTwitchDeleteMessage({ messageId: "m1" }, ctx), /delete message was rejected or Twitch chat moderation access is not connected/],
    [TwitchHandlers.handleTwitchClearChat({}, ctx), /clear chat was rejected or Twitch chat moderation access is not connected/],
    [TwitchHandlers.handleTwitchSlowMode({ enabled: true, duration: 30 }, ctx), /slow mode was rejected or Twitch chat settings access is not connected/],
    [TwitchHandlers.handleTwitchSetTitle({ title: "Live" }, ctx), /title change was rejected or Twitch channel access is not connected/],
    [TwitchHandlers.handleTwitchSetGame({ game: "Chess" }, ctx), /game change was rejected or Twitch channel access is not connected/],
    [TwitchHandlers.handleTwitchCreateMarker({ description: "clip" }, ctx), /marker was rejected or Twitch channel access is not connected/],
    [TwitchHandlers.handleTwitchRunCommercial({ duration: 30 }, ctx), /commercial was rejected or Twitch ads access is not connected/],
    [TwitchHandlers.handleTwitchGetUserInfo({ userName: "someone" }, ctx), /user info was rejected or Twitch user access is not connected/],
    [TwitchHandlers.handleTwitchSendShoutout({ userName: "someone" }, ctx), /shoutout was rejected or Twitch shoutout access is not connected/],
    [TwitchHandlers.handleTwitchStartRaid({ userName: "someone" }, ctx), /start raid was rejected or Twitch raid access is not connected/],
    [TwitchHandlers.handleTwitchCancelRaid({}, ctx), /cancel raid was rejected or Twitch raid access is not connected/],
    [TwitchHandlers.handleTwitchUpdateReward({ rewardId: "r1", updates: { is_paused: true } }, ctx), /reward update was rejected or Twitch reward access is not connected/],
    [TwitchHandlers.handleTwitchPauseReward({ rewardId: "r1", paused: true }, ctx), /reward pause was rejected or Twitch reward access is not connected/],
    [TwitchHandlers.handleTwitchCreatePoll({ title: "Pick", choices: ["a", "b"], duration: 60 }, ctx), /create poll was rejected or Twitch poll access is not connected/],
    [TwitchHandlers.handleTwitchEndPoll({ pollId: "p1", status: "TERMINATED" }, ctx), /end poll was rejected or Twitch poll access is not connected/],
  ];
  for (const [pending, pattern] of cases) {
    const result = await pending;
    assert.equal(result.success, false);
    assert.match(result.error, pattern);
  }
});

test("a bound Twitch service still runs and reports real success", async () => {
  const calls = [];
  TwitchHandlers.setTwitchService({
    setChannelTitle: async (title) => calls.push(["setChannelTitle", title]),
    getUserInfo: async (userName) => {
      calls.push(["getUserInfo", userName]);
      return { id: "42", login: userName, display_name: "Someone" };
    },
  });
  try {
    const ctx = { tenantId: "tenant-a", userName: "chatter" };
    const set = await TwitchHandlers.handleTwitchSetTitle({ title: "Live" }, ctx);
    assert.equal(set.success, true);
    const info = await TwitchHandlers.handleTwitchGetUserInfo({ userName: "someone" }, ctx);
    assert.equal(info.success, true);
    assert.equal(info.variables.targetUserId, "42");
    assert.deepEqual(calls, [["setChannelTitle", "Live"], ["getUserInfo", "someone"]]);
  } finally {
    TwitchHandlers.setTwitchService(undefined);
  }
});

test("get user info never fake-succeeds on missing user or a rejected lookup", async () => {
  const ctx = { tenantId: "tenant-a" };
  const missing = await TwitchHandlers.handleTwitchGetUserInfo({}, ctx);
  assert.equal(missing.success, false);
  assert.match(missing.error, /needs a user name/);
  TwitchHandlers.setTwitchService({
    getUserInfo: async () => { throw new Error("helix rejected"); },
  });
  try {
    const rejected = await TwitchHandlers.handleTwitchGetUserInfo({ userName: "someone" }, ctx);
    assert.equal(rejected.success, false);
    assert.match(rejected.error, /Failed to get user info/);
  } finally {
    TwitchHandlers.setTwitchService(undefined);
  }
});
