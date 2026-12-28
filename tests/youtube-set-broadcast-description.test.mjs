import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

// YouTube set broadcast description reported not-connected even though
// the tenant's SPMT YouTube provider-chat grant (the one send/delete/
// timeout/ban/mod/unmod/viewer-count/set-title now ride) can update
// it. It now rides that same grant: liveBroadcasts list
// (broadcastStatus=active) to find the channel's active broadcast,
// then liveBroadcasts update part=snippet. Update overrides the
// mutable snippet fields and requires snippet.title and
// snippet.scheduledStartTime, so the existing title and schedule are
// sent back unchanged; a broadcast without them fails plainly
// instead of guessing. An explicitly empty description clears it; a
// missing one is a configuration error. YouTube caps the broadcast
// description at 5000 characters.
const read = (p) => readFile(new URL(`../${p}`, import.meta.url), "utf8");
const handlers = await read("apps/streamweaver/src/automation/subactions/PlatformHandlers.ts");
const host = await read("apps/streamweaver/src/automation/automation-host.ts");
const consumer = await read("apps/streamweaver/src/automation/automation-consumer.ts");
const runtime = await read("apps/streamweaver/src/provider-runtime.ts");

test("handler passes the tenant and description to the host road", () => {
  assert.match(handlers, /setYouTubeBroadcastDescription\(description, context\.tenantId\)/);
  assert.match(handlers, /YouTube broadcast description must be at most 5000 characters/);
  assert.match(handlers, /rawDescription === undefined/);
  assert.match(host, /youtubeSetBroadcastDescription\?: \(tenantId: string, description: string\) => Promise<void>/);
  assert.match(host, /services\.youtubeSetBroadcastDescription\(requireTenant\(tenantId\), description\)/);
  assert.match(consumer, /options\.youtubeSetBroadcastDescription/);
  // No fake not-connected fallback remains for set broadcast description.
  assert.doesNotMatch(handlers, /notConnected\('YouTube', 'set broadcast description'\)/);
});

test("runtime binds youtubeSetBroadcastDescription through the provider-chat grant", () => {
  assert.match(runtime, /\.\.\.\(youtubeSetBroadcastDescription \? \{ youtubeSetBroadcastDescription \} : \{\}\)/);
  assert.match(runtime, /const youtubeSetBroadcastDescription = options\.providerGrants && options\.allowProviderWrites === true/);
  assert.match(runtime, /description\.length > 5000/);
  assert.match(runtime, /const snippet: Record<string, string> = \{ title, description, scheduledStartTime \}/);
});

test("missing broadcast, title, or schedule fails plainly, never a guessed update", () => {
  assert.match(runtime, /No active YouTube broadcast was found/);
  assert.match(runtime, /did not report the title YouTube requires to update its description/);
  assert.match(runtime, /did not report the scheduledStartTime YouTube requires to update its description/);
  assert.match(runtime, /YouTube set broadcast description failed with status/);
  assert.match(host, /YouTube set broadcast description is not connected/);
});
