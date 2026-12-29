import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

// Kill-switch cover (test build): the broadcaster's !cover in their own
// Twitch chat paints the overlay page red. The trigger evaluator, the
// cover store, the page, and the routes are all pinned here in the
// source-shape style of the card-pack overlay tests; the live proof is
// the deployed page answering and the broadcaster's real command.
const module_ = await readFile(new URL("../apps/streamweaver/src/kill-switch.ts", import.meta.url), "utf8");
const listenerModule = await readFile(new URL("../apps/streamweaver/src/kill-switch-listener.ts", import.meta.url), "utf8");
const webServer = await readFile(new URL("../apps/streamweaver/src/web-server.ts", import.meta.url), "utf8");
const runtime = await readFile(new URL("../apps/streamweaver/src/provider-runtime.ts", import.meta.url), "utf8");
const ingress = await readFile(new URL("../scripts/hostless/node2-ingress.mjs", import.meta.url), "utf8");
const { KillSwitchAnonymousListener, KillSwitchCoverStore, StreamWeaverProviderRuntime, handleKillSwitchState, parseKillSwitchChatLine } = await import("../apps/streamweaver/dist/index.js");
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("trigger is the broadcaster alone, in their own chat, exact words", () => {
  assert.match(module_, /export function evaluateKillSwitchTrigger/);
  assert.match(module_, /message\.provider !== "twitch"/);
  assert.match(module_, /message\.actor\.isBot/);
  assert.match(module_, /actor !== channel/);
  assert.match(module_, /text === "!cover"/);
  assert.match(module_, /text === "!uncover"/);
});

test("cover store rides the StreamWeaver database with a bounded cover", () => {
  assert.match(module_, /CREATE TABLE IF NOT EXISTS kill_switch_cover/);
  assert.match(module_, /KILL_SWITCH_COVER_MS = 10 \* 60 \* 1000/);
  assert.match(module_, /readCover\(channelId: string, nowIso: string\)/);
  assert.match(module_, /row\.coveredUntil > nowIso/);
});

