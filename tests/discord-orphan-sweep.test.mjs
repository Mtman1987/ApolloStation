import test from "node:test";
import assert from "node:assert/strict";
import {
  classifyMessage,
  confirmPhraseForScope,
  estimateDurations,
  isDeletable,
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

test("orphan sweep all-bot: every SPMT bot / persona-webhook post, with keeps", () => {
  const botText = {
    id: "10", timestamp: old, author: { id: "111", username: "SPMT", bot: true },
    attachments: [], embeds: [],
  };
  const goLive = {
    ...botText, id: "11",
    embeds: [{ title: "someone is LIVE!", author: { name: "someone is now LIVE!" } }],
  };
  const personaWebhookText = {
    id: "12", timestamp: old, webhook_id: "999",
    author: { id: "999", username: "Stella", bot: true },
    attachments: [], embeds: [],
  };
  for (const raw of [botText, goLive, personaWebhookText, personaEmbed]) {
    const c = classifyMessage(raw, opts);
    assert.equal(isDeletable(c, "all-bot"), true, raw.id);
  }
  // Safe scope still only takes the self-clean categories.
  assert.equal(isDeletable(classifyMessage(botText, opts), "safe"), false);
  assert.equal(isDeletable(classifyMessage(personaEmbed, opts), "safe"), true);

  // Kept even in all-bot scope: pinned, gallery media, too fresh.
  const pinned = classifyMessage({ ...botText, pinned: true }, opts);
  assert.equal(pinned.category, "bot-pinned");
  assert.equal(isDeletable(pinned, "all-bot"), false);
  const media = classifyMessage(
    { ...botText, attachments: [{ filename: "special.gif" }] }, opts);
  assert.equal(media.mediaAttachment, true);
  assert.equal(isDeletable(media, "all-bot"), false);
  const fresh = classifyMessage(
    { ...botText, timestamp: new Date(nowMs - 60_000).toISOString() }, opts);
  assert.equal(fresh.category, "too-fresh");
  assert.equal(fresh.source, "bot");
  assert.equal(isDeletable(fresh, "all-bot"), false);
  // Voice notes are not media storage; they stay deletable.
  const voice = classifyMessage(
    { ...botText, attachments: [{ filename: "voice-reply.ogg" }] }, opts);
  assert.equal(isDeletable(voice, "all-bot"), true);
  // Walk-on shoutout text files are not gallery media (MT approved
  // deleting the two July 2026 files in #storage).
  const shoutout = classifyMessage(
    { ...botText, attachments: [{ filename: "walk-on-shoutout-94371378-van_braak-1783997696742.txt" }] }, opts);
  assert.equal(shoutout.mediaAttachment, false);
  assert.equal(isDeletable(shoutout, "all-bot"), true);
  assert.equal(isDeletable(shoutout, "safe"), false);

  // Never ours: humans, other bots, other webhooks.
  for (const raw of [
    { id: "13", timestamp: old, author: { id: "222", username: "mtman" }, attachments: [], embeds: [] },
    { id: "14", timestamp: old, author: { id: "333", username: "OtherBot", bot: true }, attachments: [], embeds: [] },
    { id: "15", timestamp: old, webhook_id: "888", author: { id: "888", username: "AlliedHook", bot: true }, attachments: [], embeds: [] },
  ]) {
    assert.equal(isDeletable(classifyMessage(raw, opts), "all-bot"), false, raw.id);
  }

  assert.equal(confirmPhraseForScope("safe"), "DELETE SAFE ORPHANS");
  assert.equal(confirmPhraseForScope("all-bot"), "DELETE ALL SPMT BOT MESSAGES");
});

test("orphan sweep delete: archived thread is unarchived, deleted in, re-archived", async () => {
  const { deleteSafe } = await import("../scripts/discord-orphan-sweep.mjs");
  const calls = [];
  let archived = true;
  const client = {
    async request(method, path, body) {
      calls.push(`${method} ${path} ${body ? JSON.stringify(body) : ""}`.trim());
      if (method === "GET") {
        return { status: 200, body: { thread_metadata: { archived, locked: false } } };
      }
      if (method === "PATCH") { archived = body.archived; return { status: 200, body: {} }; }
      if (method === "DELETE") return { status: archived ? 403 : 204, body: null };
      return { status: 500, body: null };
    },
  };
  const result = await deleteSafe(client, [
    { channelId: "77", messageId: "1", at: nowMs - 90 * 24 * 3600_000 },
    { channelId: "77", messageId: "2", at: nowMs - 90 * 24 * 3600_000 },
  ], {
    nowMs, maxDeletes: 10, deadlineMs: Date.now() + 60_000,
    channelMeta: new Map([["77", { type: 11 }]]),
    oldSleepMs: 0, fallbackSleepMs: 0,
  });
  assert.equal(result.deleted, 2);
  assert.equal(result.failed, 0);
  assert.equal(archived, true);
  assert.match(calls[1], /PATCH .*archived":false/);
  assert.match(calls[calls.length - 1], /PATCH .*archived":true/);
});
