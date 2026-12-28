import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

// Discord create/delete channel reported not-connected even after
// send-message, send-DM, and add/remove role got real host roads.
// They now ride the same SPMT Discord provider-chat grant: POST the
// guild channels endpoint / DELETE the channel endpoint with the bot
// token (Discord still requires the bot to hold Manage Channels).
const read = (p) => readFile(new URL(`../${p}`, import.meta.url), "utf8");
const handlers = await read("apps/streamweaver/src/automation/subactions/PlatformHandlers.ts");
const host = await read("apps/streamweaver/src/automation/automation-host.ts");
const consumer = await read("apps/streamweaver/src/automation/automation-consumer.ts");
const runtime = await read("apps/streamweaver/src/provider-runtime.ts");

test("handlers pass the tenant to the host road", () => {
  assert.match(handlers, /createDiscordChannel\(guildId, channelName, channelType, context\.tenantId\)/);
  assert.match(handlers, /deleteDiscordChannel\(channelId, context\.tenantId\)/);
  assert.match(host, /discordChannel\?: \(tenantId: string, operation: "create" \| "delete", guildId: string, channelName: string, channelType: string, channelId: string\)/);
  assert.match(host, /services\.discordChannel\(requireTenant\(tenantId\), "create", guildId, channelName, channelType, ""\)/);
  assert.match(host, /services\.discordChannel\(requireTenant\(tenantId\), "delete", "", "", "", channelId\)/);
  assert.match(consumer, /options\.discordChannel/);
  // No fake not-connected fallback remains for channel changes.
  assert.doesNotMatch(handlers, /notConnected\('Discord', 'create channel'\)/);
  assert.doesNotMatch(handlers, /notConnected\('Discord', 'delete channel'\)/);
});

test("runtime binds discordChannel through the provider-chat grant", () => {
  assert.match(runtime, /\.\.\.\(discordChannel \? \{ discordChannel \} : \{\}\)/);
  assert.match(runtime, /const discordChannel = options\.providerGrants && options\.allowProviderWrites === true/);
  assert.match(runtime, /discord\.com\/api\/v10\/guilds\/\$\{encodeURIComponent\(guildId\.trim\(\)\)\}\/channels/);
  assert.match(runtime, /discord\.com\/api\/v10\/channels\/\$\{encodeURIComponent\(channelId\.trim\(\)\)\}/);
  // Donor discord.js type names map to Discord's numeric REST types.
  assert.match(runtime, /GUILD_TEXT: 0, GUILD_VOICE: 2, GUILD_CATEGORY: 4/);
  assert.match(runtime, /body: JSON\.stringify\(\{ name: channelName\.trim\(\), type: numericType \}\)/);
});

test("invalid channel changes fail plainly, never fake success", () => {
  // Ids, name, and type are checked before any grant is issued, and a
  // non-ok Discord reply (e.g. missing Manage Channels) throws.
  assert.match(runtime, /Discord guildId must be a guild snowflake id/);
  assert.match(runtime, /Discord channelId must be a channel snowflake id/);
  assert.match(runtime, /Discord channelName must be 1-100 characters/);
  assert.match(runtime, /is not a known guild channel type/);
  assert.match(runtime, /Discord \$\{operation\} channel failed with status/);
  assert.match(handlers, /guildId and channelName are required for create channel/);
  assert.match(handlers, /channelId is required for delete channel/);
});
