import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SpmtStreamWeaverPersonaRuntime, SqliteStreamWeaverSummonStore, StreamWeaverChatGatewayConsumer, StreamWeaverPersonaReplyReconciler, planStreamWeaverPersonaRoute } from "../apps/streamweaver/dist/index.js";

const at = (minute) => new Date(Date.UTC(2026, 7, 23, 16, minute)).toISOString();
const config = { schemaVersion: 1, tenantId: "tenant-a", personaId: "persona-athena", displayName: "Athena", aliases: ["athena", "annie", "athenabot87"], ownerCanonicalUserId: "owner-mt", homeChannelIds: ["home-channel"], summonWindowMs: 10 * 60 * 1000, instructions: "Use Athena's configured warm, mythic presentation.", memoryPolicy: "conversation" };
function delivery(id, minute, text, extra = {}) {
  return { schemaVersion: 1, deliveryId: id, consumerId: "streamweaver.persona", attempts: 0, message: { schemaVersion: 1, tenantId: "tenant-a", provider: "twitch", connectionId: "twitch-main", channelId: "guest-channel", messageId: id, text, occurredAt: at(minute), actor: { providerUserId: "provider-user", canonicalUserId: "viewer-1", username: "viewer", isBot: false, roles: ["member"] }, mentions: [], ...extra } };
}

test("cross-stream: only full @botaccount or reply, only owner/streamer, then 10-minute window", () => {
  const ownerActor = { providerUserId: "94371378", canonicalUserId: "owner-mt", username: "mtman1987", isBot: false, roles: ["member"] };
  // Casual name/alias cross-stream summons nobody, not even the owner.
  assert.equal(planStreamWeaverPersonaRoute(delivery("owner-casual", 0, "Hey Athena, help this chat", { actor: ownerActor }), config).kind, "ignored");
  assert.equal(planStreamWeaverPersonaRoute(delivery("owner-alias", 0, "annie help", { actor: ownerActor }), config).kind, "ignored");
  // Viewer full-mention cannot summon; owner full-mention can.
  assert.equal(planStreamWeaverPersonaRoute(delivery("viewer-full", 0, "@athenabot87 help"), config).kind, "ignored");
  const summon = planStreamWeaverPersonaRoute(delivery("owner-summon", 0, "@athenabot87 help this chat", { actor: ownerActor }), config);
  assert.equal(summon.kind, "invoke");
  assert.equal(summon.invocation.personaId, "persona-athena");
  assert.equal(summon.invocation.message, "help this chat");
  assert.equal(summon.openSummonUntil, at(10));
  // Inside the window the bot interacts normally and refreshes it.
  const casual = planStreamWeaverPersonaRoute(delivery("viewer-casual", 5, "athena explain this"), config, summon.openSummonUntil);
  assert.equal(casual.kind, "invoke");
  assert.equal(casual.openSummonUntil, at(15));
  // Inside a cross-stream window the name must be up front: a
  // middle/end mention does not keep the bot talking there.
  assert.equal(planStreamWeaverPersonaRoute(delivery("viewer-middle", 5, "isn't that right athena"), config, summon.openSummonUntil).kind, "ignored");
  // Alias inside window is still owner/admin only.
  assert.equal(planStreamWeaverPersonaRoute(delivery("viewer-alias", 5, "annie explain"), config, summon.openSummonUntil).kind, "ignored");
  // Window expired: bot has left.
  const expired = planStreamWeaverPersonaRoute(delivery("viewer-expired", 10, "@athena are you there"), config, summon.openSummonUntil);
  assert.deepEqual(expired, { kind: "ignored", reason: "outside-summon-window" });
  // The streamer of that channel may also summon by full mention or reply.
  const streamer = delivery("streamer-summon", 0, "@athenabot87 welcome in", { actor: { providerUserId: "s1", canonicalUserId: "streamer-1", username: "streamer1", isBot: false, roles: ["broadcaster", "member"] } });
  assert.equal(planStreamWeaverPersonaRoute(streamer, config).kind, "invoke");
  const reply = delivery("owner-reply", 0, "where you at", { actor: ownerActor, replyTo: { messageId: "m1", authorUsername: "athenabot87" } });
  assert.equal(planStreamWeaverPersonaRoute(reply, config).kind, "invoke");
  const viewerReply = delivery("viewer-reply", 0, "where you at", { replyTo: { messageId: "m1", authorUsername: "athenabot87" } });
  assert.equal(planStreamWeaverPersonaRoute(viewerReply, config).kind, "ignored");
});

