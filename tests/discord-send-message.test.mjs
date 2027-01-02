import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { DiscordHandlers } from "../apps/streamweaver/dist/automation/subactions/PlatformHandlers.js";
import { bindAutomationHostServices } from "../apps/streamweaver/dist/automation/automation-host.js";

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

test("handler passes the tenant and optional embed to the host road", () => {
  assert.match(handlers, /sendDiscordMessage\(channelId, message, context\.tenantId, embedPayload\)/);
  assert.match(host, /discordSend\?: \(tenantId: string, channelId: string, message: string, embed\?: AutomationDiscordEmbed\)/);
  assert.match(host, /services\.discordSend\(requireTenant\(tenantId\), channelId, message, embed\)/);
  assert.match(consumer, /discordSend\?: \(tenantId: string, channelId: string, message: string, embed\?: AutomationDiscordEmbed\)/);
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

// Send as Embed (registry id 5001) used to fall back to plain text
// because no Apollo host bound an embed service. It now rides the
// same tenant grant road: embed set carries the donor embed shape,
// embed unset stays plain, and unbound fails plainly either way.
test("embed set carries description and color, unset stays plain, unbound fails plainly", async () => {
  const ctx = { tenantId: "tenant-a", userName: "chatter" };
  const step = { channelId: "123456789012345678", message: "hello embed" };

  bindAutomationHostServices({ discordSend: undefined });
  const unbound = await DiscordHandlers.handleDiscordSendMessage(
    { ...step, embed: true },
    ctx,
  );
  assert.equal(unbound.success, false);
  assert.match(unbound.error, /Discord message sending is not connected/);

  const calls = [];
  bindAutomationHostServices({
    discordSend: async (tenantId, channelId, message, embed) =>
      calls.push([tenantId, channelId, message, embed]),
  });
  try {
    const embedded = await DiscordHandlers.handleDiscordSendMessage(
      { ...step, embed: true },
      ctx,
    );
    assert.equal(embedded.success, true);
    assert.deepEqual(calls[0], [
      "tenant-a",
      "123456789012345678",
      "hello embed",
      { description: "hello embed", color: 0x5865f2 },
    ]);

    const colored = await DiscordHandlers.handleDiscordSendMessage(
      { ...step, embed: true, embedColor: 0xff0000 },
      ctx,
    );
    assert.equal(colored.success, true);
    assert.deepEqual(calls[1][3], { description: "hello embed", color: 0xff0000 });

    const plain = await DiscordHandlers.handleDiscordSendMessage(
      { ...step, embed: false },
      ctx,
    );
    assert.equal(plain.success, true);
    assert.deepEqual(calls[2], [
      "tenant-a",
      "123456789012345678",
      "hello embed",
      undefined,
    ]);
  } finally {
    bindAutomationHostServices({ discordSend: undefined });
  }
});

test("runtime posts an embeds array under the same checks", () => {
  // Same snowflake, length, desired-connection, grant, and
  // allowed-mentions discipline; only the payload shape changes.
  assert.match(runtime, /embed\?: \{ description: string; color: number \}/);
  assert.match(runtime, /Discord embed description must be 1-2000 characters/);
  assert.match(runtime, /Discord embed color must be a 24-bit RGB integer/);
  assert.match(runtime, /embeds: \[\{ description: embed\.description, color: embed\.color \}\]/);
  assert.match(runtime, /\{ content: message, allowed_mentions: \{ parse: \[\] \} \}/);
});
