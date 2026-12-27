import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  LOST_SIGNAL_APP_STATE_PATH,
  LOST_SIGNAL_EGG_EVENT_TYPE,
  LOST_SIGNAL_FALLBACK_PACKETS,
  LOST_SIGNAL_TRANSMISSION_PATH,
  LostSignalTransmissionCooldown,
  generateLostSignalPacket,
  lostSignalFallbackPacket,
  lostSignalRecordFromEvents,
  parseLostSignalWinWrite,
} from "../apps/spacemountain-web/dist/lost-signal.js";

const page = readFileSync(new URL("../apps/spacemountain-web/assets/lost-signal.html", import.meta.url), "utf8");
const server = readFileSync(new URL("../apps/spacemountain-web/src/server.ts", import.meta.url), "utf8");

test("the Lost Signal game page is MT's spmt-live page, whole", () => {
  assert.match(page, /<title>SPMT \/\/ Lost Signal<\/title>/);
  assert.match(page, /<h1>The Lost Signal<\/h1>/);
  assert.match(page, /const DURATION=300000, HOLD_MS=1800;/);
  assert.match(page, /const baseTargets=\[27,63,84\], initialValues=\[46,35,54\];/);
  assert.match(page, /CARRIER \$\{String\.fromCharCode\(65\+index\)\}/);
  assert.match(page, /fetch\('\/api\/signal\/transmission'/);
  assert.match(page, /\/api\/app-state\/\$\{APP_ID\}\/\$\{NAMESPACE\}/);
  assert.match(page, /TRANSMITTER AUTHORIZATION RETAINED/);
  assert.match(page, /spmt:easter-egg-complete/);
});

test("the web host serves the page and both of its roads", () => {
  assert.match(server, /url\.pathname === "\/signal" \|\| url\.pathname === "\/signal\/"/);
  assert.match(server, /lost-signal\.html/);
  assert.match(server, /LOST_SIGNAL_TRANSMISSION_PATH/);
  assert.match(server, /LOST_SIGNAL_APP_STATE_PATH/);
  assert.match(server, /Receiver is still retuning/);
  assert.equal(LOST_SIGNAL_TRANSMISSION_PATH, "/api/signal/transmission");
  assert.equal(LOST_SIGNAL_APP_STATE_PATH, "/api/app-state/spacemountain-live/easter-eggs");
});

test("the retained fallback packets are the bootstrap's four, verbatim", () => {
  assert.equal(LOST_SIGNAL_FALLBACK_PACKETS.length, 4);
  assert.deepEqual(LOST_SIGNAL_FALLBACK_PACKETS[0].message, [
    "Hello.",
    "We've been trying to reach you regarding your spacecraft's extended warranty.",
    "Your vessel may qualify for—",
  ]);
  assert.match(LOST_SIGNAL_FALLBACK_PACKETS[1].message[0], /Your pizza is getting cold\./);
  assert.match(LOST_SIGNAL_FALLBACK_PACKETS[2].message[0], /Galactic Rewards points expire Friday\./);
  assert.match(LOST_SIGNAL_FALLBACK_PACKETS[3].message[0], /guest Wi-Fi password is guest1234\./);
  for (const packet of LOST_SIGNAL_FALLBACK_PACKETS) assert.equal(packet.fragments.length, 5);
  assert.equal(lostSignalFallbackPacket(0), LOST_SIGNAL_FALLBACK_PACKETS[0]);
  assert.equal(lostSignalFallbackPacket(1), LOST_SIGNAL_FALLBACK_PACKETS[1]);
  assert.equal(lostSignalFallbackPacket(6), LOST_SIGNAL_FALLBACK_PACKETS[2]);
});

test("packet generation proxies to StreamWeaver only with a service key, and throws without one", async () => {
  await assert.rejects(
    () => generateLostSignalPacket({ wins: 0, runSeed: "seed", env: {} }),
    /service key is not configured/,
  );
  const seen = [];
  const packet = { fragments: ["...one...", "...two...", "...three...", "...four...", "...five..."], message: ["A fresh packet."] };
  const result = await generateLostSignalPacket({
    wins: 3,
    runSeed: "seed-1",
    env: { SPMT_SYSTEM_KEY: "test-key", STREAMWEAVER_INTERNAL_URL: "https://streamweaver.example/" },
    fetchImpl: async (url, init) => {
      seen.push({ url, init });
      return { ok: true, status: 200, json: async () => ({ packet }) };
    },
  });
  assert.equal(result.source, "ai");
  assert.deepEqual(result.packet, packet);
  assert.equal(seen[0].url, "https://streamweaver.example/api/internal/lost-signal/transmission");
  assert.equal(seen[0].init.headers["x-spmt-key"], "test-key");
  assert.deepEqual(JSON.parse(seen[0].init.body), { wins: 3, runSeed: "seed-1" });
  await assert.rejects(
    () => generateLostSignalPacket({
      wins: 0,
      runSeed: "seed",
      env: { SPMT_SYSTEM_KEY: "test-key" },
      fetchImpl: async () => ({ ok: false, status: 502, json: async () => ({ error: "down" }) }),
    }),
    /down/,
  );
});

test("the transmission cooldown is one request per account per 12 seconds", () => {
  let now = 1_000_000;
  const cooldown = new LostSignalTransmissionCooldown(() => now);
  assert.equal(cooldown.tryAcquire("user-a"), true);
  assert.equal(cooldown.tryAcquire("user-a"), false);
  assert.equal(cooldown.tryAcquire("user-b"), true);
  now += 12_000;
  assert.equal(cooldown.tryAcquire("user-a"), true);
});

test("the egg record folds completion events the way the bootstrap read app-state", () => {
  const event = (payload) => ({ type: LOST_SIGNAL_EGG_EVENT_TYPE, payload });
  const { record, completions } = lostSignalRecordFromEvents([
    event({ schemaVersion: 1, userId: "user-1", egg: "signal", completed: true, wins: 1, discoveredAt: "2026-12-01T00:00:00.000Z", lastWonAt: "2026-12-01T00:00:00.000Z", source: "spmt-live-signal" }),
    event({ schemaVersion: 1, userId: "user-1", egg: "signal", completed: true, wins: 3, lastWonAt: "2026-12-20T00:00:00.000Z" }),
    event({ schemaVersion: 1, userId: "user-2", egg: "signal", completed: true, wins: 9 }),
    event({ schemaVersion: 1, userId: "user-1", egg: "rocket", completed: true, wins: 9 }),
    { type: "something.else", payload: { userId: "user-1", egg: "signal", completed: true, wins: 9 } },
  ], "user-1");
  assert.equal(completions, 2);
  assert.deepEqual(record, {
    completed: true,
    wins: 3,
    discoveredAt: "2026-12-01T00:00:00.000Z",
    lastWonAt: "2026-12-20T00:00:00.000Z",
    source: "spmt-live-signal",
  });
  const bare = lostSignalRecordFromEvents([event({ userId: "user-1", egg: "signal", completed: true })], "user-1");
  assert.equal(bare.record.wins, 1);
  const empty = lostSignalRecordFromEvents([], "user-1");
  assert.deepEqual(empty.record, { completed: false, wins: 0 });
});

test("only a completed signal win write is accepted from the game page", () => {
  const body = {
    schemaVersion: 1,
    revision: 2,
    data: { eggs: { signal: { completed: true, wins: 4, discoveredAt: "2026-12-01T00:00:00.000Z", lastWonAt: "2026-12-27T00:00:00.000Z", source: "spmt-live-signal" } } },
  };
  assert.deepEqual(parseLostSignalWinWrite(body), {
    wins: 4,
    discoveredAt: "2026-12-01T00:00:00.000Z",
    lastWonAt: "2026-12-27T00:00:00.000Z",
    source: "spmt-live-signal",
  });
  assert.equal(parseLostSignalWinWrite({ data: { eggs: { signal: { completed: false, wins: 4 } } } }), undefined);
  assert.equal(parseLostSignalWinWrite({ data: { eggs: { signal: { completed: true, wins: 0 } } } }), undefined);
  assert.equal(parseLostSignalWinWrite({ data: { eggs: { rocket: { completed: true, wins: 1 } } } }), undefined);
  assert.equal(parseLostSignalWinWrite(null), undefined);
});

test("a recorded win is published as the canonical egg completion event", () => {
  assert.match(server, /"idempotency-key": `egg:\$\{session\.actorId\}:signal:\$\{win\.wins\}`/);
  assert.match(server, /type: LOST_SIGNAL_EGG_EVENT_TYPE/);
  assert.match(server, /egg: "signal",\s*\n\s*completed: true,/);
});

test("the signal routes are awaited delegations, so their errors reach the host catch", () => {
  // The listener's try/catch only sees awaited delegations (the established
  // `return await` pattern); a bare `return fn()` lets a WebHostError escape
  // as an unhandled rejection and kills the process.
  assert.match(server, /return await lostSignalTransmission\(/);
  assert.match(server, /\? await lostSignalAppStateRead\(/);
  assert.match(server, /: await lostSignalAppStateWrite\(/);
});

test("the signal roads answer through the real host and the host stays alive", async () => {
  const { createSpaceMountainWebHost } = await import("../apps/spacemountain-web/dist/server.js");
  const host = createSpaceMountainWebHost({ spmtOrigin: "http://127.0.0.1:9", port: 0, host: "127.0.0.1" });
  await host.listen();
  const address = host.server.address();
  assert.ok(address && typeof address === "object");
  const base = `http://127.0.0.1:${address.port}`;
  try {
    const page = await fetch(`${base}/signal`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /The Lost Signal/);
    const denied = await fetch(`${base}/api/app-state/spacemountain-live/easter-eggs`);
    assert.equal(denied.status, 401);
    assert.match((await denied.json()).message, /SPMT sign-in required/);
    const crossOrigin = await fetch(`${base}/api/signal/transmission`, { method: "POST" });
    assert.equal(crossOrigin.status, 403);
    const alive = await fetch(`${base}/signal`);
    assert.equal(alive.status, 200, "the host must still answer after the error responses");
  } finally {
    await host.close();
  }
});
