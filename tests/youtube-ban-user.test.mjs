import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

// YouTube ban user reported not-connected even though the tenant's
// SPMT YouTube provider-chat grant (the one send/delete/timeout now
// ride) can insert a permanent liveChatBan. It now rides that same
// grant: POST liveChat/bans?part=snippet with type "permanent" and
// no banDurationSeconds (that field is temporary-only).
const read = (p) => readFile(new URL(`../${p}`, import.meta.url), "utf8");
const handlers = await read("apps/streamweaver/src/automation/subactions/PlatformHandlers.ts");
const host = await read("apps/streamweaver/src/automation/automation-host.ts");
const consumer = await read("apps/streamweaver/src/automation/automation-consumer.ts");
const runtime = await read("apps/streamweaver/src/provider-runtime.ts");

test("handler passes the tenant to the host road", () => {
  assert.match(handlers, /banYouTubeUser\(userId, context\.tenantId\)/);
  assert.match(host, /youtubeBan\?: \(tenantId: string, userId: string\)/);
  assert.match(host, /services\.youtubeBan\(requireTenant\(tenantId\), userId\)/);
  assert.match(consumer, /options\.youtubeBan/);
  // No fake not-connected fallback remains for ban user.
  assert.doesNotMatch(handlers, /notConnected\('YouTube', 'ban user'\)/);
});

test("runtime binds youtubeBan through the provider-chat grant", () => {
  assert.match(runtime, /\.\.\.\(youtubeBan \? \{ youtubeBan \} : \{\}\)/);
  assert.match(runtime, /const youtubeBan = options\.providerGrants && options\.allowProviderWrites === true/);
  assert.match(runtime, /type: "permanent", bannedUserDetails: \{ channelId: userId\.trim\(\) \}/);
});

test("invalid bans fail plainly, never fake success", () => {
  // The channel id is checked before any grant, a missing desired
  // connection / active live chat throws, and a non-ok YouTube
  // reply throws with its status.
  assert.match(runtime, /YouTube userId must be a channel id/);
  assert.match(runtime, /YouTube ban user failed with status/);
  assert.match(handlers, /userId is required for ban user/);
  assert.match(host, /YouTube ban user is not connected/);
});
