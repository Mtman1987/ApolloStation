import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

// YouTube get stream info reported not-connected even though the
// tenant's SPMT YouTube provider-chat grant (the one send/delete/
// timeout/ban/mod/unmod/viewer-count/set-title/set-description now
// ride) can read it. It now rides that same grant: one
// liveBroadcasts list (broadcastStatus=active,
// part=snippet,status,statistics) matched to the desired
// connection's channel gives id, title, description,
// lifeCycleStatus, and statistics.concurrentViewers. YouTube only
// reports concurrentViewers while the broadcast has active viewers
// and the owner has not hidden it, so an unreported count is null,
// never a fake zero. No active broadcast, or one without title or
// status, fails plainly.
const read = (p) => readFile(new URL(`../${p}`, import.meta.url), "utf8");
const handlers = await read("apps/streamweaver/src/automation/subactions/PlatformHandlers.ts");
const host = await read("apps/streamweaver/src/automation/automation-host.ts");
const consumer = await read("apps/streamweaver/src/automation/automation-consumer.ts");
const runtime = await read("apps/streamweaver/src/provider-runtime.ts");

test("handler passes the tenant to the host road", () => {
  assert.match(handlers, /getYouTubeStreamInfo\(context\.tenantId\)/);
  assert.match(handlers, /youtubeStreamTitle: streamInfo\.title/);
  assert.match(host, /youtubeStreamInfo\?: \(tenantId: string\) => Promise<AutomationYouTubeStreamInfo>/);
  assert.match(host, /services\.youtubeStreamInfo\(requireTenant\(tenantId\)\)/);
  assert.match(consumer, /options\.youtubeStreamInfo/);
  // No fake not-connected fallback remains for get stream info.
  assert.doesNotMatch(handlers, /notConnected\('YouTube', 'get stream info'\)/);
});

test("runtime binds youtubeStreamInfo through the provider-chat grant", () => {
  assert.match(runtime, /\.\.\.\(youtubeStreamInfo \? \{ youtubeStreamInfo \} : \{\}\)/);
  assert.match(runtime, /const youtubeStreamInfo = options\.providerGrants && options\.allowProviderWrites === true/);
  assert.match(runtime, /liveBroadcasts\?part=snippet,status,statistics&broadcastStatus=active/);
  assert.match(runtime, /broadcast\?\.status\?\.lifeCycleStatus/);
});

test("missing broadcast or fields fails plainly; unreported viewers are null", () => {
  assert.match(runtime, /No active YouTube broadcast was found/);
  assert.match(runtime, /did not report its title and status/);
  assert.match(runtime, /YouTube get stream info failed with status/);
  assert.match(runtime, /const viewerCount = Number\.isInteger\(count\) && count >= 0 \? count : null/);
  assert.match(host, /YouTube get stream info is not connected/);
});
