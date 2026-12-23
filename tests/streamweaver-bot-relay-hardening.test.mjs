import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { SqliteStreamWeaverBotRelayStore, StreamWeaverBotRelayConsumer, detectBotRelayRequest, extractRelayQuotedSegments, preserveRelayQuotedSegments, sanitizeRelayText } from "../apps/streamweaver/dist/index.js";

function message(overrides = {}) {
  return { schemaVersion: 1, tenantId: "tenant-a", provider: "discord", connectionId: "discord-a", channelId: "11111", messageId: "msg-1", text: "hello", occurredAt: "2026-08-29T12:00:00.000Z", actor: { providerUserId: "user-a", canonicalUserId: "canonical-a", username: "mtman", displayName: "MT", isBot: false, roles: ["member"] }, mentions: [], ...overrides };
}
function delivery(value, id) { return { schemaVersion: 1, deliveryId: id, consumerId: "streamweaver.bot-relay", message: value, attempts: 0 }; }

// tenant-a: MT owns Athena. tenant-b: fatkid owns Scarlett.
const directory = {
  get(tenantId) {
    if (tenantId === "tenant-a") return { ownerCanonicalUserId: "canonical-a", displayName: "Athena", aliases: ["athena"], botAccountNames: ["athenabot87"], homeChannelIds: ["11111"] };
    if (tenantId === "tenant-b") return { ownerCanonicalUserId: "canonical-b", displayName: "Scarlett", aliases: ["scarlett"], botAccountNames: ["scarlettbot"], homeChannelIds: ["22222"] };
    return undefined;
  },
  listTenantIds: () => ["tenant-a", "tenant-b"],
  homeConnections: (tenantId) => tenantId === "tenant-b"
    ? [{ provider: "discord", connectionId: "discord-b", channelId: "22222" }]
    : [{ provider: "discord", connectionId: "discord-a", channelId: "11111" }],
};

function harness() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "apollo-relay-"));
  const sent = [];
  const store = new SqliteStreamWeaverBotRelayStore(path.join(dir, "relay.sqlite"));
  const consumer = new StreamWeaverBotRelayConsumer(store, { send: async (outbound) => { sent.push(outbound); return { providerMessageId: `sent-${sent.length}` }; } }, directory);
  return { dir, sent, store, consumer, close() { store.close(); rmSync(dir, { recursive: true, force: true }); } };
}

const fatkidHome = () => message({ tenantId: "tenant-b", connectionId: "discord-b", channelId: "22222", messageId: "seen-b", actor: { providerUserId: "user-b", canonicalUserId: "canonical-b", username: "fatkid4ev4", displayName: "fatkid", isBot: false, roles: ["broadcaster"] } });

test("relay parsing is explicit-address only and preserves quoted spans", () => {
  assert.deepEqual(detectBotRelayRequest("Athena, ask Scarlett to ask how long before he's ready"), { target: "scarlett", message: "how long before he's ready", explicit: false });
  assert.deepEqual(detectBotRelayRequest("!relay @scarlett keep “This EXACT”"), { target: "scarlett", message: "keep “This EXACT”", explicit: true });
  assert.equal(detectBotRelayRequest("tell mama I said hi"), undefined);
  assert.equal(detectBotRelayRequest("I tell mama hi every day"), undefined);
  assert.deepEqual(extractRelayQuotedSegments("keep “This EXACT” and 'that too'"), ["“This EXACT”", "'that too'"]);
  assert.equal(preserveRelayQuotedSegments('keep "EXACT"', 'keep "changed"'), 'keep "EXACT"');
  assert.equal(sanitizeRelayText("see https://evil.example @everyone now"), "see [link removed] @\u200beveryone now");
});

