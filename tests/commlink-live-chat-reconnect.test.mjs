import assert from "node:assert/strict";
import test from "node:test";
import { DiscordGatewayProviderDriver, SqliteChatGatewayStore, encodeDiscordCursor } from "../apps/chat-gateway/dist/index.js";
import { CommlinkLiveChatStore } from "../packages/commlink-core/dist/index.js";
import { runSpmtCli } from "../packages/cli/dist/index.js";

class FakeSocket {
  readyState = 0; sent = []; listeners = { open: [], message: [], close: [], error: [] };
  addEventListener(type, listener) { this.listeners[type].push(listener); }
  send(data) { this.sent.push(data); }
  close(code = 1000, reason = "closed") { this.readyState = 3; this.emit("close", { code, reason }); }
  emit(type, event = {}) { for (const listener of this.listeners[type]) listener(event); }
  open() { this.readyState = 1; this.emit("open", {}); }
  message(data) { this.emit("message", { data }); }
}

const connection = { schemaVersion: 1, tenantId: "tenant-a", provider: "discord", connectionId: "discord-main", channelId: "channel-1", providerAccountId: "12345", desired: true };

async function openDiscord(resumeCursor) {
  const sockets = [], envelopes = [], cursors = [], disconnects = [];
  const driver = new DiscordGatewayProviderDriver({ websocketFactory: () => { const s = new FakeSocket(); sockets.push(s); return s; }, handshakeTimeoutMs: 2_000 });
  const pending = driver.open({ connection, accessToken: "ephemeral-token", grantExpiresAt: "2026-08-27T05:00:00Z", grantMetadata: {}, ...(resumeCursor ? { resumeCursor } : {}),
    onEnvelope: (e) => envelopes.push(e), onCursor: (c) => cursors.push(c), onDisconnect: (f) => disconnects.push(f) });
  const socket = sockets[0]; socket.open();
  socket.message(JSON.stringify({ op: 10, d: { heartbeat_interval: 60_000 } }));
  socket.message(JSON.stringify({ op: 0, t: resumeCursor ? "RESUMED" : "READY", s: 5, d: { session_id: "session-1", resume_gateway_url: "wss://gateway.discord.gg" } }));
  const handle = await pending;
  return { driver, socket, envelopes, cursors, disconnects, handle };
}

const messageCreate = (id) => JSON.stringify({ op: 0, t: "MESSAGE_CREATE", s: 6, d: { id, channel_id: "channel-1", content: "hello", timestamp: "2026-08-27T04:00:00Z", author: { id: "user-1", username: "viewer" } } });

test("Discord reconnect request closes the stale socket, reports once, and stops ingesting from it", async () => {
  const { socket, envelopes, disconnects, handle } = await openDiscord();
  try {
  socket.message(messageCreate("m-1"));
  assert.equal(envelopes.length, 1);
  socket.message(JSON.stringify({ op: 7 }));
  assert.equal(socket.readyState, 3, "stale socket must be closed so it cannot keep delivering beside its replacement");
  assert.equal(disconnects.length, 1);
  assert.match(disconnects[0].reason, /reconnect/i);
  socket.message(messageCreate("m-2"));
  socket.message(JSON.stringify({ op: 7 }));
  assert.equal(envelopes.length, 1, "a replaced socket must not ingest");
  assert.equal(disconnects.length, 1, "disconnect is reported exactly once");
  } finally { await handle.close(); }
});

test("Discord invalid session clears the resume cursor so the next open identifies fresh instead of looping on resume", async () => {
  const cursor = encodeDiscordCursor({ sessionId: "dead-session", seq: 42, resumeGatewayUrl: "wss://gateway.discord.gg" });
  const { socket, cursors, disconnects, handle } = await openDiscord(cursor);
  try {
  socket.message(JSON.stringify({ op: 9, d: false }));
  assert.equal(socket.readyState, 3);
  assert.equal(disconnects.length, 1);
  assert.equal(cursors.at(-1), "", "empty cursor is the clear signal the supervisor persists");
  } finally { await handle.close(); }
});

const normalized = (over = {}) => ({ schemaVersion: 1, tenantId: "tenant-a", provider: "discord", connectionId: "discord-main", channelId: "channel-1", messageId: "m-1",
  occurredAt: "2026-08-27T04:00:00Z", text: "hello", actor: { providerUserId: "user-1", username: "viewer", isBot: false, roles: ["member"] }, mentions: [], ...over });

test("live-chat dedupe separates channels and colon-bearing ids instead of dropping distinct messages", () => {
  const store = new CommlinkLiveChatStore(":memory:");
  try {
    assert.equal(store.ingest(normalized()).duplicate, false);
    assert.equal(store.ingest(normalized()).duplicate, true, "exact replay still dedupes");
    assert.equal(store.ingest(normalized({ channelId: "channel-2" })).duplicate, false, "same provider id in another channel is a different message");
    assert.equal(store.ingest(normalized({ connectionId: "discord:main", messageId: "x" })).duplicate, false);
    assert.equal(store.ingest(normalized({ connectionId: "discord", messageId: "main:x" })).duplicate, false, "colon joins must not collide distinct tuples");
    assert.equal(store.count("tenant-a"), 4);
  } finally { store.close(); }
});

test("gateway dedupe separates channels and colon-bearing ids", () => {
  const store = new SqliteChatGatewayStore(":memory:");
  try {
    assert.equal(store.persist(normalized(), ["consumer-a"]).duplicate, false);
    assert.equal(store.persist(normalized(), ["consumer-a"]).duplicate, true);
    assert.equal(store.persist(normalized({ channelId: "channel-2" }), ["consumer-a"]).duplicate, false);
    assert.equal(store.persist(normalized({ connectionId: "discord:main", messageId: "x" }), ["consumer-a"]).duplicate, false);
    assert.equal(store.persist(normalized({ connectionId: "discord", messageId: "main:x" }), ["consumer-a"]).duplicate, false);
  } finally { store.close(); }
});

test("external CLI client can read shared live-chat history through the SDK road", async () => {
  const calls = [];
  const client = { listCommlinkLiveChat: async (tenantId, options) => { calls.push([tenantId, options]); return [{ messageId: "m-1" }]; } };
  const result = await runSpmtCli(["commlink", "live", "tenant-a", JSON.stringify({ provider: "discord", limit: 5 })], client);
  assert.deepEqual(result, [{ messageId: "m-1" }]);
  assert.deepEqual(calls, [["tenant-a", { provider: "discord", limit: 5 }]]);
});
