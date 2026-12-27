import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

// Twitch set-title/set-game sub-actions only ran through an injected
// Twitch service that no Apollo host ever sets, so they always failed as
// not connected. They now fall back to the SPMT channel:manage provider
// grant, the same road the Twitch command adapter's setTitle/setGame use.
const read = (p) => readFile(new URL(`../${p}`, import.meta.url), "utf8");
const handlers = await read("apps/streamweaver/src/automation/subactions/TwitchHandlers.ts");
const host = await read("apps/streamweaver/src/automation/automation-host.ts");
const consumer = await read("apps/streamweaver/src/automation/automation-consumer.ts");
const runtime = await read("apps/streamweaver/src/provider-runtime.ts");

test("handlers fall back to the host channel road, not not-connected", () => {
  assert.doesNotMatch(handlers, /notConnected\('set (title|game)'\)/);
  assert.match(handlers, /setTwitchChannelTitle\(title, context\.tenantId\)/);
  assert.match(handlers, /setTwitchChannelGame\(game, context\.tenantId\)/);
});

test("host, consumer, and runtime bind the channel:manage grant road", () => {
  assert.match(host, /twitchChannel\?: \(/);
  assert.match(consumer, /options\.twitchChannel/);
  assert.match(runtime, /capability: "channel:manage"/);
  assert.match(runtime, /helix\/channels\?broadcaster_id=/);
  assert.match(runtime, /helix\/search\/categories\?query=/);
  assert.match(runtime, /\.\.\.\(twitchChannel \? \{ twitchChannel \} : \{\}\)/);
});