test("owner addressing own bot relays first contact into recipient home, !reply routes back", async () => {
  const h = harness();
  try {
    await h.consumer.deliver(delivery(fatkidHome(), "seen-b"));
    const source = message({ messageId: "relay-a", text: "Athena, ask Scarlett to ask how long before he's ready", occurredAt: "2026-08-29T12:01:00.000Z" });
    assert.equal(h.consumer.willHandle(source), true);
    await h.consumer.deliver(delivery(source, "relay-a"));
    // First contact lands in fatkid's own home channel via his tenant, no DM gate.
    assert.equal(h.sent[0].tenantId, "tenant-b");
    assert.equal(h.sent[0].channelId, "22222");
    assert.match(h.sent[0].text, /how long before he's ready/);
    assert.match(h.sent[0].text, /!reply/);
    assert.match(h.sent.at(-1).text, /Relayed to @fatkid4ev4/);
    const reply = { ...fatkidHome(), messageId: "reply-b", text: "!reply five minutes", occurredAt: "2026-08-29T12:02:00.000Z" };
    await h.consumer.deliver(delivery(reply, "reply-b"));
    assert.equal(h.sent.at(-1).tenantId, "tenant-a");
    assert.match(h.sent.at(-1).text, /five minutes/);
    const wrong = message({ messageId: "wrong", actor: { providerUserId: "intruder", canonicalUserId: "intruder", username: "intruder", isBot: false, roles: ["member"] }, text: "!reply steal this", occurredAt: "2026-08-29T12:03:00.000Z" });
    assert.equal(h.consumer.willHandle(wrong), false);
  } finally { h.close(); }
});

test("viewers cannot originate; broadcaster in own stream can", async () => {
  const h = harness();
  try {
    await h.consumer.deliver(delivery(fatkidHome(), "seen-b"));
    const viewer = message({ messageId: "v1", text: "!relay @scarlett spam spam", occurredAt: "2026-08-29T12:01:00.000Z", actor: { providerUserId: "viewer", canonicalUserId: "canonical-viewer", username: "viewer", isBot: false, roles: ["member"] } });
    await h.consumer.deliver(delivery(viewer, "v1"));
    assert.equal(h.sent.length, 1);
    assert.match(h.sent[0].text, /Only a bot owner or the streamer/);
    const viewerNatural = { ...viewer, messageId: "v2", text: "Athena, ask Scarlett to ask hi" };
    assert.equal(h.consumer.willHandle(viewerNatural), false);
    const streamer = message({ messageId: "s1", provider: "twitch", connectionId: "twitch-a", channelId: "mtman1987", text: "!relay @scarlett ready when you are", occurredAt: "2026-08-29T12:02:00.000Z", actor: { providerUserId: "tw-mt", username: "mtman1987", isBot: false, roles: ["broadcaster"] } });
    await h.consumer.deliver(delivery(streamer, "s1"));
    assert.equal(h.sent.at(-2).tenantId, "tenant-b");
    assert.match(h.sent.at(-2).text, /ready when you are/);
  } finally { h.close(); }
});

test("stale recipient presence never posts in a third-party or stale channel", async () => {
  const h = harness();
  try {
    await h.consumer.deliver(delivery(fatkidHome(), "seen-b"));
    const source = message({ messageId: "relay-a", text: "Athena, ask Scarlett to ask are you there", occurredAt: "2026-08-29T13:30:00.000Z" });
    await h.consumer.deliver(delivery(source, "relay-a"));
    assert.equal(h.sent.length, 1);
    assert.match(h.sent[0].text, /not been seen in their own stream/);
  } finally { h.close(); }
});

test("recipient block and relay off stop delivery", async () => {
  const h = harness();
  try {
    await h.consumer.deliver(delivery(fatkidHome(), "seen-b"));
    const seenA = message({ messageId: "seen-a", occurredAt: "2026-08-29T12:00:30.000Z" });
    await h.consumer.deliver(delivery(seenA, "seen-a"));
    const block = { ...fatkidHome(), messageId: "block", text: "!relay block @mtman", occurredAt: "2026-08-29T12:01:00.000Z" };
    await h.consumer.deliver(delivery(block, "block"));
    assert.match(h.sent.at(-1).text, /Blocked @mtman/);
    const source = message({ messageId: "relay-a", text: "!relay @scarlett hello again", occurredAt: "2026-08-29T12:02:00.000Z" });
    await h.consumer.deliver(delivery(source, "relay-a"));
    assert.match(h.sent.at(-1).text, /not accepting relays/);
    assert.equal(h.sent.some((item) => /hello again/.test(item.text)), false);
  } finally { h.close(); }
});

test("autonomous bot relay still requires bilateral BotShare", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "apollo-botshare-"));
  const sent = [];
  const store = new SqliteStreamWeaverBotRelayStore(path.join(dir, "relay.sqlite"));
  const consumer = new StreamWeaverBotRelayConsumer(store, { send: async (outbound) => { sent.push(outbound); return { providerMessageId: `sent-${sent.length}` }; } });
  try {
    const target = message({ tenantId: "tenant-b", connectionId: "discord-b", channelId: "22222", messageId: "target", actor: { providerUserId: "bot-b", username: "moonbeam", displayName: "Moonbeam", isBot: true, roles: ["member"] } });
    await consumer.deliver(delivery(target, "target"));
    const source = message({ messageId: "bot-1", text: "!relay @moonbeam system status green", actor: { providerUserId: "bot-a", username: "athena", displayName: "Athena", isBot: true, roles: ["member"] } });
    await consumer.deliver(delivery(source, "bot-1"));
    assert.match(sent.at(-1).text, /both communities/i);
    store.setBotShare("tenant-a", true);
    await consumer.deliver(delivery({ ...source, messageId: "bot-2" }, "bot-2"));
    assert.match(sent.at(-1).text, /both communities/i);
    store.setBotShare("tenant-b", true);
    await consumer.deliver(delivery({ ...source, messageId: "bot-3" }, "bot-3"));
    assert.equal(sent.at(-1).tenantId, "tenant-b");
    assert.match(sent.at(-1).text, /system status green/);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});
