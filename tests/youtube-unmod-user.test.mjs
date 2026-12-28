import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

// YouTube unmod user reported not-connected even though the tenant's
// SPMT YouTube provider-chat grant (the one send/delete/timeout/ban/
// mod now ride) can list and delete liveChatModerators. It now rides
// that same grant: GET liveChat/moderators?part=snippet&liveChatId=
// to find the moderator id for the channel, then DELETE
// liveChat/moderators?id=. YouTube requires the request be
// authorized by the owner of the live chat's channel. (Unban has no
// such road: liveChatBans has no list method, only insert/delete by
// ban id, so it stays unbound until ban ids are stored.)
const read = (p) => readFile(new URL(`../${p}`, import.meta.url), "utf8");
const handlers = await read("apps/streamweaver/src/automation/subactions/PlatformHandlers.ts");
const host = await read("apps/streamweaver/src/automation/automation-host.ts");
const consumer = await read("apps/streamweaver/src/automation/automation-consumer.ts");
const runtime = await read("apps/streamweaver/src/provider-runtime.ts");

test("handler passes the tenant to the host road", () => {
  assert.match(handlers, /unmodYouTubeUser\(userId, context\.tenantId\)/);
  assert.match(host, /youtubeUnmod\?: \(tenantId: string, userId: string\)/);
  assert.match(host, /services\.youtubeUnmod\(requireTenant\(tenantId\), userId\)/);
  assert.match(consumer, /options\.youtubeUnmod/);
  // No fake not-connected fallback remains for unmod user.
  assert.doesNotMatch(handlers, /notConnected\('YouTube', 'unmod user'\)/);
});

test("runtime binds youtubeUnmod through the provider-chat grant", () => {
  assert.match(runtime, /\.\.\.\(youtubeUnmod \? \{ youtubeUnmod \} : \{\}\)/);
  assert.match(runtime, /const youtubeUnmod = options\.providerGrants && options\.allowProviderWrites === true/);
  assert.match(runtime, /liveChat\/moderators\?part=snippet&liveChatId=/);
  assert.match(runtime, /moderatorDetails\?\.channelId === userId\.trim\(\)/);
  assert.match(runtime, /liveChat\/moderators\?id=\$\{encodeURIComponent\(moderatorId\)\}/);
});

test("invalid unmods fail plainly, never fake success", () => {
  assert.match(runtime, /YouTube userId must be a channel id/);
  assert.match(runtime, /YouTube moderator list failed with status/);
  assert.match(runtime, /not a moderator of this YouTube live chat/);
  assert.match(runtime, /YouTube unmod user failed with status/);
  assert.match(handlers, /userId is required for unmod user/);
  assert.match(host, /YouTube unmod user is not connected/);
});
