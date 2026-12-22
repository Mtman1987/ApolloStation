import test from "node:test";
import assert from "node:assert/strict";
import {
  classifyMessage,
  estimateDurations,
  scanChannel,
} from "../scripts/discord-orphan-sweep.mjs";

const nowMs = Date.parse("2026-12-22T20:00:00Z");
const cutoffMs = nowMs - 180 * 24 * 3600_000;
const opts = { botId: "111", cutoffMs, nowMs };
const old = new Date(nowMs - 30 * 24 * 3600_000).toISOString();

const personaEmbed = {
  id: "1", timestamp: old, author: { id: "111", username: "SPMT", bot: true },
  attachments: [], embeds: [{ author: { name: "Stella · spacemountainlive" } }],
};

test("orphan sweep: persona embed and voice note are the only safe deletes", () => {
  assert.equal(classifyMessage(personaEmbed, opts).category, "safe-persona-embed");
  assert.equal(classifyMessage({
    ...personaEmbed, id: "2", embeds: [],
    attachments: [{ filename: "voice-message.ogg" }],
  }, opts).category, "safe-voice-note");
  // Persona webhook post (username override) counts as ours.
  assert.equal(classifyMessage({
    ...personaEmbed, id: "3", webhook_id: "999",
    author: { id: "999", username: "Athena", bot: true },
  }, opts).category, "safe-persona-embed");
});

test("orphan sweep: gallery media, pinned, humans, other webhooks never safe", () => {
  assert.equal(classifyMessage({
    ...personaEmbed, attachments: [{ filename: "special.gif" }],
  }, opts).category, "bot-other");
  assert.equal(classifyMessage({ ...personaEmbed, pinned: true }, opts).category, "bot-pinned");
  assert.equal(classifyMessage({
    id: "4", timestamp: old, author: { id: "222", username: "mtman" },
    attachments: [], embeds: [{ author: { name: "Stella" } }],
  }, opts).category, "human");
  assert.equal(classifyMessage({
    ...personaEmbed, webhook_id: "888",
    author: { id: "888", username: "SomeOtherHook", bot: true },
  }, opts).category, "webhook-other");
  assert.equal(classifyMessage({
    ...personaEmbed, timestamp: new Date(nowMs - 60_000).toISOString(),
  }, opts).category, "too-fresh");
  assert.equal(classifyMessage({
    ...personaEmbed, timestamp: new Date(cutoffMs - 1000).toISOString(),
  }, opts).category, "before-cutoff");
});

test("orphan sweep: estimate is bulk for recent, paced singles for old", () => {
  const est = estimateDurations({ pages: 1000, safeRecent: 500, safeOld: 1000, bulkBatches: 5 });
  assert.equal(est.scanSeconds.fast, 100);
  assert.equal(est.deleteSeconds.fast, 5 * 0.5 + 1500);
  assert.equal(est.deleteSeconds.slow, 5 * 1.5 + 2000);
});

test("orphan sweep: scan paginates before-cursor and stops at cutoff", async () => {
  const page = (startId, count, atMs) => Array.from({ length: count }, (_, i) => ({
    id: String(startId - i),
    timestamp: new Date(atMs - i * 1000).toISOString(),
    author: { id: "222", username: "mtman" }, attachments: [], embeds: [],
  }));
  const calls = [];
  const client = {
    async request(method, path) {
      calls.push(path);
      if (!path.includes("before=")) {
        return { status: 200, body: [personaEmbed, ...page(5000, 99, nowMs - 3600_000)] };
      }
      return { status: 200, body: page(4000, 3, cutoffMs - 10_000) };
    },
  };
  const stats = await scanChannel(
    client, { id: "42", name: "storage", type: 0 },
    { botId: "111", cutoffMs, nowMs, deadlineMs: Date.now() + 60_000 });
  assert.equal(stats.complete, true);
  assert.equal(stats.pages, 2);
  assert.equal(stats.safe.length, 1);
  assert.equal(stats.categories.human, 99);
  assert.match(calls[1], /before=4902/);
});
