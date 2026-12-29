import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

// Kill-switch cover: the broadcaster (or a user on the broadcaster's
// !switchadd list) types !cover in Twitch chat, the EventSub listener
// hears it, and the overlay page paints itself red. The listener is
// MT's settled design (2026-12-29): signed in over EventSub with the
// read-only chat:listen grant, receive-only, a written channel list,
// a durable trail of everything heard — and it replaces the anonymous
// ghost listener he retired the same morning.
const module_ = await readFile(new URL("../apps/streamweaver/src/kill-switch.ts", import.meta.url), "utf8");
const listenerModule = await readFile(new URL("../apps/streamweaver/src/kill-switch-eventsub-listener.ts", import.meta.url), "utf8");
const grantsModule = await readFile(new URL("../apps/streamweaver/src/twitch-grants.ts", import.meta.url), "utf8");
const webServer = await readFile(new URL("../apps/streamweaver/src/web-server.ts", import.meta.url), "utf8");
const runtimeSource = await readFile(new URL("../apps/streamweaver/src/provider-runtime.ts", import.meta.url), "utf8");
const ingress = await readFile(new URL("../scripts/hostless/node2-ingress.mjs", import.meta.url), "utf8");
const {
  KillSwitchCoverStore,
  KillSwitchDurableStore,
  KillSwitchEventSubListener,
  KillSwitchSwitchListStore,
  StreamWeaverProviderRuntime,
  StreamWeaverRuntimeSettingsStore,
  evaluateKillSwitchListCommand,
  evaluateKillSwitchTrigger,
  handleKillSwitchState,
  parseKillSwitchEventSubEvent,
} = await import("../apps/streamweaver/dist/index.js");

const until = async (fn, ms = 4000) => {
  const start = Date.now();
  while (Date.now() - start < ms) { if (fn()) return; await new Promise((resolve) => setTimeout(resolve, 10)); }
  throw new Error("timed out waiting for condition");
};

// ---------- Source shape: the settled design, pinned ----------

