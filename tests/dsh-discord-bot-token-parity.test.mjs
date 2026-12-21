import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BotTokenDshDiscordGrantSource, loadDshLiveRuntimeConfig } from "../apps/discord-stream-hub/dist/index.js";
test("DSH Discord delivery uses shared bot token without Twitch", async () => {
  const grant = await new BotTokenDshDiscordGrantSource(" token ").getGrant({ tenantId: "spacemountainlive", capability: "messages:write" });
  assert.equal(grant.authorization, "Bot token");
});
test("DSH tenant config does not require Twitch provider", () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-"));
  const path = join(dir, "config.json");
  writeFileSync(path, JSON.stringify({ schemaVersion: 1, pollIntervalSeconds: 60, tenants: [{ tenantId: "spacemountainlive", discordProviderUserId: "12345", discordGuildIds: ["12345"], branding: { communityMemberName: "SpaceMountain" }, members: [] }] }));
  assert.equal(loadDshLiveRuntimeConfig(path).tenants[0].twitchProviderUserId, undefined);
});
