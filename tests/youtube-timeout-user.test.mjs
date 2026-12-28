import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

// YouTube timeout user reported not-connected even though the
// tenant's SPMT YouTube provider-chat grant (the one send/delete
// chat message now ride) can insert a temporary liveChatBan. It now
// rides that same grant: POST liveChat/bans?part=snippet.
const read = (p) => readFile(new URL(`../${p}`, import.meta.url), "utf8");
const handlers = await read("apps/streamweaver/src/automation/subactions/PlatformHandlers.ts");
const host = await read("apps/streamweaver/src/automation/automation-host.ts");
const consumer = await read("apps/streamweaver/src/automation/automation-consumer.ts");
const runtime = await read("apps/streamweaver/src/provider-runtime.ts");

test("handler passes the tenant to the host road", () => {
  assert.match(handlers, /timeoutYouTubeUser\(userId, duration, context\.tenantId\)/);
  assert.match(host, /youtubeTimeout\?: \(tenantId: string, userId: string, durationSeconds: number\)/);
  assert.match(host, /services\.youtubeTimeout\(requireTenant\(tenantId\), userId, durationSeconds\)/);
  assert.match(consumer, /options\.youtubeTimeout/);
  // No fake not-connected fallback remains for timeout user.
  assert.doesNotMatch(handlers, /notConnected\('YouTube', 'timeout user'\)/);
});

test("runtime binds youtubeTimeout through the provider-chat grant", () => {
  assert.match(runtime, /\.\.\.\(youtubeTimeout \? \{ youtubeTimeout \} : \{\}\)/);
  assert.match(runtime, /const youtubeTimeout = options\.providerGrants && options\.allowProviderWrites === true/);
  assert.match(runtime, /liveChat\/bans\?part=snippet/);
  assert.match(runtime, /type: "temporary", banDurationSeconds: String\(durationSeconds\), bannedUserDetails: \{ channelId: userId\.trim\(\) \}/);
});

test("invalid timeouts fail plainly, never fake success", () => {
  // Channel id and the 1-86400 second cap are checked before any
  // grant, a missing desired connection / active live chat throws,
  // and a non-ok YouTube reply throws with its status.
  assert.match(runtime, /YouTube userId must be a channel id/);
  assert.match(runtime, /YouTube timeout duration must be 1-86400 seconds/);
  assert.match(runtime, /YouTube timeout user failed with status/);
  assert.match(handlers, /userId is required for timeout user/);
  assert.match(host, /YouTube timeout user is not connected/);
});
