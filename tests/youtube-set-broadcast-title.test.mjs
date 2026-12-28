import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

// YouTube set broadcast title reported not-connected even though the
// tenant's SPMT YouTube provider-chat grant (the one send/delete/
// timeout/ban/mod/unmod/viewer-count now ride) can update it. It now
// rides that same grant: liveBroadcasts list (broadcastStatus=active)
// to find the channel's active broadcast, then liveBroadcasts update
// part=snippet. Update overrides the mutable snippet fields and
// requires snippet.scheduledStartTime, so the existing description
// and schedule are sent back unchanged; a broadcast without a
// scheduledStartTime fails plainly instead of guessing one.
const read = (p) => readFile(new URL(`../${p}`, import.meta.url), "utf8");
const handlers = await read("apps/streamweaver/src/automation/subactions/PlatformHandlers.ts");
const host = await read("apps/streamweaver/src/automation/automation-host.ts");
const consumer = await read("apps/streamweaver/src/automation/automation-consumer.ts");
const runtime = await read("apps/streamweaver/src/provider-runtime.ts");

test("handler passes the tenant and title to the host road", () => {
  assert.match(handlers, /setYouTubeBroadcastTitle\(title, context\.tenantId\)/);
  assert.match(handlers, /YouTube broadcast title must be between 1 and 100 characters/);
  assert.match(host, /youtubeSetBroadcastTitle\?: \(tenantId: string, title: string\) => Promise<void>/);
  assert.match(host, /services\.youtubeSetBroadcastTitle\(requireTenant\(tenantId\), title\)/);
  assert.match(consumer, /options\.youtubeSetBroadcastTitle/);
  // No fake not-connected fallback remains for set broadcast title.
  assert.doesNotMatch(handlers, /notConnected\('YouTube', 'set broadcast title'\)/);
});

test("runtime binds youtubeSetBroadcastTitle through the provider-chat grant", () => {
  assert.match(runtime, /\.\.\.\(youtubeSetBroadcastTitle \? \{ youtubeSetBroadcastTitle \} : \{\}\)/);
  assert.match(runtime, /const youtubeSetBroadcastTitle = options\.providerGrants && options\.allowProviderWrites === true/);
  assert.match(runtime, /liveBroadcasts\?part=snippet&broadcastStatus=active/);
  assert.match(runtime, /liveBroadcasts\?part=snippet", \{ method: "PUT"/);
  assert.match(runtime, /snippet\.description = broadcast\.snippet\.description/);
  assert.match(runtime, /scheduledStartTime/);
});

test("missing broadcast or schedule fails plainly, never a guessed update", () => {
  assert.match(runtime, /No active YouTube broadcast was found/);
  assert.match(runtime, /did not report the scheduledStartTime/);
  assert.match(runtime, /YouTube set broadcast title failed with status/);
  assert.match(host, /YouTube set broadcast title is not connected/);
});
