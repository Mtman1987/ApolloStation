import test from "node:test";
import assert from "node:assert/strict";
import { DshForumForwardingStore, DshForumForwardingService, buildDshForumDiscordPayload } from "../apps/discord-stream-hub/dist/forum-forwarding.js";
import { CommlinkLiveChatStore } from "../packages/commlink-core/dist/index.js";

const rule = { schemaVersion: 1, tenantId: "tenant-a", sourceGuildId: "111111", destinationGuildId: "222222", forumChannelId: "333333", mode: "per-channel", paused: false, restrictToWhitelist: false, sourceChannelWhitelist: [] };
const event = { tenantId: "tenant-a", guildId: "111111", channelId: "444444", channelName: "general", channelType: 0, messageId: "555555", authorId: "666666", authorName: "Viewer", content: "now private", occurredAt: "2026-11-03T12:00:00.000Z", sourceIsPublic: false };

function port(threads) {
  const calls = [];
  return { calls,
    async getChannel(_t, id) { return threads[id]; },
    async deleteThreadMessage(_t, thread, message) { calls.push(["delete", thread, message]); },
    async setThreadArchived(_t, thread, archived) { calls.push(["archive", thread, archived]); },
    async createForumThread() { throw new Error("no create expected"); },
    async createThreadMessage() { throw new Error("no create expected"); },
    async editThreadMessage() { throw new Error("no edit expected"); },
    async listActiveThreads() { return { threads: [] }; },
    async listArchivedForumThreads() { return { threads: [], has_more: false }; },
    async getChannelMessage() { throw new Error("no read expected"); } };
}

test("a source that stops being public removes its forwarded copies and archives its thread", async () => {
  const store = new DshForumForwardingStore(":memory:");
  try {
    store.putRule(rule);
    store.setThread("tenant-a", "111111", "444444", "777777", false, "2026-11-03T11:00:00.000Z");
    store.setMessage({ tenant: "tenant-a", guild: "111111", channel: "444444", message: "555551", thread: "777777", forwarded: "888881", deleted: false, now: "2026-11-03T11:00:00.000Z" });
    store.setMessage({ tenant: "tenant-a", guild: "111111", channel: "444444", message: "555552", thread: "777777", forwarded: "888882", deleted: true, now: "2026-11-03T11:00:00.000Z" });
    store.setMessage({ tenant: "tenant-a", guild: "111111", channel: "999999", message: "555553", thread: "777778", forwarded: "888883", deleted: false, now: "2026-11-03T11:00:00.000Z" });
    const discord = port({ "777777": { id: "777777", guild_id: "222222", parent_id: "333333", type: 11 } });
    const service = new DshForumForwardingService(store, discord, () => "2026-11-03T12:00:00.000Z");
    const result = await service.apply(event);
    assert.equal(result.status, "skipped"); assert.equal(result.reason, "restricted-source");
    assert.equal(result.removed, 1);
    assert.deepEqual(discord.calls, [["delete", "777777", "888881"], ["archive", "777777", true]]);
    assert.equal(store.getMessage("tenant-a", "111111", "444444", "555551").deleted, 1);
    assert.equal(store.getMessage("tenant-a", "111111", "999999", "555553").deleted, 0);
    assert.deepEqual(store.getThread("tenant-a", "111111", "444444"), { thread_id: null, pending: 0 });
    assert.equal(result.cleanedReceipts.length, 2);
    const again = await service.apply(event);
    assert.equal(again.removed, 0); assert.equal(again.cleanedReceipts.length, 2);
    assert.equal(discord.calls.length, 2);
  } finally { store.close(); }
});

test("restricted cleanup refuses a thread outside the configured destination and deletes nothing", async () => {
  const store = new DshForumForwardingStore(":memory:");
  try {
    store.putRule(rule);
    store.setMessage({ tenant: "tenant-a", guild: "111111", channel: "444444", message: "555551", thread: "777777", forwarded: "888881", deleted: false, now: "2026-11-03T11:00:00.000Z" });
    const discord = port({ "777777": { id: "777777", guild_id: "222222", parent_id: "other-forum", type: 11 } });
    const service = new DshForumForwardingService(store, discord);
    await assert.rejects(service.apply(event), /outside the configured destination/);
    assert.deepEqual(discord.calls, []);
    assert.equal(store.getMessage("tenant-a", "111111", "444444", "555551").deleted, 0);
  } finally { store.close(); }
});

test("single-thread restricted cleanup deletes only that channel's receipts and keeps the shared thread", async () => {
  const store = new DshForumForwardingStore(":memory:");
  try {
    store.putRule({ ...rule, mode: "single-thread", sharedThreadId: "777777" });
    store.setMessage({ tenant: "tenant-a", guild: "111111", channel: "444444", message: "555551", thread: "777777", forwarded: "888881", deleted: false, now: "2026-11-03T11:00:00.000Z" });
    const discord = port({ "777777": { id: "777777", guild_id: "222222", parent_id: "333333", type: 11 } });
    const service = new DshForumForwardingService(store, discord);
    const result = await service.apply(event);
    assert.equal(result.removed, 1);
    assert.deepEqual(discord.calls, [["delete", "777777", "888881"]]);
  } finally { store.close(); }
});

test("reply parent survives the live-chat projection and renders in the forwarded payload", () => {
  const store = new CommlinkLiveChatStore(":memory:");
  try {
    const { record } = store.ingest({ schemaVersion: 1, tenantId: "tenant-a", provider: "discord", connectionId: "conn-1", channelId: "444444", messageId: "555555", text: "reply text", occurredAt: "2026-11-03T12:00:00.000Z", actor: { providerUserId: "666666", username: "viewer", isBot: false, roles: ["member"] }, mentions: [], replyTo: { messageId: "555554", authorUsername: "parent" } });
    assert.deepEqual(record.replyTo, { messageId: "555554", authorUsername: "parent" });
  } finally { store.close(); }
  const payload = buildDshForumDiscordPayload({ ...event, sourceIsPublic: true, replyTo: { messageId: "555554", authorUsername: "parent" } });
  const field = payload.embeds[0].fields.find(f => f.name === "Replying to");
  assert.match(field.value, /@parent/);
  assert.match(field.value, /channels\/111111\/444444\/555554/);
});
