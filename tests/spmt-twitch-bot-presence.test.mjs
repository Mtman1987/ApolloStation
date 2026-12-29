import assert from "node:assert/strict";
import test from "node:test";
import { createTwitchBotPresence } from "../apps/spmt-service/dist/bot-presence.js";

// Slice 21 bot presence, the normal road (MT's order, 2026-12-29
// 05:41 CST; wire sequence per Twitch's developer docs, read the
// same morning): the authority dials the bot into chat itself, the
// way the donor's setupTwitchClient did — CAP REQ, then PASS, then
// NICK, in that order; JOIN on the 001 welcome; one greeting on the
// bot's own JOIN echo; every PING answered; a drop retries with
// backoff; an authentication failure does NOT retry until the
// credential changes; speech is one PRIVMSG per join, never more.

class FakeSocket {
  constructor() {
    this.readyState = 0;
    this.sent = [];
    this.listeners = new Map();
  }
  addEventListener(type, listener) {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }
  emit(type, event = {}) {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
  send(data) { this.sent.push(data); }
  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit("close", { code: 1006 });
  }
  open() { this.readyState = 1; this.emit("open", {}); }
  line(text) { this.emit("message", { data: text + "\r\n" }); }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function harness(initialSessions) {
  const sockets = [];
  let sessions = initialSessions;
  const logs = [];
  const presence = createTwitchBotPresence({
    listSessions: async () => sessions,
    socketFactory: () => { const socket = new FakeSocket(); sockets.push(socket); return socket; },
    sweepIntervalMs: 60_000,
    reconnectBaseMs: 5,
    reconnectCapMs: 20,
    minSpeakIntervalMs: 0,
    log: (message) => logs.push(message),
  });
  return { presence, sockets, logs, setSessions: (next) => { sessions = next; } };
}

const SESSION = { tenantId: "spacemountainlive", channel: "mtman1987", login: "athenabot87", accessToken: "token-one" };

test("documented sequence: CAP REQ, PASS, NICK in order; JOIN on 001; one greeting on own JOIN echo; PING answered", async () => {
  const { presence, sockets } = harness([SESSION]);
  presence.start();
  await presence.sweepNow();
  assert.equal(sockets.length, 1);
  const socket = sockets[0];
  socket.open();
  assert.deepEqual(socket.sent, [
    "CAP REQ :twitch.tv/membership twitch.tv/tags twitch.tv/commands",
    "PASS oauth:token-one",
    "NICK athenabot87",
  ]);
  socket.line(":tmi.twitch.tv 001 athenabot87 :Welcome, GLHF!");
  assert.equal(socket.sent[3], "JOIN #mtman1987");
  socket.line(":athenabot87!athenabot87@athenabot87.tmi.twitch.tv JOIN #mtman1987");
  const speeches = socket.sent.filter((line) => line.startsWith("PRIVMSG"));
  assert.deepEqual(speeches, ["PRIVMSG #mtman1987 :athenabot87 is online."]);
  // A second JOIN echo (re-join, duplicate) never produces a second greeting.
  socket.line(":athenabot87!athenabot87@athenabot87.tmi.twitch.tv JOIN #mtman1987");
  assert.equal(socket.sent.filter((line) => line.startsWith("PRIVMSG")).length, 1);
  socket.line("PING :tmi.twitch.tv");
  assert.equal(socket.sent[socket.sent.length - 1], "PONG :tmi.twitch.tv");
  await presence.stop();
});

test("a dropped connection retries with backoff and rejoins on the new socket", async () => {
  const { presence, sockets } = harness([SESSION]);
  presence.start();
  await presence.sweepNow();
  sockets[0].open();
  sockets[0].line(":tmi.twitch.tv 001 athenabot87 :Welcome, GLHF!");
  sockets[0].close();
  await sleep(30);
  assert.equal(sockets.length, 2, "a replacement socket was dialed");
  sockets[1].open();
  assert.equal(sockets[1].sent[1], "PASS oauth:token-one");
  sockets[1].line(":tmi.twitch.tv 001 athenabot87 :Welcome, GLHF!");
  assert.equal(sockets[1].sent[3], "JOIN #mtman1987");
  await presence.stop();
});

test("authentication failure pauses until the credential changes — no retry loop against a dead token", async () => {
  const { presence, sockets, setSessions, logs } = harness([SESSION]);
  presence.start();
  await presence.sweepNow();
  sockets[0].open();
  sockets[0].line(":tmi.twitch.tv NOTICE * :Login authentication failed");
  sockets[0].close();
  await sleep(30);
  await presence.sweepNow();
  assert.equal(sockets.length, 1, "no redial while the same dead token is on file");
  assert.ok(logs.some((line) => line.includes("AUTHENTICATION FAILED")), "the failure is logged in plain words");
  setSessions([{ ...SESSION, accessToken: "token-two" }]);
  await presence.sweepNow();
  assert.equal(sockets.length, 2, "a changed credential lifts the pause");
  assert.equal(sockets[1].sent.length, 0);
  sockets[1].open();
  assert.equal(sockets[1].sent[1], "PASS oauth:token-two");
  await presence.stop();
});

test("a session that stops being desired is parted and forgotten", async () => {
  const { presence, sockets, setSessions } = harness([SESSION]);
  presence.start();
  await presence.sweepNow();
  sockets[0].open();
  setSessions([]);
  await presence.sweepNow();
  assert.equal(sockets[0].readyState, 3, "the socket was closed");
  assert.deepEqual(presence.snapshot(), []);
  await sleep(30);
  assert.equal(sockets.length, 1, "no reconnect for an undesired session");
  await presence.stop();
});

test("a phone-verification NOTICE is logged verbatim, not paraphrased", async () => {
  const { presence, sockets, logs } = harness([SESSION]);
  presence.start();
  await presence.sweepNow();
  sockets[0].open();
  sockets[0].line(":tmi.twitch.tv 001 athenabot87 :Welcome, GLHF!");
  const noticeText = "You must have a verified phone number on your account to chat in this channel. Please visit https://www.twitch.tv/settings/security to verify your phone number and try again in a few minutes.";
  sockets[0].line(`:tmi.twitch.tv NOTICE #mtman1987 :${noticeText}`);
  assert.ok(logs.some((line) => line.includes(noticeText)), "Twitch's own words are in the log");
  await presence.stop();
});
