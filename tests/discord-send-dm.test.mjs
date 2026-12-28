import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

// Discord send-DM reported not-connected even after send-message got a
// real host road. It now rides the same SPMT Discord provider-chat
// grant: open (or reuse) the recipient's DM channel, then post into it.
const read = (p) => readFile(new URL(`../${p}`, import.meta.url), "utf8");
const handlers = await read("apps/streamweaver/src/automation/subactions/PlatformHandlers.ts");
const host = await read("apps/streamweaver/src/automation/automation-host.ts");
const consumer = await read("apps/streamweaver/src/automation/automation-consumer.ts");
const runtime = await read("apps/streamweaver/src/provider-runtime.ts");

test("handler passes the tenant to the host road", () => {
  assert.match(handlers, /sendDiscordDM\(userId, message, context\.tenantId\)/);
  assert.match(host, /discordSendDM\?: \(tenantId: string, userId: string, message: string\)/);
  assert.match(host, /services\.discordSendDM\(requireTenant\(tenantId\), userId, message\)/);
  assert.match(consumer, /options\.discordSendDM/);
  // No fake not-connected fallback remains for send DM.
  assert.doesNotMatch(handlers, /notConnected\('Discord', 'send DM'\)/);
});

test("runtime binds discordSendDM through the provider-chat grant", () => {
  assert.match(runtime, /\.\.\.\(discordSendDM \? \{ discordSendDM \} : \{\}\)/);
  assert.match(runtime, /const discordSendDM = options\.providerGrants && options\.allowProviderWrites === true/);
  // Two-call bot DM: open the DM channel, then post into it.
  assert.match(runtime, /discord\.com\/api\/v10\/users\/@me\/channels/);
  assert.match(runtime, /recipient_id: userId\.trim\(\)/);
  assert.match(runtime, /discord\.com\/api\/v10\/channels\/\$\{encodeURIComponent\(dmChannel\.id\)\}\/messages/);
});

test("invalid DMs fail plainly, never fake success", () => {
  // Snowflake user id and Discord's 2000-character cap are checked
  // before any grant is issued; non-ok Discord replies throw, and a
  // DM channel reply without a usable id throws instead of posting
  // nowhere.
  assert.match(runtime, /Discord userId must be a user snowflake id/);
  assert.match(runtime, /Discord DM channel open failed with status/);
  assert.match(runtime, /Discord DM channel open returned no usable channel id/);
  assert.match(runtime, /Discord DM send failed with status/);
});
