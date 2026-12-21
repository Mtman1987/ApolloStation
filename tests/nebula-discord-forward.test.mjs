import test from "node:test";
import assert from "node:assert/strict";
import { parseDiscordChatEnvelope } from "../apps/chat-gateway/dist/index.js";
import { sharedDiscordBotGrant, validateChatGatewayWorkerEnvironment } from "../apps/chat-gateway/dist/service.js";
import { validateNebulaArcadeProviderConfig } from "../apps/nebula-arcade/dist/index.js";
import { mergeNebulaRuntimeConfig, resolveNebulaServerTarget } from "../scripts/hostless/nebula-runtime-config.mjs";

const guildId = "111111111111111111";
const sharedConnection = { schemaVersion: 1, tenantId: "spacemountainlive", provider: "discord", connectionId: "apollo-shared-discord-bot", channelId: guildId, providerAccountId: guildId, desired: true };
const baseEnv = { SPMT_ORIGIN: "https://spmt.example", CHAT_GATEWAY_DATABASE_PATH: "/tmp/chat.sqlite", CHAT_GATEWAY_WORKER_CREDENTIAL: "x".repeat(32) };

function discordMessage(overrides = {}) {
  return { id: "222222222222222222", channel_id: "333333333333333333", guild_id: guildId, content: "spmt tag join", timestamp: "2026-12-20T00:00:00.000Z", author: { id: "444444444444444444", username: "player" }, ...overrides };
}

test("guild-wide Discord session accepts any channel in the home guild only", () => {
  const envelope = parseDiscordChatEnvelope(discordMessage(), sharedConnection);
  assert.equal(envelope.channelId, "333333333333333333");
  assert.equal(envelope.guildId, guildId);
  assert.equal(parseDiscordChatEnvelope(discordMessage({ guild_id: "999999999999999999" }), sharedConnection), undefined);
  const perChannel = { ...sharedConnection, connectionId: "oauth-discord", channelId: "333333333333333333" };
  assert.ok(parseDiscordChatEnvelope(discordMessage(), perChannel));
  assert.equal(parseDiscordChatEnvelope(discordMessage({ channel_id: "555555555555555555" }), perChannel), undefined);
});

test("shared Discord bot grant degrades unavailable without a token", () => {
  assert.equal(sharedDiscordBotGrant({ ...sharedConnection, connectionId: "other" }, "token"), undefined);
  assert.equal(sharedDiscordBotGrant(sharedConnection, undefined).status, "unavailable");
  assert.equal(sharedDiscordBotGrant(sharedConnection, "  ").status, "unavailable");
  const ready = sharedDiscordBotGrant(sharedConnection, " token ", Date.parse("2026-12-20T00:00:00.000Z"));
  assert.equal(ready.status, "ready");
  assert.equal(ready.accessToken, "token");
});

test("chat gateway bootstraps one guild-wide Discord connection, Twitch optional", () => {
  const checked = validateChatGatewayWorkerEnvironment({ ...baseEnv, DISCORD_BOT_TOKEN: "token", DISCORD_GUILD_ID: guildId });
  assert.deepEqual(checked.connections, [sharedConnection]);
  const absent = validateChatGatewayWorkerEnvironment({ ...baseEnv });
  assert.equal(absent.connections.length, 0);
  const existing = validateChatGatewayWorkerEnvironment({ ...baseEnv, DISCORD_BOT_TOKEN: "token", DISCORD_GUILD_ID: guildId, CHAT_GATEWAY_CONNECTIONS: JSON.stringify([{ ...sharedConnection, connectionId: "oauth-discord", channelId: "333333333333333333" }]) });
  assert.equal(existing.connections.length, 1);
  assert.equal(existing.connections[0].connectionId, "oauth-discord");
  const sandbox = validateChatGatewayWorkerEnvironment({ ...baseEnv, SPMT_RUNTIME_MODE: "sandbox", SPMT_OUTBOUND_MODE: "disabled", CHAT_GATEWAY_DATABASE_PATH: "/tmp/chat-sandbox.sqlite", DISCORD_BOT_TOKEN: "token", DISCORD_GUILD_ID: guildId });
  assert.equal(sandbox.connections.length, 0);
});

test("Nebula config carries guildWide/dashboard and shares Twitch state channel", () => {
  const config = validateNebulaArcadeProviderConfig({ schemaVersion: 1, revision: "test", tenants: [{ tenantId: "spacemountainlive", channels: [
    { provider: "discord", connectionId: "apollo-shared-discord-bot", channelId: guildId, stateChannelId: "mtman1987", enabledGameIds: ["tag"], guildWide: true, dashboardChannelId: "333333333333333333" },
    { provider: "twitch", connectionId: "apollo-shared-spacemountain-bot", channelId: "mtman1987", stateChannelId: "mtman1987", enabledGameIds: ["tag"] },
  ] }] });
  assert.equal(config.tenants[0].channels[0].guildWide, true);
  assert.equal(config.tenants[0].channels[0].dashboardChannelId, "333333333333333333");
  assert.equal(config.tenants[0].channels[0].stateChannelId, config.tenants[0].channels[1].stateChannelId);
  assert.throws(() => validateNebulaArcadeProviderConfig({ schemaVersion: 1, revision: "test", tenants: [{ tenantId: "t", channels: [{ provider: "discord", connectionId: "c", channelId: guildId, stateChannelId: "s", enabledGameIds: ["tag"], guildWide: "yes" }] }] }), /guildWide must be boolean/);
});

test("Discord-only server target and merge fill Discord-forward fields", () => {
  const discovered = { schemaVersion: 1, revision: "d", tenants: [{ tenantId: "spacemountainlive", channels: [
    { provider: "discord", connectionId: "apollo-shared-discord-bot", channelId: guildId, stateChannelId: "mtman1987", enabledGameIds: ["tag"], guildWide: true, dashboardChannelId: "333333333333333333" },
  ] }] };
  assert.deepEqual(resolveNebulaServerTarget(discovered, "spacemountainlive", "mtman1987"), { tenantId: "spacemountainlive", channelId: "mtman1987" });
  const saved = { schemaVersion: 1, revision: "s", tenants: [{ tenantId: "spacemountainlive", channels: [
    { provider: "discord", connectionId: "apollo-shared-discord-bot", channelId: guildId, stateChannelId: "mtman1987", enabledGameIds: ["tag"] },
  ] }] };
  const merged = mergeNebulaRuntimeConfig(saved, discovered);
  assert.equal(merged.tenants[0].channels[0].guildWide, true);
  assert.equal(merged.tenants[0].channels[0].dashboardChannelId, "333333333333333333");
});