test("page opens on the logo, arms on a click, polls its state", () => {
  assert.match(module_, /SPACEMOUNTAIN/);
  assert.match(module_, /Click anywhere to arm this page/);
  assert.match(module_, /classList\.add\("armed"\)/);
  assert.match(module_, /setInterval\(poll, 2000\)/);
  assert.match(module_, /body\.covered\{background:#c40000/);
  assert.match(module_, /id="dot"/);
  assert.ok(!module_.includes(".fly.dev"), "dead Fly donor host must not return");
});

test("web host serves the page and the state in both path forms", () => {
  assert.match(webServer, /from "\.\/kill-switch\.js"/);
  assert.match(webServer, /"\/overlay\/kill-switch", "\/apps\/streamweaver\/overlay\/kill-switch"/);
  assert.match(webServer, /"\/overlay\/kill-switch\/state", "\/apps\/streamweaver\/overlay\/kill-switch\/state"/);
  assert.match(webServer, /handleKillSwitchPage\(url\.searchParams\.get\("channel"\)\)/);
  assert.match(webServer, /handleKillSwitchState\(killSwitch, url\.searchParams\.get\("channel"\), new Date\(\)\.toISOString\(\)\)/);
});

test("runtime hears the trigger on the switch's own anonymous road, not the gateway fan-out", () => {
  // The hear side was rewired off the Chat Gateway's observer registry
  // (MT's design, restated 2026-12-29 03:25 CST): the runtime owns a
  // ghost listener and one write path, and no kill-switch observer rides
  // the bot's ingestion anymore.
  assert.ok(!runtime.includes("\"streamweaver.kill-switch\""), "no kill-switch observer may ride the gateway fan-out");
  assert.match(runtime, /KillSwitchAnonymousListener/);
  assert.match(runtime, /applyKillSwitchMessage\(message\)/);
  assert.match(runtime, /evaluateKillSwitchTrigger\(message\)/);
  assert.match(runtime, /new KillSwitchCoverStore\(options\.databasePath\)/);
  assert.match(runtime, /kill-switch listener failed; continuing/);
  assert.match(runtime, /killSwitchListener\?\.start\(\)/);
  assert.match(runtime, /killSwitchListener\?\.stop\(\)/);
});

test("ghost listener is anonymous and read-only by construction", () => {
  assert.match(listenerModule, /justinfan/);
  assert.match(listenerModule, /JOIN #/);
  assert.match(listenerModule, /CAP REQ :twitch\.tv\/tags twitch\.tv\/commands/);
  // No credential exists in this module: no token, no grant, and no PASS
  // is ever put on the wire. The only sends are CAP, NICK, JOIN, PONG —
  // there is no path that can put a chat message out.
  assert.ok(!/accessToken/.test(listenerModule), "listener must not carry a credential");
  assert.ok(!/oauth:/i.test(listenerModule), "listener must not send an OAuth password");
  assert.ok(!/send\(`PASS /.test(listenerModule) && !/send\("PASS /.test(listenerModule), "listener must never send a PASS line");
  assert.ok(!/send\(`[^`]*PRIVMSG/.test(listenerModule) && !/PRIVMSG #\$\{[^}]*\} :/.test(listenerModule), "listener must never send chat");
});

test("ingress keeps the kill-switch paths off Nebula", () => {
  assert.match(ingress, /path === '\/overlay\/kill-switch'/);
  assert.match(ingress, /path === '\/overlay\/kill-switch\/state'/);
});

// ---- The anonymous hear road, exercised end to end on fake sockets ----

class FakeSocket {
  constructor() { this.readyState = 0; this.sent = []; this.handlers = new Map(); }
  send(data) { this.sent.push(data); }
  close() { this.readyState = 3; this.emit("close", { code: 1000 }); }
  addEventListener(type, listener) { const list = this.handlers.get(type) ?? []; list.push(listener); this.handlers.set(type, list); }
  emit(type, event = {}) { for (const listener of this.handlers.get(type) ?? []) listener(event); }
  open() { this.readyState = 1; this.emit("open", {}); }
  receive(line) { this.emit("message", { data: line }); }
}

const ircLine = ({ user, channel, text, userId = "111", badges = "" }) =>
  `@badges=${badges};display-name=${user};id=msg-${Math.random()};user-id=${userId} :${user}!${user}@${user}.tmi.twitch.tv PRIVMSG #${channel} :${text}`;

test("parser takes the sender from Twitch's own stamp and only for watched channels", () => {
  const targets = new Map([["spacemountainlive", "spacemountainlive"]]);
  const now = new Date();
  const own = parseKillSwitchChatLine(ircLine({ user: "spacemountainlive", channel: "spacemountainlive", text: "!cover", badges: "broadcaster/1" }), targets, now);
  assert.equal(own?.actor.username, "spacemountainlive");
  assert.equal(own?.channelId, "spacemountainlive");
  assert.equal(own?.tenantId, "spacemountainlive");
  assert.equal(own?.actor.isBot, false);
  assert.deepEqual(own?.actor.roles, ["broadcaster", "member"]);
  assert.equal(parseKillSwitchChatLine(ircLine({ user: "spacemountainlive", channel: "unwatched", text: "!cover" }), targets, now), undefined);
  assert.equal(parseKillSwitchChatLine(":tmi.twitch.tv 001 justinfan12345 :Welcome, GLHF!", targets, now), undefined);
});

test("runtime + ghost listener: the broadcaster's !cover lands in the state the page polls; a viewer's does not", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kill-switch-listener-"));
  const databasePath = join(dir, "streamweaver.sqlite");
  const socket = new FakeSocket();
  const runtime = new StreamWeaverProviderRuntime({
    databasePath,
    client: { publishEvent: async () => ({}), request: async () => ({}) },
    egress: { send: async () => ({ providerMessageId: "sent" }) },
    allowAssistant: false,
    connections: [{ tenantId: "spacemountainlive", provider: "twitch", connectionId: "twitch-bot-test", channelId: "mtman1987", desired: true }],
    killSwitchListener: { socketFactory: () => socket, reconnectDelayMs: 50 },
  });
  try {
    await runtime.reconcile();
    socket.open();
    // The anonymous handshake: capability request, a justinfan nick, and
    // a JOIN for each of the switch's channels — and never a PASS, never
    // a token, never a chat message out.
    assert.ok(socket.sent.some((line) => line.startsWith("CAP REQ")), "capability request sent");
    assert.ok(socket.sent.some((line) => /^NICK justinfan\d+\r\n$/.test(line)), `nick is an anonymous justinfan: ${JSON.stringify(socket.sent)}`);
    assert.ok(socket.sent.some((line) => line === "JOIN #mtman1987\r\n"), "connection channel joined");
    assert.ok(socket.sent.some((line) => line === "JOIN #spacemountainlive\r\n"), "broadcaster's own channel joined");
    assert.ok(socket.sent.every((line) => !line.startsWith("PASS")), "no PASS line is ever sent");
    assert.ok(socket.sent.every((line) => !/oauth/i.test(line)), "no credential is ever sent");

    // A viewer typing the exact words produces exactly nothing.
    socket.receive(ircLine({ user: "someviewer", channel: "spacemountainlive", text: "!cover", userId: "222" }));
    const reader = new KillSwitchCoverStore(databasePath);
    try {
      assert.equal(JSON.parse(handleKillSwitchState(reader, "spacemountainlive", new Date().toISOString()).body).covered, false);
      // The broadcaster's own message — sender stamped by Twitch — covers.
      socket.receive(ircLine({ user: "spacemountainlive", channel: "spacemountainlive", text: "!cover", badges: "broadcaster/1" }));
      const covered = JSON.parse(handleKillSwitchState(reader, "spacemountainlive", new Date().toISOString()).body);
      assert.equal(covered.covered, true, "the state the page polls reads covered after the broadcaster's !cover");
      assert.ok(covered.coveredUntil, "the cover is bounded");
      // A bot-badged account typing the words in the same channel does not trigger.
      socket.receive(ircLine({ user: "spacemountainlive", channel: "spacemountainlive", text: "!uncover", badges: "bot/1" }));
      assert.equal(JSON.parse(handleKillSwitchState(reader, "spacemountainlive", new Date().toISOString()).body).covered, true);
      // The broadcaster's !uncover releases it.
      socket.receive(ircLine({ user: "spacemountainlive", channel: "spacemountainlive", text: "!uncover", badges: "broadcaster/1" }));
      assert.equal(JSON.parse(handleKillSwitchState(reader, "spacemountainlive", new Date().toISOString()).body).covered, false);
    } finally { reader.close(); }
    // PING is the only other thing the listener ever answers.
    socket.receive("PING :tmi.twitch.tv");
    assert.ok(socket.sent.some((line) => line.startsWith("PONG")), "server ping answered");
    assert.ok(socket.sent.every((line) => !line.includes("PRIVMSG")), "the listener never speaks in chat");
  } finally {
    await runtime.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("listener reconnects after a drop and stays silent after stop", async () => {
  const sockets = [];
  const heard = [];
  const listener = new KillSwitchAnonymousListener({
    targets: [{ tenantId: "spacemountainlive", channelId: "spacemountainlive" }],
    onMessage: (message) => heard.push(message),
    socketFactory: () => { const socket = new FakeSocket(); sockets.push(socket); return socket; },
    reconnectDelayMs: 10,
  });
  listener.start();
  assert.equal(sockets.length, 1);
  sockets[0].open();
  sockets[0].close(); // unintentional drop (close() also emits close)
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(sockets.length, 2, "a dropped anonymous connection is re-established");
  listener.stop();
  sockets[1].close();
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(sockets.length, 2, "no reconnect after stop");
  assert.equal(heard.length, 0);
});
