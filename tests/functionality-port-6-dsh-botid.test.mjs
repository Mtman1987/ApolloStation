import test from "node:test"; import assert from "node:assert/strict"; import { readFileSync } from "node:fs";
const dsh = await import("../apps/discord-stream-hub/dist/orphan-embed-cleanup.js").catch(() => null);
const OWN = "111111111111111111", OTHER = "222222222222222222";
const msg = (id, authorId) => ({ id, channelId: "333333333333333333", authorId, authorBot: true, embeds: [{ title: "x is now LIVE on Twitch" }] });

test("DSH orphan cleanup fails closed when botId is unknown", async (t) => {
  if (!dsh) return t.skip("dist not built");
  for (const botId of [undefined, "", "   "]) {
    const plan = dsh.planDshOrphanEmbedCleanup({ credentialConfigured: true, botId, keepMessageIds: [], messages: [msg("1", OWN), msg("2", OTHER)] });
    assert.equal(plan.status, "skipped-unknown-bot"); assert.deepEqual(plan.deleteIds, []);
    assert.equal(dsh.isDshOrphanEmbedTarget(msg("1", OWN), botId), false);
  }
  // Executor must not even scan (let alone delete) without a known botId.
  let scanned = 0, deleted = 0;
  const r = await dsh.runDshOrphanCleanupStartup({ credentialConfigured: true, channelIds: ["333333333333333333"], keepMessageIds: [],
    scan: async () => { scanned++; return [msg("1", OTHER)]; }, deleteMessage: async () => { deleted++; } });
  assert.equal(r.status, "skipped-unknown-bot"); assert.equal(scanned, 0); assert.equal(deleted, 0);
});

test("DSH orphan cleanup with real botId deletes only own orphans, keeps tracked", async (t) => {
  if (!dsh) return t.skip("dist not built");
  const deleted = [];
  const r = await dsh.runDshOrphanCleanupStartup({ credentialConfigured: true, botId: OWN, channelIds: ["333333333333333333"], keepMessageIds: ["keep"],
    scan: async () => [msg("keep", OWN), msg("gone", OWN), msg("theirs", OTHER), msg("noauthor", undefined)],
    deleteMessage: async (c, id) => { deleted.push(id); } });
  assert.equal(r.status, "ready"); assert.deepEqual(deleted, ["gone"]); assert.equal(r.kept, 1);
  assert.equal(dsh.dshOrphanBotId("  " + OWN + " "), OWN); assert.equal(dsh.dshOrphanBotId(""), undefined);
});

test("live worker wires real bot identity into orphan startup, retryable when unknown", () => {
  const src = readFileSync(new URL("../apps/discord-stream-hub/src/live-worker.ts", import.meta.url), "utf8");
  assert.match(src, /moderationPort\(\)\.botIdentity\(tenantId\)/);
  assert.match(src, /startupServicesDisabled:!active, botId,/);
  assert.match(src, /skipped-unknown-bot.*orphanStartupRetryAt/s);
});
