import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const startNode = readFileSync(new URL("../scripts/hostless/start-node.mjs", import.meta.url), "utf8");

test("HearMeOut starts by default on Node 2 (parity bring-over)", () => {
  assert.match(startNode, /HEARMEOUT_ENABLED !== "0"/);
  assert.match(startNode, /\/tmp\/apollo-hearmeout-rooms\.db/);
  assert.match(startNode, /https:\/\/apollo-node-1\.hostless\.app/);
  assert.match(startNode, /apps\/hearmeout\/dist\/web-server\.js/);
});

test("explicit HearMeOut env still wins over defaults", () => {
  assert.match(startNode, /process\.env\.HEARMEOUT_ROOM_DATABASE_PATH\?\.trim\(\) \|\|/);
  assert.match(startNode, /process\.env\.SPMT_ORIGIN\?\.trim\(\) \|\|/);
});

test("HearMeOut binding defaults leave the worker credential as the only gate", () => {
  // Tenant / execution user / guild allowlist default in start-node; the
  // self-provisioned HEARMEOUT_WORKER_CREDENTIAL is the sole prerequisite
  // for Discord interactions + single-broadcast (no hand-minted values).
  assert.match(startNode, /HEARMEOUT_ACTIVITY_TENANT_ID\?\.trim\(\) \|\| "spacemountainlive"/);
  assert.match(startNode, /HEARMEOUT_BROADCAST_EXECUTION_USER_ID\?\.trim\(\) \|\| hearMeOutTenantId/);
  assert.match(startNode, /HEARMEOUT_DISCORD_GUILD_IDS\?\.trim\(\) \|\| process\.env\.DISCORD_GUILD_ID/);
  assert.match(startNode, /hearMeOutDiscordReady/);
  assert.match(startNode, /hearMeOutCredentialReady/);
});