test("home-channel mentions work without a summon while bot messages never dispatch", () => {
  const home = delivery("home-1", 0, "@annie hello", { channelId: "home-channel" });
  assert.equal(planStreamWeaverPersonaRoute(home, config).kind, "invoke");
  const homeCasual = delivery("home-2", 0, "athena hello", { channelId: "home-channel" });
  assert.equal(planStreamWeaverPersonaRoute(homeCasual, config).kind, "invoke");
  // Home stream: name anywhere triggers (beginning/middle/end).
  const homeMiddle = delivery("home-3", 0, "isn't that right athena", { channelId: "home-channel" });
  assert.equal(planStreamWeaverPersonaRoute(homeMiddle, config).kind, "invoke");
  const bot = delivery("bot-1", 0, "@athena loop", { channelId: "home-channel", actor: { providerUserId: "bot", username: "anotherbot", isBot: true, roles: ["member"] } });
  assert.deepEqual(planStreamWeaverPersonaRoute(bot, config), { kind: "ignored", reason: "bot" });
});

test("gateway consumer persists summon scope and invokes the configured persona with stable job identity", async () => {
  const dir = mkdtempSync(join(tmpdir(), "spmt-streamweaver-chat-"));
  const store = new SqliteStreamWeaverSummonStore(join(dir, "summons.db"));
  const invoked = [];
  const sent = [];
  const consumer = new StreamWeaverChatGatewayConsumer(store, { get: () => config }, { invoke: async (input) => { invoked.push(input); return { status: "accepted", jobId: "job-1" }; } }, { send: async (message) => { sent.push(message); return { providerMessageId: "out-1" }; } });
  try {
    await consumer.deliver(delivery("owner-1", 0, "@athenabot87 visit", { actor: { providerUserId: "94371378", canonicalUserId: "owner-mt", username: "mtman1987", isBot: false, roles: ["broadcaster"] } }));
    await consumer.deliver(delivery("viewer-1", 5, "athena hello"));
    assert.equal(invoked.length, 2);
    assert.equal(invoked[1].idempotencyKey, "streamweaver-persona:viewer-1");
    assert.equal(invoked[1].conversationId, "streamweaver:persona-athena:chat:twitch:guest-channel");
    assert.deepEqual(invoked[1].presentation, { personaId: "persona-athena", displayName: "Athena", instructions: "Use Athena's configured warm, mythic presentation.", memoryPolicy: "conversation" });
    assert.equal(sent.length, 0);
    assert.equal(store.getReply("owner-1").jobId, "job-1");
    assert.equal(store.getReply("viewer-1").state, "pending");
    store.close();
    const reopened = new SqliteStreamWeaverSummonStore(join(dir, "summons.db"));
    const active = reopened.get("tenant-a", "twitch", "guest-channel", "persona-athena");
    assert.equal(active.expiresAt, at(15)); // refreshed by the minute-5 interaction
    assert.equal(reopened.getReply("viewer-1").replyToMessageId, "viewer-1");
    reopened.close();
  } finally { try { store.close(); } catch {} rmSync(dir, { recursive: true, force: true }); }
});

