import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

// Discord add-reaction reported not-connected even after send-message,
// send-DM, add/remove role, and create/delete channel got real host
// roads. It now rides the same SPMT Discord provider-chat grant: PUT
// the message reactions/@me endpoint with the bot token (Discord
// still requires the bot to hold Add Reactions in the channel).
const read = (p) => readFile(new URL(`../${p}`, import.meta.url), "utf8");
const handlers = await read("apps/streamweaver/src/automation/subactions/PlatformHandlers.ts");
const host = await read("apps/streamweaver/src/automation/automation-host.ts");
const consumer = await read("apps/streamweaver/src/automation/automation-consumer.ts");
const runtime = await read("apps/streamweaver/src/provider-runtime.ts");

test("handler passes the tenant to the host road", () => {
  assert.match(handlers, /addDiscordReaction\(channelId, messageId, emoji, context\.tenantId\)/);
  assert.match(host, /discordReaction\?: \(tenantId: string, channelId: string, messageId: string, emoji: string\)/);
  assert.match(host, /services\.discordReaction\(requireTenant\(tenantId\), channelId, messageId, emoji\)/);
  assert.match(consumer, /options\.discordReaction/);
  // No fake not-connected fallback remains for add reaction.
  assert.doesNotMatch(handlers, /notConnected\('Discord', 'add reaction'\)/);
});

test("runtime binds discordReaction through the provider-chat grant", () => {
  assert.match(runtime, /\.\.\.\(discordReaction \? \{ discordReaction \} : \{\}\)/);
  assert.match(runtime, /const discordReaction = options\.providerGrants && options\.allowProviderWrites === true/);
  assert.match(runtime, /discord\.com\/api\/v10\/channels\/\$\{encodeURIComponent\(channelId\.trim\(\)\)\}\/messages\/\$\{encodeURIComponent\(messageId\.trim\(\)\)\}\/reactions\/\$\{encodeURIComponent\(reaction\)\}\/@me/);
  assert.match(runtime, /method: "PUT"/);
  // Donor <:name:id> / <a:name:id> markup normalizes to name:id.
  assert.match(runtime, /const custom = emoji\.trim\(\)\.match/);
  assert.match(runtime, /const reaction = custom \? `\$\{custom\[1\]\}:\$\{custom\[2\]\}` : emoji\.trim\(\)/);
});

test("invalid reactions fail plainly, never fake success", () => {
  // Ids and emoji are checked before any grant is issued, and a
  // non-ok Discord reply (e.g. missing Add Reactions) throws.
  assert.match(runtime, /Discord channelId must be a channel snowflake id/);
  assert.match(runtime, /Discord messageId must be a message snowflake id/);
  assert.match(runtime, /Discord emoji must be a unicode emoji or a custom emoji as name:id/);
  assert.match(runtime, /Discord add reaction failed with status/);
  assert.match(handlers, /channelId, messageId, and emoji are required for add reaction/);
});
