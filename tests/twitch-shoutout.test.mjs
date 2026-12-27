import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

// The Twitch shoutout sub-action only ran through an injected Twitch
// service that no Apollo host ever sets, so it always failed as not
// connected. It now falls back to the SPMT shoutouts:manage provider
// grant, the same road the Twitch command adapter's sendShoutout uses.
const read = (p) => readFile(new URL(`../${p}`, import.meta.url), "utf8");
const handlers = await read("apps/streamweaver/src/automation/subactions/TwitchHandlers.ts");
const host = await read("apps/streamweaver/src/automation/automation-host.ts");
const consumer = await read("apps/streamweaver/src/automation/automation-consumer.ts");
const runtime = await read("apps/streamweaver/src/provider-runtime.ts");

test("handler falls back to the host shoutout road, not not-connected", () => {
  assert.doesNotMatch(handlers, /notConnected\('send shoutout'\)/);
  assert.match(handlers, /sendTwitchShoutout\(userName, context\.tenantId\)/);
});

test("host, consumer, and runtime bind the shoutouts:manage grant road", () => {
  assert.match(host, /twitchShoutout\?: \(/);
  assert.match(consumer, /options\.twitchShoutout/);
  assert.match(runtime, /capability: "shoutouts:manage"/);
  assert.match(runtime, /helix\/chat\/shoutouts\?from_broadcaster_id=/);
  assert.match(runtime, /\.\.\.\(twitchShoutout \? \{ twitchShoutout \} : \{\}\)/);
});
