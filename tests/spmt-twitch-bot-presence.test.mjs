import assert from "node:assert/strict";
import test from "node:test";
import { createTwitchBotPresence } from "../apps/spmt-service/dist/bot-presence.js";

// Slice 21 bot presence, the normal road — MT's donor rule, settled
// by reading his code (his 05:58 CST direction: the code is the
// spec). The donor's in-chat bot (streamweaver) connects over IRC
// and speaks IRC in normal chat; inside a shared session it speaks
// through Send Chat Message with for_source_only: true and never
// falls back to IRC on failure. These tests pin both roads, the
// detection between them, and the donor's reconnect discipline:
// backoff on drops, a full stop on authentication failure until
// the credential changes.

const SESSION = {
  tenantId: "spacemountainlive",
  channel: "mtman1987",
  login: "athenabot87",
  broadcasterId: "1213513185",
  senderId: "athenabot87-id",
  clientId: "apollo-client-id",
  accessToken: "token-one",
};

function jsonResponse(status, body, headers = {}) {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { get: (name) => headers[name.toLowerCase()] ?? null },
    json: async () => body,
    text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
  };
}

class FakeSocket {
  constructor() { this.readyState = 0; this.sent = []; this.listeners = new Map(); }
  addEventListener(type, fn) { const list = this.listeners.get(type) ?? []; list.push(fn); this.listeners.set(type, list); }
  emit(type, event = {}) { for (const fn of this.listeners.get(type) ?? []) fn(event); }
  open() { this.readyState = 1; this.emit("open"); }
  send(data) { this.sent.push(data); }
  close() { this.readyState = 3; this.emit("close", { code: 1006 }); }
  receive(line) { this.emit("message", { data: line + "\r\n" }); }
}

// fetch stub: detection + API send are routed by URL; the default
// detection answer is the donor's "not shared" (404).
function makeFetch({ shared = false, apiResult } = {}) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    calls.push({ url: u, init });
    if (u.includes("/helix/shared_chat/session")) {
      if (!shared) return jsonResponse(404, {});
      return jsonResponse(200, { data: [{ session_id: "sess-1", host_broadcaster_id: SESSION.broadcasterId, participants: [{ participant_broadcaster_id: SESSION.broadcasterId }, { participant_broadcaster_id: "other-id" }] }] });
    }
    if (u.includes("/helix/chat/messages")) {
      if (apiResult) return apiResult;
      return jsonResponse(200, { data: [{ message_id: "msg-1", is_sent: true, drop_reason: null }] });
    }
    throw new Error("unexpected fetch: " + u);
  };
  fetchImpl.calls = calls;
  return fetchImpl;
}

function makeRunner({ sessions = [SESSION], fetchImpl = makeFetch(), getAppToken } = {}) {
  const sockets = [];
  const logs = [];
  const runner = createTwitchBotPresence({
    listSessions: async () => sessions,
    fetchImpl,
    ...(getAppToken ? { getAppToken } : {}),
    socketFactory: () => { const s = new FakeSocket(); sockets.push(s); return s; },
    reconnectBaseMs: 5,
    reconnectCapMs: 10,
    log: (m) => logs.push(m),
    onStatus: () => {},
  });
  return { runner, sockets, logs };
}

async function dialAndJoin(runner, sockets) {
  runner.start();
  await runner.sweepNow();
  const socket = sockets[0];
  assert.ok(socket, "a socket was dialed");
  socket.open();
  socket.receive(":tmi.twitch.tv 001 athenabot87 :Welcome, GLHF!");
  socket.receive(":athenabot87!athenabot87@athenabot87.tmi.twitch.tv JOIN #mtman1987");
  // The greeting's shared check is async; let it settle.
  await new Promise((r) => setTimeout(r, 25));
  return socket;
}

test("normal chat: she dials in Twitch's documented order, joins, and greets over IRC — exactly once", async () => {
  const { runner, sockets, logs } = makeRunner();
  const socket = await dialAndJoin(runner, sockets);
  assert.deepEqual(socket.sent.slice(0, 4), [
    "CAP REQ :twitch.tv/membership twitch.tv/tags twitch.tv/commands",
    "PASS oauth:token-one",
    "NICK athenabot87",
    "JOIN #mtman1987",
  ]);
  const privmsgs = socket.sent.filter((l) => l.startsWith("PRIVMSG"));
  assert.deepEqual(privmsgs, ["PRIVMSG #mtman1987 :athenabot87 is online."]);
  assert.ok(logs.some((l) => l.includes("athenabot87 is in #mtman1987 chat")));
  assert.ok(logs.some((l) => l.includes("not shared")));
  await runner.stop();
});