test("the anonymous ghost listener is retired, not left running beside its replacement", () => {
  assert.equal(existsSync(new URL("../apps/streamweaver/src/kill-switch-listener.ts", import.meta.url)), false);
  assert.ok(!/justinfan\d|NICK \$\{|JOIN #/.test(listenerModule), "no anonymous IRC login or join anywhere in the listener");
  assert.ok(!listenerModule.includes("irc-ws.chat.twitch.tv"), "the listener holds no IRC road");
  assert.ok(!/\.send\(/.test(listenerModule), "the listener never calls a send — it has no chat send path");
  assert.ok(!runtimeSource.includes("KillSwitchAnonymousListener"), "the runtime no longer wires the ghost");
});

test("listener is an EventSub feed: signed in, read-only scope, written channel list", () => {
  assert.match(listenerModule, /wss:\/\/eventsub\.wss\.twitch\.tv\/ws/);
  assert.match(listenerModule, /channel\.chat\.message/);
  assert.match(listenerModule, /KILL_SWITCH_LISTEN_CAPABILITY = "chat:listen"/);
  assert.match(grantsModule, /"chat:listen":\["user:read:chat"\]/);
  assert.match(listenerModule, /broadcaster_user_id: broadcasterId, user_id: grant\.broadcasterId/);
});

test("trigger is the broadcaster or the switch list, exact words, never bots", () => {
  assert.match(module_, /export function evaluateKillSwitchTrigger/);
  assert.match(module_, /authorizedUsers\?\.has\(actor\)/);
  assert.match(module_, /text === "!cover"/);
  assert.match(module_, /text === "!uncover"/);
  assert.match(module_, /export function evaluateKillSwitchListCommand/);
  assert.match(module_, /!switch\(add\|remove\)/);
});

test("cover store keeps the bounded cover and the full trail in the StreamWeaver database", () => {
  assert.match(module_, /CREATE TABLE IF NOT EXISTS kill_switch_cover/);
  assert.match(module_, /CREATE TABLE IF NOT EXISTS kill_switch_trail/);
  assert.match(module_, /KILL_SWITCH_COVER_MS = 10 \* 60 \* 1000/);
  assert.match(module_, /appendTrail\(entry: KillSwitchTrailEntryV1\)/);
  assert.match(module_, /readTrail\(channelId: string, limit = 100\)/);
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

test("runtime hears the trigger on the switch's own EventSub road, not the gateway fan-out", () => {
  assert.ok(!runtimeSource.includes("\"streamweaver.kill-switch\""), "no kill-switch observer may ride the gateway fan-out");
  assert.match(runtimeSource, /KillSwitchEventSubListener/);
  assert.match(runtimeSource, /applyKillSwitchMessage\(message\)/);
  assert.match(runtimeSource, /evaluateKillSwitchTrigger\(message, this\.killSwitchSwitchLists\.get\(listKey\), \{ anySender: this\.killSwitchAnySender \}\)/);
  assert.match(runtimeSource, /evaluateKillSwitchListCommand\(message\)/);
  assert.match(runtimeSource, /new KillSwitchCoverStore\(options\.databasePath, \{/);
  assert.match(runtimeSource, /resolveKillSwitchDurableOptions\(options\.databasePath, options\.simulation === true\)/);
  assert.match(runtimeSource, /killSwitchCoverReady/);
  assert.match(runtimeSource, /new KillSwitchSwitchListStore\(/);
  assert.match(runtimeSource, /kill-switch listener failed; continuing/);
  assert.match(runtimeSource, /killSwitchListener\?\.start\(\)/);
  assert.match(runtimeSource, /killSwitchListener\?\.stop\(\)/);
});

test("ingress keeps the kill-switch paths off Nebula", () => {
  assert.match(ingress, /path === '\/overlay\/kill-switch'/);
  assert.match(ingress, /path === '\/overlay\/kill-switch\/state'/);
});

// ---------- Evaluators ----------

const chatMessage = ({ user, channel, text, isBot = false, userId = "111" }) => ({
  schemaVersion: 1, tenantId: "spacemountainlive", provider: "twitch", connectionId: "kill-switch-eventsub",
  channelId: channel, messageId: `m-${Math.random()}`, text, occurredAt: new Date().toISOString(),
  actor: { providerUserId: userId, username: user, isBot, roles: ["member"] }, mentions: [],
});

test("evaluator with the gate restored: broadcaster and listed users fire; strangers, bots, and near-misses do not", () => {
  const listed = new Set(["modhelper"]);
  const gated = { anySender: false };
  assert.equal(evaluateKillSwitchTrigger(chatMessage({ user: "spacemountainlive", channel: "spacemountainlive", text: "!cover" }), listed, gated), "cover");
  assert.equal(evaluateKillSwitchTrigger(chatMessage({ user: "modhelper", channel: "spacemountainlive", text: "!cover" }), listed, gated), "cover");
  assert.equal(evaluateKillSwitchTrigger(chatMessage({ user: "modhelper", channel: "spacemountainlive", text: "!uncover" }), listed, gated), "uncover");
  assert.equal(evaluateKillSwitchTrigger(chatMessage({ user: "modhelper", channel: "spacemountainlive", text: "!cover" }), new Set(), gated), undefined);
  assert.equal(evaluateKillSwitchTrigger(chatMessage({ user: "someviewer", channel: "spacemountainlive", text: "!cover" }), listed, gated), undefined);
  assert.equal(evaluateKillSwitchTrigger(chatMessage({ user: "spacemountainlive", channel: "spacemountainlive", text: "!cover", isBot: true }), listed, gated), undefined);
  assert.equal(evaluateKillSwitchTrigger(chatMessage({ user: "spacemountainlive", channel: "spacemountainlive", text: "!cover please" }), listed, gated), undefined);
  assert.equal(evaluateKillSwitchTrigger(chatMessage({ user: "spacemountainlive", channel: "mtman1987", text: "!cover" }), listed, gated), undefined, "the broadcaster of one channel holds no trigger in another");
});

test("test phase: the sender gate is one named flip in the kill-switch module, and it is off", () => {
  assert.match(module_, /export const KILL_SWITCH_TEST_PHASE_ANY_SENDER = true/);
  assert.match(module_, /gate\?\.anySender \?\? KILL_SWITCH_TEST_PHASE_ANY_SENDER/);
});

test("evaluator in the test phase (the shipped default): any non-bot sender fires in either enrolled channel", () => {
  const listed = new Set(["modhelper"]);
  assert.equal(evaluateKillSwitchTrigger(chatMessage({ user: "someviewer", channel: "spacemountainlive", text: "!cover" }), listed), "cover", "a stranger's !cover fires while the gate is off");
  assert.equal(evaluateKillSwitchTrigger(chatMessage({ user: "someviewer", channel: "spacemountainlive", text: "!uncover" }), new Set()), "uncover");
  assert.equal(evaluateKillSwitchTrigger(chatMessage({ user: "anyoneatall", channel: "mtman1987", text: "!cover" }), new Set()), "cover", "the second enrolled channel accepts any sender too");
  assert.equal(evaluateKillSwitchTrigger(chatMessage({ user: "spacemountainlive", channel: "spacemountainlive", text: "!cover" }), listed), "cover", "the broadcaster still fires");
  assert.equal(evaluateKillSwitchTrigger(chatMessage({ user: "someviewer", channel: "spacemountainlive", text: "!cover", isBot: true }), listed), undefined, "bots never fire, gate or no gate");
  assert.equal(evaluateKillSwitchTrigger(chatMessage({ user: "someviewer", channel: "spacemountainlive", text: "!cover please" }), listed), undefined, "near-misses still do not fire");
});

test("list commands: only the broadcaster's exact !switchadd / !switchremove parse", () => {
  assert.deepEqual(evaluateKillSwitchListCommand(chatMessage({ user: "spacemountainlive", channel: "spacemountainlive", text: "!switchadd @ModHelper" })), { action: "add", username: "modhelper" });
  assert.deepEqual(evaluateKillSwitchListCommand(chatMessage({ user: "spacemountainlive", channel: "spacemountainlive", text: "!switchremove modhelper" })), { action: "remove", username: "modhelper" });
  assert.equal(evaluateKillSwitchListCommand(chatMessage({ user: "modhelper", channel: "spacemountainlive", text: "!switchadd @modhelper" })), undefined, "a listed user cannot extend the list");
  assert.equal(evaluateKillSwitchListCommand(chatMessage({ user: "spacemountainlive", channel: "spacemountainlive", text: "!switchadd" })), undefined);
  assert.equal(evaluateKillSwitchListCommand(chatMessage({ user: "spacemountainlive", channel: "spacemountainlive", text: "!switchadd @modhelper extra" })), undefined);
});

// ---------- Switch-list store ----------

test("switch list persists across store instances on the same database", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kill-switch-list-"));
  const databasePath = join(dir, "streamweaver.sqlite");
  try {
    const first = new KillSwitchSwitchListStore({ databasePath, mode: "sqlite" });
    assert.equal(await first.add("spacemountainlive", "spacemountainlive", "@ModHelper"), true);
    assert.equal(await first.add("spacemountainlive", "spacemountainlive", "modhelper"), false, "re-adding is not a change");
    assert.deepEqual(await first.list("spacemountainlive", "spacemountainlive"), ["modhelper"]);
    await first.close();
    const second = new KillSwitchSwitchListStore({ databasePath, mode: "sqlite" });
    assert.deepEqual(await second.list("spacemountainlive", "spacemountainlive"), ["modhelper"], "the list survives a restart");
    assert.equal(await second.remove("spacemountainlive", "spacemountainlive", "modhelper"), true);
    assert.equal(await second.remove("spacemountainlive", "spacemountainlive", "modhelper"), false);
    assert.deepEqual(await second.list("spacemountainlive", "spacemountainlive"), []);
    await second.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---------- The EventSub hear road, exercised on fake sockets ----------

class FakeSocket {
  constructor() { this.readyState = 0; this.sent = []; this.handlers = new Map(); this.closed = false; }
  send(data) { this.sent.push(data); }
  close() { this.readyState = 3; this.closed = true; this.emit("close", { code: 1000 }); }
  addEventListener(type, listener) { const list = this.handlers.get(type) ?? []; list.push(listener); this.handlers.set(type, list); }
  emit(type, event = {}) { for (const listener of this.handlers.get(type) ?? []) listener(event); }
  receive(frame) { this.emit("message", { data: JSON.stringify(frame) }); }
}

const welcomeFrame = (sessionId = "sess-1") => ({
  metadata: { message_id: `w-${sessionId}`, message_type: "session_welcome", message_timestamp: new Date().toISOString() },
  payload: { session: { id: sessionId, status: "enabled", keepalive_timeout_seconds: 600, connected_at: new Date().toISOString() } },
});

const chatFrame = ({ broadcaster = "spacemountainlive", broadcasterId = "100", user, userId, text, badges = [] }) => ({
  metadata: { message_id: `n-${Math.random()}`, message_type: "notification", message_timestamp: new Date().toISOString(), subscription_type: "channel.chat.message", subscription_version: "1" },
  payload: {
    subscription: { id: "sub-1", type: "channel.chat.message", version: "1" },
    event: {
      broadcaster_user_id: broadcasterId, broadcaster_user_login: broadcaster, broadcaster_user_name: broadcaster,
      chatter_user_id: userId, chatter_user_login: user, chatter_user_name: user,
      message_id: `msg-${Math.random()}`, message: { text, fragments: [] },
      badges: badges.map((set_id) => ({ set_id, id: "1", info: "" })),
    },
  },
});

const fakeHelix = (users, subscriptions) => async (url, init = {}) => {
  const parsed = new URL(url);
  if (parsed.origin === "https://api.twitch.tv" && parsed.pathname === "/helix/users") {
    const login = parsed.searchParams.get("login");
    const id = users[login];
    return Response.json(id ? { data: [{ id, login }] } : { data: [] });
  }
  if (parsed.origin === "https://api.twitch.tv" && parsed.pathname === "/helix/eventsub/subscriptions") {
    subscriptions.push(JSON.parse(init.body));
    return Response.json({ data: [{ id: "sub-1", status: "enabled" }] }, { status: 202 });
  }
  throw new Error(`unexpected fetch ${url}`);
};

test("event parser takes the sender from Twitch's own stamp and only for watched channels", () => {
  const targets = new Map([["spacemountainlive", "spacemountainlive"]]);
  const frame = chatFrame({ user: "spacemountainlive", userId: "100", text: "!cover", badges: ["broadcaster"] });
  const own = parseKillSwitchEventSubEvent(frame.payload.event, targets, frame.metadata.message_timestamp);
  assert.equal(own?.actor.username, "spacemountainlive");
  assert.equal(own?.channelId, "spacemountainlive");
  assert.equal(own?.tenantId, "spacemountainlive");
  assert.deepEqual(own?.actor.roles, ["broadcaster", "member"]);
  const other = chatFrame({ broadcaster: "unwatched", broadcasterId: "999", user: "unwatched", userId: "999", text: "!cover" });
  assert.equal(parseKillSwitchEventSubEvent(other.payload.event, targets, frame.metadata.message_timestamp), undefined);
});

test("listener subscribes per written channel on the welcome frame and delivers stamped messages", async () => {
  const sockets = [];
  const subscriptions = [];
  const heard = [];
  const statuses = [];
  const listener = new KillSwitchEventSubListener({
    targets: [
      { tenantId: "spacemountainlive", channelId: "spacemountainlive" },
      { tenantId: "spacemountainlive", channelId: "mtman1987" },
    ],
    grantSource: { getGrant: async () => ({ status: "ready", accessToken: "tok", clientId: "cid", broadcasterId: "100" }) },
    onMessage: (message) => heard.push(message),
    onStatus: (event) => statuses.push(event),
    socketFactory: () => { const socket = new FakeSocket(); sockets.push(socket); return socket; },
    fetchImpl: fakeHelix({ spacemountainlive: "100", mtman1987: "200" }, subscriptions),
    reconnectDelayMs: 10,
  });
  listener.start();
  assert.equal(sockets.length, 1, "one EventSub socket for the tenant");
  sockets[0].receive(welcomeFrame());
  await until(() => subscriptions.length === 2);
  assert.deepEqual(subscriptions.map((s) => s.condition.broadcaster_user_id).sort(), ["100", "200"]);
  for (const sub of subscriptions) {
    assert.equal(sub.type, "channel.chat.message");
    assert.equal(sub.condition.user_id, "100", "the subscription's user is the grant's own broadcaster");
    assert.equal(sub.transport.method, "websocket");
    assert.equal(sub.transport.session_id, "sess-1");
  }
  assert.ok(statuses.some((s) => /listening on #mtman1987/.test(s.text)), "subscription outcomes reach the trail");
  assert.equal(sockets[0].sent.length, 0, "an EventSub listener never sends anything on its socket");

  sockets[0].receive(chatFrame({ user: "spacemountainlive", userId: "100", text: "!cover", badges: ["broadcaster"] }));
  await until(() => heard.length === 1);
  assert.equal(heard[0].text, "!cover");
  assert.equal(heard[0].actor.username, "spacemountainlive");
  listener.stop();
});

test("listener without a ready grant subscribes to nothing and says why", async () => {
  const sockets = [];
  const subscriptions = [];
  const statuses = [];
  const listener = new KillSwitchEventSubListener({
    targets: [{ tenantId: "spacemountainlive", channelId: "spacemountainlive" }],
    grantSource: { getGrant: async () => ({ status: "reauthorization-required", reason: "Authorize chat:listen for this broadcaster through SPMT Account." }) },
    onMessage: () => { throw new Error("must not hear without a subscription"); },
    onStatus: (event) => statuses.push(event),
    socketFactory: () => { const socket = new FakeSocket(); sockets.push(socket); return socket; },
    fetchImpl: fakeHelix({ spacemountainlive: "100" }, subscriptions),
    reconnectDelayMs: 10,
  });
  listener.start();
  sockets[0].receive(welcomeFrame());
  await until(() => statuses.some((s) => /cannot listen yet/.test(s.text)));
  assert.equal(subscriptions.length, 0);
  assert.ok(sockets[0].closed, "the session is dropped so the reconnect cadence can retry once the grant lands");
  listener.stop();
});

test("listener reconnects after a drop and stays silent after stop", async () => {
  const sockets = [];
  const listener = new KillSwitchEventSubListener({
    targets: [{ tenantId: "spacemountainlive", channelId: "spacemountainlive" }],
    grantSource: { getGrant: async () => ({ status: "ready", accessToken: "tok", clientId: "cid", broadcasterId: "100" }) },
    onMessage: () => {},
    socketFactory: () => { const socket = new FakeSocket(); sockets.push(socket); return socket; },
    fetchImpl: fakeHelix({ spacemountainlive: "100" }, []),
    reconnectDelayMs: 10,
  });
  listener.start();
  sockets[0].receive(welcomeFrame());
  await until(() => sockets.length === 1);
  sockets[0].close();
  await new Promise((resolve) => setTimeout(resolve, 40));
  listener.start();
  assert.equal(sockets.length, 2, "a dropped EventSub connection is re-established");
  listener.stop();
  assert.ok(sockets[1].closed, "stop closes the live socket");
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(sockets.length, 2, "no reconnect is scheduled after stop");
});

test("park on refusal is in the listener's shape: parked tenants are skipped and never timer-retried", () => {
  assert.match(listenerModule, /parkedReason/);
  assert.match(listenerModule, /private park\(connection: TenantConnection/);
  assert.match(listenerModule, /if \(connection\.parkedReason\) continue;/);
  assert.match(listenerModule, /connection\.parkedReason\) return;/);
});

test("listener parks on a Twitch subscription refusal: the refusal is trailed, no timer retry, a restart lifts the park", async () => {
  const sockets = [];
  const statuses = [];
  const attempts = [];
  const refusingHelix = async (url, init = {}) => {
    const parsed = new URL(url);
    if (parsed.origin === "https://api.twitch.tv" && parsed.pathname === "/helix/users") {
      return Response.json({ data: [{ id: "100", login: "spacemountainlive" }] });
    }
    if (parsed.origin === "https://api.twitch.tv" && parsed.pathname === "/helix/eventsub/subscriptions") {
      attempts.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ error: "Forbidden", status: 403, message: "user must be a moderator" }), { status: 403, headers: { "content-type": "application/json" } });
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  const listener = new KillSwitchEventSubListener({
    targets: [{ tenantId: "spacemountainlive", channelId: "spacemountainlive" }],
    grantSource: { getGrant: async () => ({ status: "ready", accessToken: "tok", clientId: "cid", broadcasterId: "100" }) },
    onMessage: () => { throw new Error("must not hear without a subscription"); },
    onStatus: (event) => statuses.push(event),
    socketFactory: () => { const socket = new FakeSocket(); sockets.push(socket); return socket; },
    fetchImpl: refusingHelix,
    reconnectDelayMs: 10,
  });
  listener.start();
  sockets[0].receive(welcomeFrame());
  await until(() => statuses.some((s) => /Twitch refused the chat subscription/.test(s.text) && /parked/.test(s.text)));
  assert.equal(attempts.length, 1, "one subscription attempt was made");
  assert.ok(sockets[0].closed, "the refused session is torn down");
  // The reconcile sweep keeps calling start(); a parked tenant never knocks again.
  listener.start();
  listener.start();
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(sockets.length, 1, "no reconnect is attempted while parked");
  assert.equal(attempts.length, 1, "the subscription is not re-attempted while parked");
  // A stop/start — the restart road — is a state change: the park lifts and it tries again.
  listener.stop();
  listener.start();
  assert.equal(sockets.length, 2, "after a restart the listener tries again");
  sockets[1].receive(welcomeFrame("sess-2"));
  await until(() => attempts.length === 2);
  listener.stop();
});

test("listener parks when Twitch revokes the subscription's authorization, and keeps reconnecting for other revocations", async () => {
  const revocationFrame = (status) => ({
    metadata: { message_id: `r-${status}`, message_type: "revocation", message_timestamp: new Date().toISOString(), subscription_type: "channel.chat.message", subscription_version: "1" },
    payload: { subscription: { id: "sub-1", type: "channel.chat.message", version: "1", status }, event: {} },
  });
  const sockets = [];
  const statuses = [];
  const subscriptions = [];
  const listener = new KillSwitchEventSubListener({
    targets: [{ tenantId: "spacemountainlive", channelId: "spacemountainlive" }],
    grantSource: { getGrant: async () => ({ status: "ready", accessToken: "tok", clientId: "cid", broadcasterId: "100" }) },
    onMessage: () => {},
    onStatus: (event) => statuses.push(event),
    socketFactory: () => { const socket = new FakeSocket(); sockets.push(socket); return socket; },
    fetchImpl: fakeHelix({ spacemountainlive: "100" }, subscriptions),
    reconnectDelayMs: 10,
  });
  listener.start();
  sockets[0].receive(welcomeFrame());
  await until(() => subscriptions.length === 1);
  sockets[0].receive(revocationFrame("authorization_revoked"));
  await until(() => statuses.some((s) => /Twitch revoked channel\.chat\.message \(authorization_revoked\)/.test(s.text) && /parked/.test(s.text)));
  listener.start();
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(sockets.length, 1, "no reconnect follows an authorization revocation");
  listener.stop();
});

// ---------- Runtime end to end: listener → verdict → state + trail ----------

test("runtime + EventSub listener: !cover flips the state the page polls, the switch list carries a listed user, and the trail shows all of it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kill-switch-eventsub-"));
  const databasePath = join(dir, "streamweaver.sqlite");
  const settings = new StreamWeaverRuntimeSettingsStore(databasePath);
  settings.setTwitchBroadcaster("spacemountainlive", "100");
  settings.close();
  const subscriptions = [];
  const grantCalls = [];
  const providerFetch = fakeHelix({ spacemountainlive: "100", mtman1987: "200" }, subscriptions);
  const client = {
    publishEvent: async () => ({}),
    request: async () => ({}),
    issueProviderGrant: async (...args) => { grantCalls.push(args); return { expiresAt: "2099-01-01T00:00:00Z", credential: { accessToken: "tok", metadata: { clientId: "cid" } } }; },
  };
  const socket = new FakeSocket();
  const makeRuntime = () => new StreamWeaverProviderRuntime({
    databasePath,
    client,
    providerGrants: client,
    egress: { send: async () => ({ providerMessageId: "sent" }) },
    allowAssistant: false,
    allowProviderWrites: true,
    providerFetch,
    connections: [{ tenantId: "spacemountainlive", provider: "twitch", connectionId: "twitch-bot-test", channelId: "mtman1987", desired: true }],
    killSwitchListener: { socketFactory: () => socket, reconnectDelayMs: 50, testPhaseAnySender: false },
  });
  const covered = () => {
    const reader = new KillSwitchCoverStore(databasePath);
    try { return JSON.parse(handleKillSwitchState(reader, "spacemountainlive", new Date().toISOString()).body).covered; }
    finally { reader.close(); }
  };
  const trail = () => {
    const reader = new KillSwitchCoverStore(databasePath);
    try { return reader.readTrail("spacemountainlive", 200); }
    finally { reader.close(); }
  };
  const runtime = makeRuntime();
  try {
    await runtime.reconcile();
    socket.receive(welcomeFrame());
    await until(() => subscriptions.length === 2);
    assert.ok(grantCalls.some((args) => args[3] === "chat:listen" && args[4].join(" ") === "user:read:chat"), "the listener drew the read-only chat:listen grant");

    const say = async (frame, verdict) => {
      socket.receive(frame);
      await until(() => trail().some((row) => row.verdict === verdict));
    };
    // A viewer typing the exact words produces exactly nothing.
    await say(chatFrame({ user: "someviewer", userId: "222", text: "!cover" }), "rejected: sender someviewer is neither the broadcaster of #spacemountainlive nor on its switch list");
    assert.equal(covered(), false);
    // The broadcaster's own message covers; their !uncover releases.
    await say(chatFrame({ user: "spacemountainlive", userId: "100", text: "!cover", badges: ["broadcaster"] }), "cover written (broadcaster)");
    assert.equal(covered(), true, "the state the page polls reads covered after the broadcaster's !cover");
    await say(chatFrame({ user: "spacemountainlive", userId: "100", text: "!uncover", badges: ["broadcaster"] }), "cover cleared (broadcaster)");
    assert.equal(covered(), false);
    // An unlisted helper cannot fire it, and cannot add themselves.
    await say(chatFrame({ user: "modhelper", userId: "333", text: "!cover" }), "rejected: sender modhelper is neither the broadcaster of #spacemountainlive nor on its switch list");
    await say(chatFrame({ user: "modhelper", userId: "333", text: "!switchadd @modhelper" }), "rejected: sender modhelper is not the broadcaster of #spacemountainlive, and only the broadcaster changes the switch list");
    assert.equal(covered(), false);
    // The broadcaster adds the helper; now the helper's !cover lands.
    await say(chatFrame({ user: "spacemountainlive", userId: "100", text: "!switchadd @modhelper", badges: ["broadcaster"] }), "switch list: @modhelper added by the broadcaster");
    await say(chatFrame({ user: "modhelper", userId: "333", text: "!cover" }), "cover written (switch list)");
    assert.equal(covered(), true, "a listed user's !cover flips the same state");
    await say(chatFrame({ user: "spacemountainlive", userId: "100", text: "!uncover", badges: ["broadcaster"] }), "cover cleared (broadcaster)");
    // Removal takes the power back.
    await say(chatFrame({ user: "spacemountainlive", userId: "100", text: "!switchremove @modhelper", badges: ["broadcaster"] }), "switch list: @modhelper removed by the broadcaster");
    await say(chatFrame({ user: "modhelper", userId: "333", text: "!cover" }), "rejected: sender modhelper is neither the broadcaster of #spacemountainlive nor on its switch list");
    assert.equal(covered(), false);
    // Ordinary chat is trailed too — everything heard, with its verdict.
    await say(chatFrame({ user: "someviewer", userId: "222", text: "hello everyone" }), "heard");
    // Re-add the helper so the restart below proves the list persisted.
    await say(chatFrame({ user: "spacemountainlive", userId: "100", text: "!switchadd @modhelper", badges: ["broadcaster"] }), "switch list: @modhelper added by the broadcaster");
  } finally { await runtime.close(); }

  // Restart on the same database: the list the broadcaster built is
  // still there, and the helper's !cover still lands — the list is
  // durable state, not a memory of the process that heard the command.
  const socket2 = new FakeSocket();
  const runtime2 = new StreamWeaverProviderRuntime({
    databasePath,
    client,
    providerGrants: client,
    egress: { send: async () => ({ providerMessageId: "sent" }) },
    allowAssistant: false,
    allowProviderWrites: true,
    providerFetch,
    connections: [{ tenantId: "spacemountainlive", provider: "twitch", connectionId: "twitch-bot-test", channelId: "mtman1987", desired: true }],
    killSwitchListener: { socketFactory: () => socket2, reconnectDelayMs: 50, testPhaseAnySender: false },
  });
  try {
    await runtime2.reconcile();
    socket2.receive(welcomeFrame("sess-2"));
    await until(() => subscriptions.length === 4);
    socket2.receive(chatFrame({ user: "modhelper", userId: "333", text: "!cover" }));
    await until(() => trail().filter((row) => row.verdict === "cover written (switch list)").length >= 2);
    assert.equal(covered(), true, "after a restart the persisted switch list still authorizes the helper");
  } finally { await runtime2.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("runtime in the test phase (the shipped default): a stranger's !cover lands with the test-phase verdict, and the list commands stay the broadcaster's", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kill-switch-test-phase-"));
  const databasePath = join(dir, "streamweaver.sqlite");
  const settings = new StreamWeaverRuntimeSettingsStore(databasePath);
  settings.setTwitchBroadcaster("spacemountainlive", "100");
  settings.close();
  const subscriptions = [];
  const providerFetch = fakeHelix({ spacemountainlive: "100", mtman1987: "200" }, subscriptions);
  const client = {
    publishEvent: async () => ({}),
    request: async () => ({}),
    issueProviderGrant: async () => ({ expiresAt: "2099-01-01T00:00:00Z", credential: { accessToken: "tok", metadata: { clientId: "cid" } } }),
  };
  const socket = new FakeSocket();
  const runtime = new StreamWeaverProviderRuntime({
    databasePath,
    client,
    providerGrants: client,
    egress: { send: async () => ({ providerMessageId: "sent" }) },
    allowAssistant: false,
    allowProviderWrites: true,
    providerFetch,
    connections: [{ tenantId: "spacemountainlive", provider: "twitch", connectionId: "twitch-bot-test", channelId: "mtman1987", desired: true }],
    killSwitchListener: { socketFactory: () => socket, reconnectDelayMs: 50 },
  });
  const covered = () => {
    const reader = new KillSwitchCoverStore(databasePath);
    try { return JSON.parse(handleKillSwitchState(reader, "spacemountainlive", new Date().toISOString()).body).covered; }
    finally { reader.close(); }
  };
  const trail = () => {
    const reader = new KillSwitchCoverStore(databasePath);
    try { return reader.readTrail("spacemountainlive", 200); }
    finally { reader.close(); }
  };
  try {
    await runtime.reconcile();
    socket.receive(welcomeFrame());
    await until(() => subscriptions.length === 2);
    const say = async (frame, verdict) => {
      socket.receive(frame);
      await until(() => trail().some((row) => row.verdict === verdict));
    };
    // Any sender fires it while the gate is off — and the trail says so.
    await say(chatFrame({ user: "someviewer", userId: "222", text: "!cover" }), "cover written (test phase: sender gate off — accepted from any sender)");
    assert.equal(covered(), true, "a stranger's !cover flips the state the page polls while the gate is off");
    await say(chatFrame({ user: "someoneelse", userId: "444", text: "!uncover" }), "cover cleared (test phase: sender gate off — accepted from any sender)");
    assert.equal(covered(), false);
    // The broadcaster's own acceptance keeps its own verdict.
    await say(chatFrame({ user: "spacemountainlive", userId: "100", text: "!cover", badges: ["broadcaster"] }), "cover written (broadcaster)");
    assert.equal(covered(), true);
    await say(chatFrame({ user: "spacemountainlive", userId: "100", text: "!uncover", badges: ["broadcaster"] }), "cover cleared (broadcaster)");
    // The list itself did not open with the gate: a stranger still cannot extend it.
    await say(chatFrame({ user: "someviewer", userId: "222", text: "!switchadd @someviewer" }), "rejected: sender someviewer is not the broadcaster of #spacemountainlive, and only the broadcaster changes the switch list");
    assert.equal(covered(), false);
  } finally { await runtime.close(); rmSync(dir, { recursive: true, force: true }); }
});

// ---------- Durable memory: the cover and the selection outlive the snapshot chain ----------

// The seams KillSwitchCoverStore and StreamWeaverRuntimeSettingsStore
// consume, backed by a real KillSwitchDurableStore over a sqlite file
// standing in for the durable store (the same record road production
// runs in turso mode on Node 2).
const durableSeam = (durable) => ({
  readCoverState: async (tenantId, channelId) => {
    const state = await durable.coverState(tenantId, channelId);
    return state.kind === "covered"
      ? { kind: "covered", coveredUntil: state.record.coveredUntil, updatedAt: state.record.updatedAt }
      : state.kind === "cleared"
        ? { kind: "cleared", clearedAt: state.tombstone.clearedAt }
        : { kind: "none" };
  },
  writeCover: (record) => durable.writeCover(record),
  writeCleared: (record) => durable.writeCleared(record.tenantId, record.channelId, record.clearedAt),
});
const selectionSeam = (durable) => ({
  readSelection: async (tenantId) => {
    const record = await durable.readTwitchSelection(tenantId);
    return record ? { broadcasterId: record.broadcasterId, updatedAt: record.updatedAt } : undefined;
  },
  writeSelection: (record) => durable.writeTwitchSelection(record),
});
const settle = () => new Promise((resolve) => setTimeout(resolve, 25));

test("Defect Two: a cover cleared before a restart stays cleared when the restart restores an older snapshot", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kill-switch-durable-"));
  const databasePath = join(dir, "streamweaver.sqlite");
  const snapshotPath = join(dir, "snapshot.sqlite");
  const durablePath = join(dir, "durable.sqlite");
  try {
    const durable = new KillSwitchDurableStore({ databasePath: durablePath, mode: "sqlite" });
    const seam = durableSeam(durable);
    const first = new KillSwitchCoverStore(databasePath, seam);
    first.setCover("spacemountainlive", "mtman1987", "2999-01-01T00:10:00.000Z", "2026-12-29T19:23:12.000Z");
    await settle();
    first.close();
    // The whole-file snapshot the restart will restore is taken now —
    // it holds the cover, exactly like the 19:24:20Z snapshot did.
    copyFileSync(databasePath, snapshotPath);
    const second = new KillSwitchCoverStore(databasePath, seam);
    second.clearCover("spacemountainlive", "mtman1987");
    await settle();
    second.close();
    // The restart: the live file is replaced by the older snapshot.
    rmSync(databasePath, { force: true });
    copyFileSync(snapshotPath, databasePath);
    const third = new KillSwitchCoverStore(databasePath, seam);
    assert.equal(third.readCover("mtman1987", "2026-12-29T19:26:00.000Z").covered, true, "before the restore, the snapshot's resurrected cover is what the page would show — the defect itself");
    await third.restoreCover("spacemountainlive", "mtman1987");
    assert.equal(third.readCover("mtman1987", "2026-12-29T19:26:00.000Z").covered, false, "a cleared cover stays cleared across the restart");
    third.close();
    await durable.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("durable cover: a live cover set before a full local wipe is restored, and a durable outage degrades instead of throwing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kill-switch-durable-wipe-"));
  const databasePath = join(dir, "streamweaver.sqlite");
  const durablePath = join(dir, "durable.sqlite");
  try {
    const durable = new KillSwitchDurableStore({ databasePath: durablePath, mode: "sqlite" });
    const seam = durableSeam(durable);
    const first = new KillSwitchCoverStore(databasePath, seam);
    first.setCover("spacemountainlive", "mtman1987", "2999-01-01T00:10:00.000Z", "2026-12-29T19:23:12.000Z");
    await settle();
    first.close();
    rmSync(databasePath, { force: true });
    const second = new KillSwitchCoverStore(databasePath, seam);
    await second.restoreCover("spacemountainlive", "mtman1987");
    assert.equal(second.readCover("mtman1987", "2026-12-29T19:24:00.000Z").covered, true, "the cover's home is the durable store, not the wiped file");
    second.close();
    await durable.close();
    // A durable seam that throws on every call: the restore names the
    // failure and the local state stands; nothing throws upward.
    const broken = {
      readCoverState: async () => { throw new Error("durable down"); },
      writeCover: async () => { throw new Error("durable down"); },
      writeCleared: async () => { throw new Error("durable down"); },
    };
    const third = new KillSwitchCoverStore(databasePath, broken);
    await third.restoreCover("spacemountainlive", "mtman1987");
    third.setCover("spacemountainlive", "mtman1987", "2999-01-01T00:10:00.000Z", "2026-12-29T19:25:00.000Z");
    await settle();
    assert.equal(third.readCover("mtman1987", "2026-12-29T19:26:00.000Z").covered, true, "the local cover stands while the durable store is down");
    third.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("twitch selection: the durable record restores the selection after a wipe and outranks a stale local row", async () => {
  const dir = mkdtempSync(join(tmpdir(), "twitch-selection-durable-"));
  const databasePath = join(dir, "streamweaver.sqlite");
  const durablePath = join(dir, "durable.sqlite");
  try {
    const durable = new KillSwitchDurableStore({ databasePath: durablePath, mode: "sqlite" });
    const seam = selectionSeam(durable);
    const first = new StreamWeaverRuntimeSettingsStore(databasePath, seam);
    first.setTwitchBroadcaster("spacemountainlive", "94371378");
    await settle();
    first.close();
    // Full wipe: the fresh instance hydrates the selection from the
    // durable store — no Integrations save, no repair road.
    rmSync(databasePath, { force: true });
    const second = new StreamWeaverRuntimeSettingsStore(databasePath, seam);
    await second.restoreTwitchBroadcaster("spacemountainlive");
    assert.equal(second.twitchBroadcaster("spacemountainlive"), "94371378", "the selection survives the wipe through the durable store");
    second.close();
    await durable.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("twitch selection merge: a newer durable record wins, a newer local row stands and refreshes the durable record, a local-only row is adopted upward", async () => {
  const dir = mkdtempSync(join(tmpdir(), "twitch-selection-merge-"));
  const durablePath = join(dir, "durable.sqlite");
  try {
    const durable = new KillSwitchDurableStore({ databasePath: durablePath, mode: "sqlite" });
    const seam = selectionSeam(durable);
    // Durable newer: the local (stale snapshot) row is replaced.
    await durable.writeTwitchSelection({ tenantId: "tenant_b", broadcasterId: "94371378", updatedAt: "2999-01-01T00:00:00.000Z" });
    const pathB = join(dir, "b.sqlite");
    const bareB = new StreamWeaverRuntimeSettingsStore(pathB);
    bareB.setTwitchBroadcaster("tenant_b", "111111");
    bareB.close();
    const storeB = new StreamWeaverRuntimeSettingsStore(pathB, seam);
    await storeB.restoreTwitchBroadcaster("tenant_b");
    assert.equal(storeB.twitchBroadcaster("tenant_b"), "94371378", "the newer durable record outranks the stale local row");
    storeB.close();
    // Local newer: the local row stands and the durable record is
    // refreshed so the two agree again.
    await durable.writeTwitchSelection({ tenantId: "tenant_c", broadcasterId: "94371378", updatedAt: "2000-01-01T00:00:00.000Z" });
    const pathC = join(dir, "c.sqlite");
    const bareC = new StreamWeaverRuntimeSettingsStore(pathC);
    bareC.setTwitchBroadcaster("tenant_c", "222222");
    bareC.close();
    const storeC = new StreamWeaverRuntimeSettingsStore(pathC, seam);
    await storeC.restoreTwitchBroadcaster("tenant_c");
    assert.equal(storeC.twitchBroadcaster("tenant_c"), "222222", "the newer local row stands");
    assert.equal((await durable.readTwitchSelection("tenant_c"))?.broadcasterId, "222222", "and the durable record is refreshed to agree");
    storeC.close();
    // Adoption: a selection that exists only locally (written before
    // the durable road, or while it was down) is adopted upward by the
    // restore instead of being lost.
    const pathD = join(dir, "d.sqlite");
    const bareD = new StreamWeaverRuntimeSettingsStore(pathD);
    bareD.setTwitchBroadcaster("tenant_local", "1213513185");
    bareD.close();
    const storeD = new StreamWeaverRuntimeSettingsStore(pathD, seam);
    await storeD.restoreTwitchBroadcaster("tenant_local");
    assert.equal((await durable.readTwitchSelection("tenant_local"))?.broadcasterId, "1213513185", "the local-only selection is adopted into the durable store");
    storeD.close();
    await durable.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
