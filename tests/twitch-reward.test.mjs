import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

// The Twitch update-reward and pause-reward sub-actions only ran through
// an injected Twitch service that no Apollo host ever sets, so they always
// failed as not connected. They now fall back to the SPMT rewards:manage
// provider grant, the same road the Twitch command adapter's reward
// methods already use.
const read = (p) => readFile(new URL(`../${p}`, import.meta.url), "utf8");
const handlers = await read("apps/streamweaver/src/automation/subactions/TwitchHandlers.ts");
const host = await read("apps/streamweaver/src/automation/automation-host.ts");
const consumer = await read("apps/streamweaver/src/automation/automation-consumer.ts");
const runtime = await read("apps/streamweaver/src/provider-runtime.ts");

test("handlers fall back to the host reward road, not not-connected", () => {
  assert.doesNotMatch(handlers, /notConnected\('update reward'\)/);
  assert.doesNotMatch(handlers, /notConnected\('pause reward'\)/);
  assert.match(handlers, /updateTwitchReward\(rewardId, updates, context\.tenantId\)/);
  assert.match(handlers, /updateTwitchReward\(rewardId, \{ is_paused: paused \}, context\.tenantId\)/);
});

test("host, consumer, and runtime bind the rewards:manage grant road", () => {
  assert.match(host, /twitchReward\?: \(/);
  assert.match(consumer, /options\.twitchReward/);
  assert.match(runtime, /capability: "rewards:manage"/);
  assert.match(runtime, /helix\/channel_points\/custom_rewards\?broadcaster_id=/);
  assert.match(runtime, /\.\.\.\(twitchReward \? \{ twitchReward \} : \{\}\)/);
});
