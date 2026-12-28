import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

// YouTube unban user reported not-connected, and it could not simply
// ride the provider-chat grant like the rest of the family:
// liveChatBans has only insert and delete (no list road), and delete
// takes the ban id insert returned, not the banned channel id. So
// ban user now records that id in the StreamWeaver database at ban
// time, and unban deletes by the recorded id on the same grant.
// Bans made outside Apollo have no recorded id and fail plainly.
const read = (p) => readFile(new URL(`../${p}`, import.meta.url), "utf8");
const handlers = await read("apps/streamweaver/src/automation/subactions/PlatformHandlers.ts");
const host = await read("apps/streamweaver/src/automation/automation-host.ts");
const consumer = await read("apps/streamweaver/src/automation/automation-consumer.ts");
const runtime = await read("apps/streamweaver/src/provider-runtime.ts");
const store = await read("apps/streamweaver/src/youtube-ban-store.ts");

test("handler passes the tenant to the host road", () => {
  assert.match(handlers, /unbanYouTubeUser\(userId, context\.tenantId\)/);
  assert.match(host, /youtubeUnban\?: \(tenantId: string, userId: string\)/);
  assert.match(host, /services\.youtubeUnban\(requireTenant\(tenantId\), userId\)/);
  assert.match(consumer, /options\.youtubeUnban/);
  // No fake not-connected fallback remains for unban user.
  assert.doesNotMatch(handlers, /notConnected\('YouTube', 'unban user'\)/);
});

test("ban records the id insert returned; unban deletes by it", () => {
  assert.match(runtime, /this\.youtubeBans\.recordBan\(tenantId, userId, ban\.id/);
  assert.match(runtime, /const youtubeUnban = options\.providerGrants && options\.allowProviderWrites === true/);
  assert.match(runtime, /\.\.\.\(youtubeUnban \? \{ youtubeUnban \} : \{\}\)/);
  assert.match(runtime, /liveChat\/bans\?id=\$\{encodeURIComponent\(banId\)\}/);
  assert.match(runtime, /this\.youtubeBans\.forgetBan\(tenantId, userId\)/);
  assert.match(store, /CREATE TABLE IF NOT EXISTS youtube_live_chat_bans/);
  assert.match(store, /PRIMARY KEY\(tenant_id, user_id\)/);
});

test("unrecorded or invalid unbans fail plainly, never fake success", () => {
  // No recorded ban id throws before any grant; a non-ok YouTube
  // reply throws with its status and keeps the recorded id.
  assert.match(runtime, /No Apollo-recorded YouTube ban was found for this user/);
  assert.match(runtime, /YouTube unban user failed with status/);
  assert.match(runtime, /did not report a ban id, so this ban cannot be lifted from Apollo/);
  assert.match(handlers, /userId is required for unban user/);
  assert.match(host, /YouTube unban user is not connected/);
});