test("PING is answered with PONG — the connection's heartbeat", async () => {
  const { runner, sockets } = makeRunner();
  const socket = await dialAndJoin(runner, sockets);
  socket.receive("PING :tmi.twitch.tv");
  assert.ok(socket.sent.includes("PONG :tmi.twitch.tv"));
  await runner.stop();
});

test("shared chat: the greeting goes through the API with for_source_only — and never over IRC", async () => {
  const fetchImpl = makeFetch({ shared: true });
  const { runner, sockets, logs } = makeRunner({ fetchImpl });
  const socket = await dialAndJoin(runner, sockets);
  assert.equal(socket.sent.filter((l) => l.startsWith("PRIVMSG")).length, 0, "no IRC speech in a shared session");
  const send = fetchImpl.calls.find((c) => c.url.includes("/helix/chat/messages"));
  assert.ok(send, "the API send happened");
  const body = JSON.parse(send.init.body);
  assert.equal(body.for_source_only, true);
  assert.equal(body.broadcaster_id, SESSION.broadcasterId);
  assert.equal(body.sender_id, SESSION.senderId);
  assert.equal(body.message, "athenabot87 is online.");
  assert.ok(logs.some((l) => l.includes("source-only API") && l.includes("msg-1")), "Twitch's receipt is the logged verdict");
  await runner.stop();
});

test("shared chat + API refusal: NO IRC fallback — the donor's rule, quoted in its log line", async () => {
  const fetchImpl = makeFetch({ shared: true, apiResult: jsonResponse(403, JSON.stringify({ error: "Forbidden", message: "The sender must have authorized user:bot scope" })) });
  const { runner, sockets, logs } = makeRunner({ fetchImpl });
  const socket = await dialAndJoin(runner, sockets);
  assert.equal(socket.sent.filter((l) => l.startsWith("PRIVMSG")).length, 0, "a failed API send must never leak into IRC — it would mirror to every shared participant");
  assert.ok(logs.some((l) => l.includes("NOT sent through IRC")));
  await runner.stop();
});

test("a dropped connection redials with backoff (the donor's retry)", async () => {
  const { runner, sockets } = makeRunner();
  const socket = await dialAndJoin(runner, sockets);
  socket.close();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(sockets.length, 2, "a fresh socket was dialed");
  await runner.stop();
});

test("authentication failure stops the dialing until the credential changes (the donor's pause)", async () => {
  const sessions = [{ ...SESSION }];
  const { runner, sockets, logs } = makeRunner({ sessions });
  runner.start();
  await runner.sweepNow();
  const socket = sockets[0];
  socket.open();
  socket.receive(":tmi.twitch.tv NOTICE #mtman1987 :Login authentication failed");
  socket.close();
  await runner.sweepNow();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(sockets.length, 1, "no redial on a dead credential");
  assert.ok(logs.some((l) => l.includes("AUTHENTICATION FAILED") && l.includes("Login authentication failed")));
  sessions[0] = { ...SESSION, accessToken: "token-two" };
  await runner.sweepNow();
  assert.equal(sockets.length, 2, "a changed credential lifts the pause");
  sockets[1].open();
  assert.ok(sockets[1].sent.includes("PASS oauth:token-two"));
  await runner.stop();
});

test("a channel's NOTICE text is logged verbatim — Twitch's named conditions arrive on this line", async () => {
  const { runner, sockets, logs } = makeRunner();
  const socket = await dialAndJoin(runner, sockets);
  const text = "This channel requires a verified phone number to chat";
  socket.receive(`:tmi.twitch.tv NOTICE #mtman1987 :${text}`);
  assert.ok(logs.some((l) => l.includes("NOTICE from Twitch") && l.includes(text)));
  await runner.stop();
});

test("when the connection stops being desired, she parts and does not return", async () => {
  const sessions = [{ ...SESSION }];
  const { runner, sockets, logs } = makeRunner({ sessions });
  await dialAndJoin(runner, sockets);
  sessions.length = 0;
  await runner.sweepNow();
  assert.equal(runner.snapshot().length, 0);
  assert.ok(logs.some((l) => l.includes("presence ended (connection no longer desired)")));
  await runner.stop();
});
