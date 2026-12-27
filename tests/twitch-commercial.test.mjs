import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

// The Twitch run-commercial sub-action only ran through an injected Twitch
// service that no Apollo host ever sets, so it always failed as not
// connected. It now falls back to the SPMT ads:manage provider grant
// (already registered in twitch-grants); the Lounge money lane proves the
// Helix POST /channels/commercial {broadcaster_id, length} shape.
const read = (p) => readFile(new URL(`../${p}`, import.meta.url), "utf8");
const handlers = await read("apps/streamweaver/src/automation/subactions/TwitchHandlers.ts");
const host = await read("apps/streamweaver/src/automation/automation-host.ts");
const consumer = await read("apps/streamweaver/src/automation/automation-consumer.ts");
const runtime = await read("apps/streamweaver/src/provider-runtime.ts");
const grants = await read("apps/streamweaver/src/twitch-grants.ts");

test("handler falls back to the host commercial road, not not-connected", () => {
  assert.doesNotMatch(handlers, /notConnected\('run commercial'\)/);
  assert.match(handlers, /runTwitchCommercial\(duration, context\.tenantId\)/);
});

test("host, consumer, and runtime bind the ads:manage grant road", () => {
  assert.match(host, /twitchCommercial\?: \(/);
  assert.match(consumer, /options\.twitchCommercial/);
  assert.match(runtime, /capability: "ads:manage"/);
  assert.match(runtime, /helix\/channels\/commercial/);
  assert.match(runtime, /\.\.\.\(twitchCommercial \? \{ twitchCommercial \} : \{\}\)/);
  // Only Helix-accepted lengths may be sent.
  assert.match(runtime, /\[30, 60, 90, 120, 150, 180\]\.includes\(request\.durationSeconds\)/);
});

test("ads:manage is write-gated like the other live-change capabilities", () => {
  assert.match(grants, /"ads:manage":\["channel:manage:ads","channel:read:ads"\]/);
  assert.match(grants, /allowWrites&&\[[^\]]*"ads:manage"\]/);
});
