import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

// YouTube get viewer count reported not-connected even though the
// tenant's SPMT YouTube provider-chat grant (the one send/delete/
// timeout/ban/mod/unmod now ride) can read it. It now rides that
// same grant: liveBroadcasts list (broadcastStatus=active) to find
// the channel's active broadcast, then videos
// part=liveStreamingDetails for concurrentViewers. YouTube only
// reports concurrentViewers while the broadcast has active viewers
// and the owner has not hidden the count, so a missing count fails
// plainly instead of reporting a fake zero.
const read = (p) => readFile(new URL(`../${p}`, import.meta.url), "utf8");
const handlers = await read("apps/streamweaver/src/automation/subactions/PlatformHandlers.ts");
const host = await read("apps/streamweaver/src/automation/automation-host.ts");
const consumer = await read("apps/streamweaver/src/automation/automation-consumer.ts");
const runtime = await read("apps/streamweaver/src/provider-runtime.ts");

test("handler passes the tenant to the host road and returns the count", () => {
  assert.match(handlers, /getYouTubeViewerCount\(context\.tenantId\)/);
  assert.match(handlers, /youtubeViewerCount: viewerCount/);
  assert.match(host, /youtubeViewerCount\?: \(tenantId: string\) => Promise<number>/);
  assert.match(host, /services\.youtubeViewerCount\(requireTenant\(tenantId\)\)/);
  assert.match(consumer, /options\.youtubeViewerCount/);
  // No fake not-connected fallback remains for get viewer count.
  assert.doesNotMatch(handlers, /notConnected\('YouTube', 'get viewer count'\)/);
});

test("runtime binds youtubeViewerCount through the provider-chat grant", () => {
  assert.match(runtime, /\.\.\.\(youtubeViewerCount \? \{ youtubeViewerCount \} : \{\}\)/);
  assert.match(runtime, /const youtubeViewerCount = options\.providerGrants && options\.allowProviderWrites === true/);
  assert.match(runtime, /liveBroadcasts\?part=snippet&broadcastStatus=active/);
  assert.match(runtime, /videos\?part=liveStreamingDetails&id=\$\{encodeURIComponent\(broadcastId\)\}/);
  assert.match(runtime, /concurrentViewers/);
});

test("missing broadcast or count fails plainly, never a fake zero", () => {
  assert.match(runtime, /No active YouTube broadcast was found/);
  assert.match(runtime, /YouTube viewer count failed with status/);
  assert.match(runtime, /did not report a concurrent viewer count/);
  assert.match(host, /YouTube get viewer count is not connected/);
});
