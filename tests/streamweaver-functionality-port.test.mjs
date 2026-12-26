import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  StreamWeaverCommunityStore,
  StreamWeaverKokoroTts,
  StreamWeaverRewardRuntime,
  SqliteStreamWeaverEconomyStore,
  resolveStreamWeaverKokoroOrigin,
} from "../apps/streamweaver/dist/index.js";

const wav = Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(40)]);
const wavResponse = () => new Response(wav, { headers: { "content-type": "audio/wav" } });

test("Kokoro falls back only when the worker rejects the voice itself", async () => {
  const voices = [];
  const tts = new StreamWeaverKokoroTts({
    origin: "http://stellar-kokoro:8080",
    fetchImpl: async (url, init) => {
      assert.equal(String(url), "http://stellar-kokoro:8080/v1/audio/speech");
      const body = JSON.parse(init.body);
      voices.push(body.voice);
      assert.equal(body.input, "Hello everyone!");
      return body.voice === "af_heart" ? wavResponse() : new Response("no", { status: 422 });
    },
  });
  const result = await tts.synthesize("Hello Kappa everyone!", "kokoro:af_bella");
  assert.equal(result.ok, true);
  assert.equal(result.voice, "kokoro:af_heart");
  assert.equal(result.usedFallback, true);
  assert.deepEqual(voices, ["af_bella", "af_heart"]);
  assert.match(result.audioDataUri, /^data:audio\/wav;base64,/);
});

test("Kokoro does not multiply a worker outage across voices and cools down", async () => {
  let calls = 0;
  let now = 1_000_000;
  const tts = new StreamWeaverKokoroTts({
    now: () => now,
    fetchImpl: async () => { calls++; return new Response("down", { status: 503 }); },
  });
  const failed = await tts.synthesize("Hello", "kokoro:af_heart");
  assert.equal(failed.ok, false);
  assert.equal(calls, 1, "a 5xx describes the worker, not the voice");
  assert.equal(tts.status().coolingDownSeconds, 60);
  const cooled = await tts.synthesize("Hello again", "kokoro:af_heart");
  assert.equal(cooled.ok, false);
  assert.equal(calls, 1, "cooldown suppresses repeat worker calls");
  now += 61_000;
  await tts.synthesize("Hello again", "kokoro:af_heart");
  assert.equal(calls, 2);
});

test("Kokoro strict voice, queue bound, invalid audio and unsafe origins", async () => {
  assert.equal(resolveStreamWeaverKokoroOrigin("https://tts.example.com:8080"), "http://127.0.0.1:8080");
  assert.equal(resolveStreamWeaverKokoroOrigin("http://127.0.0.1:9000"), "http://127.0.0.1:8080");
  assert.equal(resolveStreamWeaverKokoroOrigin("http://stellar-kokoro:8080"), "http://stellar-kokoro:8080");

  let calls = 0;
  const strict = new StreamWeaverKokoroTts({
    fetchImpl: async () => { calls++; return new Response("no", { status: 404 }); },
  });
  assert.equal((await strict.synthesize("Hello", "kokoro:af_bella", true)).ok, false);
  assert.equal(calls, 1, "strict voice tests never substitute another voice");
  assert.equal((await strict.synthesize("Hello", "deepgram:aura-2:athena")).ok, false);
  assert.equal(calls, 1, "non-Kokoro voices are not sent to the Kokoro worker");

  const invalid = new StreamWeaverKokoroTts({
    fetchImpl: async () => new Response("not audio", { headers: { "content-type": "audio/wav" } }),
  });
  assert.equal((await invalid.synthesize("Hello")).ok, false);

  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const queued = new StreamWeaverKokoroTts({
    maxPending: 1,
    fetchImpl: async () => { await gate; return wavResponse(); },
  });
  const first = queued.synthesize("First");
  const overflow = await queued.synthesize("Second");
  assert.equal(overflow.ok, false);
  assert.match(overflow.failure, /queue is full/);
  release();
  assert.equal((await first).ok, true);
});

