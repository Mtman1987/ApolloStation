import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

// YouTube mod user reported not-connected even though the tenant's
// SPMT YouTube provider-chat grant (the one send/delete/timeout/ban
// now ride) can insert a liveChatModerator. It now rides that same
// grant: POST liveChat/moderators?part=snippet with
// snippet.moderatorDetails.channelId. YouTube requires the request
// be authorized by the owner of the live chat's channel.
const read = (p) => readFile(new URL(`../${p}`, import.meta.url), "utf8");
const handlers = await read("apps/streamweaver/src/automation/subactions/PlatformHandlers.ts");
const host = await read("apps/streamweaver/src/automation/automation-host.ts");
const consumer = await read("apps/streamweaver/src/automation/automation-consumer.ts");
const runtime = await read("apps/streamweaver/src/provider-runtime.ts");

test("handler passes the tenant to the host road", () => {
  assert.match(handlers, /modYouTubeUser\(userId, context\.tenantId\)/);
  assert.match(host, /youtubeMod\?: \(tenantId: string, userId: string\)/);
  assert.match(host, /services\.youtubeMod\(requireTenant\(tenantId\), userId\)/);
  assert.match(consumer, /options\.youtubeMod/);
  // No fake not-connected fallback remains for mod user.
  assert.doesNotMatch(handlers, /notConnected\('YouTube', 'mod user'\)/);
});

test("runtime binds youtubeMod through the provider-chat grant", () => {
  assert.match(runtime, /\.\.\.\(youtubeMod \? \{ youtubeMod \} : \{\}\)/);
  assert.match(runtime, /const youtubeMod = options\.providerGrants && options\.allowProviderWrites === true/);
  assert.match(runtime, /moderatorDetails: \{ channelId: userId\.trim\(\) \}/);
});

test("invalid mods fail plainly, never fake success", () => {
  // The channel id is checked before any grant, a missing desired
  // connection / active live chat throws, and a non-ok YouTube
  // reply throws with its status.
  assert.match(runtime, /YouTube userId must be a channel id/);
  assert.match(runtime, /YouTube mod user failed with status/);
  assert.match(handlers, /userId is required for mod user/);
  assert.match(host, /YouTube mod user is not connected/);
});