test("unavailable persona execution is truthful and replies only through gateway egress", async () => {
  const dir = mkdtempSync(join(tmpdir(), "spmt-streamweaver-unavailable-"));
  const store = new SqliteStreamWeaverSummonStore(join(dir, "summons.db"));
  const sent = [];
  const consumer = new StreamWeaverChatGatewayConsumer(store, { get: () => config }, { invoke: async () => ({ status: "unavailable", reason: "no eligible Stellar Core route" }) }, { send: async (message) => { sent.push(message); return { providerMessageId: "out-1" }; } });
  try {
    await consumer.deliver(delivery("home-unavailable", 0, "@athena hello", { channelId: "home-channel" }));
    assert.equal(sent.length, 1);
    assert.match(sent[0].text, /unavailable: no eligible Stellar Core route/);
    assert.equal(sent[0].replyToMessageId, "home-unavailable");
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("accepted Stellar work survives restart and emits one ordered provider-neutral reply", async () => {
  const dir = mkdtempSync(join(tmpdir(), "spmt-streamweaver-replies-"));
  const path = join(dir, "streamweaver.db");
  let now = Date.parse(at(1));
  let state = "queued";
  let failSend = true;
  const sent = [];
  const job = () => ({
    schemaVersion: 1, id: "job-result-1", tenantId: "tenant-a", ownerAppId: "stellar-core", capabilityId: "stellar-core.ai-chat.v1", executionOwner: "stellar-core",
    requestedByType: "service", requestedById: "streamweaver", billedUserId: "viewer-1", planId: "creator", meteredResource: "ai-chat-requests", usageQuantity: 1,
    executionTarget: "sprite", meteringTarget: "hosted", idempotencyKey: "streamweaver-persona:result-1", input: { callerAppId: "streamweaver" }, state, attempt: 0, fencingEpoch: 0,
    ...(state === "succeeded" ? { result: { kind: "stellar-chat-result.v1", text: "The durable stream reply is ready." } } : {}), createdAt: at(0), updatedAt: at(1),
  });
  const initial = new SqliteStreamWeaverSummonStore(path);
  initial.enqueueReply({ schemaVersion: 1, tenantId: "tenant-a", deliveryId: "result-1", jobId: "job-result-1", displayName: "Athena", provider: "twitch", connectionId: "twitch-main", channelId: "home-channel", replyToMessageId: "provider-message-1", createdAt: at(0) });
  initial.close();
  const store = new SqliteStreamWeaverSummonStore(path);
  const reconciler = new StreamWeaverPersonaReplyReconciler(store, { getExecutionJob: async () => job() }, { send: async (message) => { if (failSend) throw new Error("Authorization: private-value"); sent.push(message); return { providerMessageId: "provider-result-1" }; } }, { now: () => new Date(now).toISOString(), retryDelayMs: 100 });
  try {
    assert.deepEqual(await reconciler.runOnce("tenant-a"), { observed: 1, waiting: 1, sent: 0, deferred: 0, rejected: 0 });
    state = "succeeded";
    now += 200;
    assert.deepEqual(await reconciler.runOnce("tenant-a"), { observed: 1, waiting: 0, sent: 0, deferred: 1, rejected: 0 });
    assert.match(store.getReply("result-1").lastError, /\[REDACTED\]/);
    failSend = false;
    now += 200;
    assert.deepEqual(await reconciler.runOnce("tenant-a"), { observed: 1, waiting: 0, sent: 1, deferred: 0, rejected: 0 });
    assert.equal(sent[0].text, "The durable stream reply is ready.");
    assert.equal(sent[0].idempotencyKey, "streamweaver-persona-result:result-1");
    assert.equal(sent[0].replyToMessageId, "provider-message-1");
    assert.equal(store.getReply("result-1").state, "sent");
    assert.equal((await reconciler.runOnce("tenant-a")).observed, 0, "completed replies do not send twice");
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("reply reconciliation rejects foreign jobs and turns terminal failures into safe chat states", async () => {
  const dir = mkdtempSync(join(tmpdir(), "spmt-streamweaver-reply-guard-"));
  const store = new SqliteStreamWeaverSummonStore(join(dir, "streamweaver.db"));
  const sent = [];
  const base = { schemaVersion: 1, tenantId: "tenant-a", displayName: "Athena", provider: "discord", connectionId: "discord-main", channelId: "home-channel", createdAt: at(0) };
  store.enqueueReply({ ...base, deliveryId: "foreign-1", jobId: "job-foreign", replyToMessageId: "discord-in-1" });
  store.enqueueReply({ ...base, deliveryId: "failed-1", jobId: "job-failed", replyToMessageId: "discord-in-2" });
  store.enqueueReply({ ...base, tenantId: "tenant-b", deliveryId: "tenant-b-1", jobId: "job-tenant-b", replyToMessageId: "discord-in-3" });
  const jobs = {
    "job-foreign": { id: "job-foreign", tenantId: "tenant-a", ownerAppId: "stellar-core", capabilityId: "stellar-core.ai-chat.v1", requestedByType: "service", requestedById: "another-app", input: { callerAppId: "another-app" }, state: "succeeded", result: { kind: "stellar-chat-result.v1", text: "must not leak" } },
    "job-failed": { id: "job-failed", tenantId: "tenant-a", ownerAppId: "stellar-core", capabilityId: "stellar-core.ai-chat.v1", requestedByType: "service", requestedById: "streamweaver", input: { callerAppId: "streamweaver" }, state: "failed", error: { code: "provider-failure", message: "secret upstream detail", retryable: false } },
  };
  const reconciler = new StreamWeaverPersonaReplyReconciler(store, { getExecutionJob: async (_tenantId, jobId) => jobs[jobId] }, { send: async (message) => { sent.push(message); return { providerMessageId: `out-${sent.length}` }; } }, { now: () => at(1) });
  try {
    const report = await reconciler.runOnce("tenant-a");
    assert.deepEqual(report, { observed: 2, waiting: 0, sent: 1, deferred: 0, rejected: 1 });
    assert.equal(store.getReply("foreign-1").state, "failed");
    assert.equal(sent[0].text, "Athena could not complete that request.");
    assert.doesNotMatch(sent[0].text, /secret|provider-failure/);
    assert.equal(store.getReply("tenant-b-1").state, "pending", "a tenant-scoped pass cannot consume another tenant's reply");
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("the public SPMT adapter preserves user, conversation, metering, and stable delivery identity", async () => {
  const calls = [];
  const runtime = new SpmtStreamWeaverPersonaRuntime({ invokeCommunityAssistant: async (...args) => { calls.push(args); return { status: "accepted", jobId: "job-adapter-1" }; } });
  const input = planStreamWeaverPersonaRoute(delivery("adapter-1", 0, "@athena status", { channelId: "home-channel" }), config).invocation;
  assert.deepEqual(await runtime.invoke(input), { status: "accepted", jobId: "job-adapter-1" });
  assert.equal(calls[0][0], "tenant-a");
  assert.deepEqual(calls[0][1], { userId: "viewer-1", message: "status", surface: "stream", conversationId: "streamweaver:persona-athena:chat:twitch:home-channel", routingPreference: "automatic", remember: true, presentation: { personaId: "persona-athena", displayName: "Athena", instructions: "Use Athena's configured warm, mythic presentation.\n\nAnswer factual questions fact-first, accurately, and plainly while keeping your established voice only as a light presentation layer. Do not invent census figures, current population, live status, dates, statistics, quotes, or other real-world facts as fictional lore. For live or private SpaceMountain/Apollo facts, use only verified data supplied in the conversation or connected runtime context; if unavailable, say you cannot verify it and explain what source is needed. Never substitute character backstory or roleplay for a factual answer. Optionally append one final avatar tag when it fits naturally: [wave_gesture], [blow_kiss_gesture], [spin_gesture], [playful_tilt_gesture], [laugh_gesture], [happy_gesture], [dance_gesture], [look_gesture], or [applaud_gesture]. Use sparingly; never include a tag mid-reply.", memoryPolicy: "conversation" } });
  assert.equal(calls[0][2], "streamweaver-persona:adapter-1");
});


test("persona replies strip a valid avatar gesture tag and publish one tenant-scoped overlay event", async () => {
  const dir = mkdtempSync(join(tmpdir(), "spmt-streamweaver-gesture-"));
  const store = new SqliteStreamWeaverSummonStore(join(dir, "summons.db"));
  const sent = [], events = [];
  const reply = { schemaVersion: 1, tenantId: "tenant-a", deliveryId: "gesture-1", jobId: "job-gesture", displayName: "Athena", provider: "twitch", connectionId: "twitch-main", channelId: "home-channel", replyToMessageId: "gesture-1", createdAt: at(1) };
  const job = { id: "job-gesture", tenantId: "tenant-a", ownerAppId: "stellar-core", capabilityId: "stellar-core.ai-chat.v1", requestedByType: "service", requestedById: "streamweaver", input: { callerAppId: "streamweaver" }, state: "succeeded", result: { kind: "stellar-chat-result.v1", text: "Welcome aboard, crew! [wave_gesture]" } };
  const reconciler = new StreamWeaverPersonaReplyReconciler(store, {
    getExecutionJob: async () => job,
    publishEvent: async (...args) => { events.push(args); }
  }, { send: async message => { sent.push(message); return { providerMessageId: "gesture-out" }; } }, { now: () => at(2) });
  try {
    store.enqueueReply(reply);
    const report = await reconciler.runOnce("tenant-a");
    assert.deepEqual(report, { observed: 1, waiting: 0, sent: 1, deferred: 0, rejected: 0 });
    assert.equal(sent[0].text, "Welcome aboard, crew!");
    assert.equal(sent[0].idempotencyKey, "streamweaver-persona-result:gesture-1");
    assert.equal(events.length, 1);
    assert.equal(events[0][0], "tenant-a");
    assert.equal(events[0][1], "streamweaver.avatar.updated.v1");
    assert.deepEqual(events[0][2], { displayName: "Athena", gesture: "wave_gesture" });
    assert.equal(events[0][3], "streamweaver-avatar-gesture:gesture-1");
    assert.equal(store.getReply("gesture-1").state, "sent");
    assert.deepEqual(await reconciler.runOnce("tenant-a"), { observed: 0, waiting: 0, sent: 0, deferred: 0, rejected: 0 });
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("cross-stream leave blacklists the channel until whoever set it lifts it", async () => {
  const ownerActor = { providerUserId: "94371378", canonicalUserId: "owner-mt", username: "mtman1987", isBot: false, roles: ["member"] };
  const streamerActor = { providerUserId: "s1", canonicalUserId: "streamer-1", username: "streamer1", isBot: false, roles: ["broadcaster", "member"] };
  // Either the bot owner visiting, or that channel's streamer, may send it away.
  assert.deepEqual(planStreamWeaverPersonaRoute(delivery("owner-leave", 0, "@athenabot87 leave", { actor: ownerActor }), config), { kind: "leave", by: "owner", userId: "owner-mt" });
  assert.deepEqual(planStreamWeaverPersonaRoute(delivery("streamer-leave", 0, "!leave @athenabot87", { actor: streamerActor }), config), { kind: "leave", by: "streamer", userId: "streamer-1" });
  assert.equal(planStreamWeaverPersonaRoute(delivery("reply-leave", 0, "leave", { actor: streamerActor, replyTo: { messageId: "m1", authorUsername: "athenabot87" } }), config).kind, "leave");
  // Nobody else can, casual sentences do not, and home is never blacklisted.
  assert.equal(planStreamWeaverPersonaRoute(delivery("viewer-leave", 0, "@athenabot87 leave"), config).kind, "ignored");
  assert.equal(planStreamWeaverPersonaRoute(delivery("casual-leave", 0, "athena leave the door open", { actor: ownerActor }), config).kind, "ignored");
  assert.equal(planStreamWeaverPersonaRoute(delivery("home-leave", 0, "@athenabot87 leave", { actor: ownerActor, channelId: "home-channel" }), config).kind, "ignored");
  // Blacklisted: no summon by owner or streamer, no window interaction.
  const blacklisted = { blacklistedBy: "streamer" };
  assert.deepEqual(planStreamWeaverPersonaRoute(delivery("owner-summon-bl", 1, "@athenabot87 help", { actor: ownerActor }), config, at(30), blacklisted), { kind: "ignored", reason: "blacklisted" });
  assert.deepEqual(planStreamWeaverPersonaRoute(delivery("viewer-bl", 1, "athena hello"), config, at(30), blacklisted), { kind: "ignored", reason: "blacklisted" });
  // Only whoever set it lifts it: streamer-set is the streamer's call.
  assert.deepEqual(planStreamWeaverPersonaRoute(delivery("owner-lift", 2, "@athenabot87 come back", { actor: ownerActor }), config, undefined, blacklisted), { kind: "ignored", reason: "blacklisted" });
  assert.deepEqual(planStreamWeaverPersonaRoute(delivery("streamer-lift", 2, "@athenabot87 come back", { actor: streamerActor }), config, undefined, blacklisted), { kind: "unblacklist", by: "streamer", userId: "streamer-1" });
  assert.equal(planStreamWeaverPersonaRoute(delivery("owner-lift-own", 2, "!unblacklist @athenabot87", { actor: ownerActor }), config, undefined, { blacklistedBy: "owner" }).kind, "unblacklist");
});

test("gateway consumer leave closes the window, blacklists, and unblacklist reopens summoning", async () => {
  const dir = mkdtempSync(join(tmpdir(), "spmt-streamweaver-leave-"));
  const store = new SqliteStreamWeaverSummonStore(join(dir, "summons.db"));
  const invoked = [], sent = [];
  const consumer = new StreamWeaverChatGatewayConsumer(store, { get: () => config }, { invoke: async (input) => { invoked.push(input); return { status: "accepted", jobId: "job-" + invoked.length }; } }, { send: async (message) => { sent.push(message); return { providerMessageId: "out-" + sent.length }; } });
  const ownerActor = { providerUserId: "94371378", canonicalUserId: "owner-mt", username: "mtman1987", isBot: false, roles: ["member"] };
  const streamerActor = { providerUserId: "s1", canonicalUserId: "streamer-1", username: "streamer1", isBot: false, roles: ["broadcaster", "member"] };
  try {
    await consumer.deliver(delivery("summon-1", 0, "@athenabot87 visit", { actor: ownerActor }));
    assert.equal(invoked.length, 1);
    await consumer.deliver(delivery("leave-1", 1, "@athenabot87 leave", { actor: streamerActor }));
    assert.equal(store.get("tenant-a", "twitch", "guest-channel", "persona-athena"), undefined, "leave closes the summon window");
    assert.equal(store.getBlacklist("tenant-a", "twitch", "guest-channel", "persona-athena").byRole, "streamer");
    assert.match(sent.at(-1).text, /leaving this channel and will ignore it until told otherwise/);
    // Summon attempts while blacklisted are ignored, whoever sends them.
    await consumer.deliver(delivery("summon-2", 2, "@athenabot87 visit", { actor: ownerActor }));
    await consumer.deliver(delivery("summon-3", 2, "@athenabot87 visit", { actor: streamerActor }));
    assert.equal(invoked.length, 1);
    // Owner cannot lift the streamer's blacklist; the streamer can.
    await consumer.deliver(delivery("lift-1", 3, "@athenabot87 come back", { actor: ownerActor }));
    assert.ok(store.getBlacklist("tenant-a", "twitch", "guest-channel", "persona-athena"));
    await consumer.deliver(delivery("lift-2", 3, "@athenabot87 come back", { actor: streamerActor }));
    assert.equal(store.getBlacklist("tenant-a", "twitch", "guest-channel", "persona-athena"), undefined);
    assert.match(sent.at(-1).text, /may be summoned in this channel again/);
    await consumer.deliver(delivery("summon-4", 4, "@athenabot87 visit", { actor: ownerActor }));
    assert.equal(invoked.length, 2);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});