test("tenant community state snapshots, restores after restart, and refuses silent overwrite", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "sw-tenant-state-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = new StreamWeaverCommunityStore(join(dir, "source.db"));
  t.after(() => source.close());
  await source.savePartner("tenant-a", { id: "partner-1", name: "Partner", kind: "partner", imageUrl: "", inviteUrl: "https://example.org/invite" });
  source.saveRedeem("tenant-a", { id: "hydrate", title: "Hydrate", price: 100, award: 5, acceptance: "either", firstPerStream: false, text: "Drink {user}", mediaUrl: "", enabled: true, rewardId: "" });
  source.saveSettings("tenant-a", { welcomeEnabled: true, welcomeText: "Welcome {user}" });
  source.checkin("tenant-a", "viewer-1", "partner-1", "twitch", "checkin-1");
  source.recordWatchtime("tenant-a", "twitch", [{ id: "viewer-1", username: "viewer" }], 60_000);
  await source.savePartner("tenant-b", { id: "other", name: "Other", kind: "crew", imageUrl: "", inviteUrl: "" });

  const snapshot = JSON.parse(JSON.stringify(source.snapshotTenantState("tenant-a")));
  assert.equal(snapshot.kind, "streamweaver.community-tenant-state");
  assert.match(snapshot.checksum, /^[a-f0-9]{64}$/);

  const restored = new StreamWeaverCommunityStore(join(dir, "restored.db"));
  t.after(() => restored.close());
  const counts = restored.restoreTenantState(snapshot);
  assert.equal(counts.checkins, 1);
  assert.deepEqual(restored.partners("tenant-a").map((p) => p.id), ["partner-1"]);
  assert.deepEqual(restored.redeems("tenant-a").map((r) => r.id), ["hydrate"]);
  assert.equal(restored.settings("tenant-a").welcomeEnabled, true);
  assert.equal(restored.checkinStats("tenant-a").users[0].count, 1);
  assert.equal(restored.watchtime("tenant-a", "twitch", "viewer-1").minutes, 1);
  assert.deepEqual(restored.partners("tenant-b"), [], "restore carries only the snapshotted tenant");

  assert.throws(() => restored.restoreTenantState(snapshot), /already has community state/);
  const tampered = { ...snapshot, config: snapshot.config.map((row) => ({ ...row, body: "{}" })) };
  assert.throws(() => restored.restoreTenantState(tampered, { replace: true }), /checksum/);
  assert.deepEqual(restored.partners("tenant-a").map((p) => p.id), ["partner-1"], "a bad snapshot changes nothing");
  restored.restoreTenantState(snapshot, { replace: true });
  assert.deepEqual(restored.snapshotTenantState("tenant-a").checksum, snapshot.checksum);
});

test("pending SPMT rewards reconcile after restart exactly once, bounded and aged", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "sw-reward-reconcile-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const economy = new SqliteStreamWeaverEconomyStore(join(dir, "state.db"));
  t.after(() => economy.close());
  const pending = (requestId, createdAt) => economy.putReceipt("tenant", {
    operationId: `reward:${requestId}`,
    kind: "redeem",
    createdAt,
    result: {
      userId: "viewer", rewardId: "hydrate", currency: "spmt", cost: 10, localAward: 25,
      state: "pending", message: "", presentation: { title: "Hydrate", text: "Drink", mediaUrl: "" },
    },
  });
  pending("old-request", new Date(Date.now() - 120_000).toISOString());
  pending("recent-request", new Date().toISOString());

  const spends = [];
  let failOnce = true;
  const client = {
    getXpSupply: async () => ({ spendableSupply: 100_000 }),
    spendXp: async (tenantId, userId, amount, eventType, idempotencyKey) => {
      spends.push(idempotencyKey);
      if (failOnce) { failOnce = false; throw new Error("response lost"); }
      return {};
    },
  };
  const runtime = new StreamWeaverRewardRuntime(economy, client);

  const first = await runtime.reconcilePending("tenant");
  assert.deepEqual(first, { attempted: 1, completed: 0, rejected: 0, stillPending: 1, skippedRecent: 1 });
  assert.equal(economy.getWallet("tenant", "viewer").balance, 0, "ambiguous spend awards nothing yet");

  const second = await runtime.reconcilePending("tenant");
  assert.deepEqual(second, { attempted: 1, completed: 1, rejected: 0, stillPending: 0, skippedRecent: 1 });
  assert.equal(economy.getWallet("tenant", "viewer").balance, 25);
  assert.deepEqual(spends, ["reward:old-request", "reward:old-request"], "retries reuse the original spend key");

  const third = await runtime.reconcilePending("tenant", { minAgeMs: 0 });
  assert.equal(third.completed, 1, "the recent receipt settles once aged in");
  assert.equal(economy.getWallet("tenant", "viewer").balance, 50, "each pending reward awards once");
  assert.deepEqual(await runtime.reconcilePending("tenant", { minAgeMs: 0 }),
    { attempted: 0, completed: 0, rejected: 0, stillPending: 0, skippedRecent: 0 });
  assert.deepEqual(economy.listReceipts("tenant", "redeem").map((r) => r.result.state), ["complete", "complete"]);
  assert.deepEqual(economy.listReceipts("tenant-other", "redeem"), []);
});
