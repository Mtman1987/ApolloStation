import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

// Discord add/remove role reported not-connected even after send-message
// and send-DM got real host roads. They now ride the same SPMT Discord
// provider-chat grant: PUT/DELETE the member-role endpoint with the bot
// token (Discord still requires the bot to hold Manage Roles there).
const read = (p) => readFile(new URL(`../${p}`, import.meta.url), "utf8");
const handlers = await read("apps/streamweaver/src/automation/subactions/PlatformHandlers.ts");
const host = await read("apps/streamweaver/src/automation/automation-host.ts");
const consumer = await read("apps/streamweaver/src/automation/automation-consumer.ts");
const runtime = await read("apps/streamweaver/src/provider-runtime.ts");

test("handlers pass the tenant to the host road", () => {
  assert.match(handlers, /addDiscordRole\(guildId, userId, roleId, context\.tenantId\)/);
  assert.match(handlers, /removeDiscordRole\(guildId, userId, roleId, context\.tenantId\)/);
  assert.match(host, /discordRole\?: \(tenantId: string, operation: "add" \| "remove", guildId: string, userId: string, roleId: string\)/);
  assert.match(host, /services\.discordRole\(requireTenant\(tenantId\), "add", guildId, userId, roleId\)/);
  assert.match(host, /services\.discordRole\(requireTenant\(tenantId\), "remove", guildId, userId, roleId\)/);
  assert.match(consumer, /options\.discordRole/);
  // No fake not-connected fallback remains for role changes.
  assert.doesNotMatch(handlers, /notConnected\('Discord', 'add role'\)/);
  assert.doesNotMatch(handlers, /notConnected\('Discord', 'remove role'\)/);
});

test("runtime binds discordRole through the provider-chat grant", () => {
  assert.match(runtime, /\.\.\.\(discordRole \? \{ discordRole \} : \{\}\)/);
  assert.match(runtime, /const discordRole = options\.providerGrants && options\.allowProviderWrites === true/);
  assert.match(runtime, /discord\.com\/api\/v10\/guilds\/\$\{encodeURIComponent\(guildId\.trim\(\)\)\}\/members\/\$\{encodeURIComponent\(userId\.trim\(\)\)\}\/roles\/\$\{encodeURIComponent\(roleId\.trim\(\)\)\}/);
  assert.match(runtime, /method: operation === "add" \? "PUT" : "DELETE"/);
});

test("invalid role changes fail plainly, never fake success", () => {
  // All three snowflakes are checked before any grant is issued, and a
  // non-ok Discord reply (e.g. missing Manage Roles) throws with status.
  assert.match(runtime, /Discord guildId must be a guild snowflake id/);
  assert.match(runtime, /Discord userId must be a user snowflake id/);
  assert.match(runtime, /Discord roleId must be a role snowflake id/);
  assert.match(runtime, /Discord \$\{operation\} role failed with status/);
  assert.match(handlers, /guildId, userId, and roleId are required for add role/);
  assert.match(handlers, /guildId, userId, and roleId are required for remove role/);
});
