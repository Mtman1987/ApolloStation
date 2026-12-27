import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

// Discord send-message had a host road (sendDiscordMessage) that no
// Apollo runtime ever bound, so the sub-action always failed as not
// connected. Provider-runtime now binds it to the tenant's SPMT
// Discord provider-chat grant -- the same grant Chat Gateway sends
// with, whose access token is the bot token.
const read = (p) => readFile(new URL(`../${p}`, import.meta.url), "utf8");
const handlers = await read("apps/streamweaver/src/automation/subactions/PlatformHandlers.ts");
const host = await read("apps/streamweaver/src/automation/automation-host.ts");
const consumer = await read("apps/streamweaver/src/automation/automation-consumer.ts");
const runtime = await read("apps/streamweaver/src/provider-runtime.ts");

test("handler passes the tenant to the host road", () => {
  assert.match(handlers, /sendDiscordMessage\(channelId, message, context\.tenantId\)/);
  assert.match(host, /discordSend\?: \(tenantId: string, channelId: string, message: string\)/);
  assert.match(host, /services\.discordSend\(requireTenant\(tenantId\), channelId, message\)/);
  assert.match(consumer, /options\.discordSend/);
});

test("runtime binds discordSend through the provider-chat grant", () => {
  assert.match(runtime, /\.\.\.\(discordSend \? \{ discordSend \} : \{\}\)/);
  assert.match(runtime, /issueProviderGrant\(tenantId, "discord", connection\.providerAccountId \?\? connection\.channelId, "provider-chat", \["gateway", "messages:write"\], 300\)/);
  assert.match(runtime, /discord\.com\/api\/v10\/channels\//);
  assert.match(runtime, /authorization: `Bot \$\{grant\.credential\.accessToken\}`/);
  // Only a desired Discord connection for the tenant, and only when
  // live provider writes are allowed.
  assert.match(runtime, /candidate\.provider === "discord" && candidate\.desired/);
  assert.match(runtime, /options\.providerGrants && options\.allowProviderWrites === true/);
});

test("invalid sends fail plainly, never fake success", () => {
  // Snowflake channel id and Discord's 2000-character cap are checked
  // before any grant is issued; a non-ok Discord reply throws.
  assert.match(runtime, /message\.length > 2000/);
  assert.match(runtime, /Discord message send failed with status/);
  assert.match(runtime, /allowed_mentions: \{ parse: \[\] \}/);
});
