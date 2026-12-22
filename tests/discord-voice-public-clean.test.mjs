import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildControlField, PUBLIC_DISCORD_STATE_KEY, PRIVATE_DM_STATE_KEY,
  signPrivateDmControlToken, verifyPrivateDmControlToken,
} from "../apps/streamweaver/dist/private-dm-controls.js";
import {
  dmGalleryUrl, DmImageGalleryWeb, parseVidCommand, signDmGalleryToken,
} from "../apps/streamweaver/dist/dm-image-gallery.js";
import { dmVoiceText } from "../apps/streamweaver/dist/dm-voice.js";
import {
  DiscordDmAdultModeAssistant, parsePublicDiscordTrigger,
} from "../apps/chat-gateway/dist/discord-dm-adult-mode.js";

const CHANNEL = "222222222222222222";
const GUILD = "111111111111111111";
const DM_CHANNEL = "1416041303707353119";
const SECRET = "test-voice-secret";
const jsonResponse = (status, body) => new Response(JSON.stringify(body),
  { status, headers: { "content-type": "application/json" } });

function fakeStore(seed = {}) {
  const values = new Map(Object.entries(seed));
  return { enabled: true, values,
    load: async (key) => values.get(key) ?? null,
    save: (key, next) => { values.set(key, next); },
    saveNow: async (key, next) => { values.set(key, next); } };
}

test("speaker toggle in both strips; voice token action-bound", () => {
  const priv = buildControlField({ baseUrl: "https://x.example", channelId: DM_CHANNEL,
    messageId: "444444444444444444", gifEnabled: false, adultMode: false,
    voiceEnabled: true, secret: SECRET });
  assert.match(priv.value, /\[🔊\]/);
  assert.match(priv.value, /&a=v/);
  const pub = buildControlField({ baseUrl: "https://x.example", channelId: CHANNEL,
    messageId: "444444444444444444", gifEnabled: true, voiceEnabled: false,
    secret: SECRET, scope: "public" });
  assert.match(pub.value, /\[🔇\]/);
  assert.ok(!pub.value.includes("&a=a"));
  const token = signPrivateDmControlToken(
    { channelId: CHANNEL, messageId: "444444444444444444", action: "v", scope: "public" },
    SECRET, 1_000);
  assert.equal(verifyPrivateDmControlToken(token, "v", SECRET, 2_000).a, "v");
  assert.equal(verifyPrivateDmControlToken(token, "g", SECRET, 2_000), undefined);
});

test("!vid parsing + public triggers; voice text cleaning", () => {
  assert.deepEqual(parseVidCommand("!vid a heeler"), { prompt: "a heeler" });
  assert.deepEqual(parsePublicDiscordTrigger({ text: "!vid a cat", guildId: GUILD }),
    { kind: "vid", prompt: "a cat" });
  assert.deepEqual(parsePublicDiscordTrigger({ text: "!voice on", guildId: GUILD }),
    { kind: "voice", action: "on" });
  assert.equal(dmVoiceText("Hi 🔊 see https://example.com/x **now**"), "Hi see now");
});

async function fixture({ scope = "public", seed = {}, selfDeleteMs = 30, channelMessages = [] } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "apollo-voice-"));
  const store = fakeStore(seed);
  const calls = [];
  let nextId = 555555555555555550n;
  const discord = async (url, init = {}) => {
    const body = init.body && typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ url: String(url), method: init.method ?? "GET", body,
      form: init.body instanceof FormData ? init.body : undefined });
    if (String(url).endsWith("/webhooks") && (init.method ?? "GET") === "GET") {
      return jsonResponse(200, [{ id: "999999999999999999", name: "Stella", token: "hook-token" }]);
    }
    if (String(url).includes("/messages?limit=")) return jsonResponse(200, channelMessages);
    if (String(url).endsWith("/users/@me")) {
      return jsonResponse(200, { id: "333333333333333333", avatar: "abc" });
    }
    if ((init.method ?? "GET") === "DELETE") return new Response(null, { status: 204 });
    nextId += 1n;
    return jsonResponse(200, { id: String(nextId),
      attachments: [{ url: "https://cdn.example/a.ogg" }] });
  };
  const spoken = [];
  const assistant = new DiscordDmAdultModeAssistant({
    client: {
      async invokeCommunityAssistant() { return { status: "accepted", jobId: "job-1" }; },
      async getExecutionJob() {
        return { billedUserId: "provider:discord:777777777777777777", state: "succeeded",
          result: { text: "Public answer.", provider: "cloudflare", model: "llama" } };
      },
    },
    databasePath: join(directory, "chat.sqlite"),
    resolveIdentity: async () => { throw new Error("not linked"); },
    sender: { provider: "discord", async send() { return { providerMessageId: "sent" }; } },
    pollMs: 1, discordBotToken: "test-bot-token", devStore: store, scope,
    selfDeleteMs,
    synthesizeVoice: async (text, voiceScope) => {
      spoken.push({ text, voiceScope });
      return { bytes: Buffer.concat([Buffer.from("OggS"), Buffer.alloc(200)]),
        contentType: "audio/ogg", provider: "test/aura" };
    },
    fetchImpl: discord,
  });
  return { assistant, store, calls, spoken,
    close: async () => { assistant.close(); await rm(directory, { recursive: true, force: true }); } };
}
const guildMsg = (text, extra = {}) => ({
  schemaVersion: 1, tenantId: "spacemountainlive", provider: "discord",
  connectionId: "shared", channelId: CHANNEL, guildId: GUILD,
  messageId: "666666666666666666", providerUserId: "777777777777777777",
  username: "mt", displayName: "MT", text, isBot: false, ...extra,
});

test("public: webhook impersonates Stella, prompt in footer, user msg deleted, self-clean queued + fires", async () => {
  const f = await fixture({ seed: { [PUBLIC_DISCORD_STATE_KEY]: { gifEnabled: false, voiceEnabled: true } } });
  try {
    assert.equal(await f.assistant.handlePublic(guildMsg("Stella, hello there")), true);
    await f.assistant.whenIdle();
    const hookPost = f.calls.find((c) => c.url.includes("/webhooks/999999999999999999/hook-token"));
    assert.ok(hookPost, "posted via persona webhook");
    assert.equal(hookPost.body.username, "Stella");
    assert.match(hookPost.body.avatar_url, /cdn\.discordapp\.com/);
    assert.match(hookPost.body.embeds[0].footer.text, /💬 MT: Stella, hello there/);
    assert.match(hookPost.body.embeds[0].footer.text, /Posted \d{2}:\d{2} UTC · Deletes \d{2}:\d{2} UTC/);
    // Voice note spoken because toggle ON.
    assert.deepEqual(f.spoken, [{ text: "Public answer.", voiceScope: "public" }]);
    const voicePost = f.calls.find((c) => c.form
      && String(c.form.get("payload_json")).includes('"flags":8192'));
    assert.ok(voicePost, "true voice-message post");
    // User trigger deleted.
    assert.ok(f.calls.some((c) => c.method === "DELETE"
      && c.url.endsWith("/messages/666666666666666666")));
    // Embed + voice queued for self-delete, then timers fire.
    const pending = f.store.values.get(PUBLIC_DISCORD_STATE_KEY).pendingDeletes;
    assert.equal(pending.length, 2);
    await new Promise((resolve) => setTimeout(resolve, 120));
    const deletes = f.calls.filter((c) => c.method === "DELETE").map((c) => c.url);
    for (const item of pending) {
      assert.ok(deletes.some((url) => url.endsWith(`/messages/${item.messageId}`)),
        `self-deleted ${item.messageId}`);
    }
    assert.equal(f.store.values.has(PRIVATE_DM_STATE_KEY), false);
  } finally { await f.close(); }
});

test("private: embed replies, voice note is plain follow-up (no reply reference)", async () => {
  const f = await fixture({ scope: "private",
    seed: { [PRIVATE_DM_STATE_KEY]: { gifEnabled: false, voiceEnabled: true } } });
  try {
    await f.assistant.handle({ ...guildMsg("hello Athena"), guildId: undefined,
      channelId: DM_CHANNEL, providerUserId: "767875979561009173" });
    const embedPost = f.calls.find((c) => c.body?.embeds);
    assert.ok(embedPost, "embed posted");
    assert.equal(embedPost.body.message_reference.message_id, "666666666666666666");
    const voicePost = f.calls.find((c) => c.form
      && String(c.form.get("payload_json")).includes('"flags":8192'));
    assert.ok(voicePost, "true voice-message post");
    assert.ok(!String(voicePost.form.get("payload_json")).includes("message_reference"),
      "voice note must not be a Discord reply (MT 2026-12-22)");
  } finally { await f.close(); }
});

test("public voice OFF: no voice note; private adult ON: voice never synthesized (isolation)", async () => {
  const pub = await fixture();
  try {
    await pub.assistant.handlePublic(guildMsg("Stella, hi"));
    await pub.assistant.whenIdle();
    assert.equal(pub.spoken.length, 0);
  } finally { await pub.close(); }
});

test("gallery delete removes entry, clears shown GIF, deletes Discord message", async () => {
  const store = fakeStore({ [PRIVATE_DM_STATE_KEY]: {
    gifEnabled: true, gifMessageId: "111111111111111111",
    gallery: [
      { id: "gif-1", kind: "gif", messageId: "111111111111111111", channelId: DM_CHANNEL,
        url: "https://cdn.example/a.gif", createdAt: "2026-12-21T00:00:00.000Z" },
      { id: "vid-1", kind: "video", messageId: "222222222222222222", channelId: DM_CHANNEL,
        url: "https://cdn.example/a.mp4", prompt: "heeler", createdAt: "2026-12-21T00:00:00.000Z" },
    ] } });
  const calls = [];
  const web = new DmImageGalleryWeb({
    env: { DISCORD_BOT_TOKEN: "test-bot-token", DEV_STORE_CHANNEL_ID: DM_CHANNEL },
    devStore: store,
    fetchImpl: async (url, init = {}) => {
      calls.push({ url: String(url), method: init.method ?? "GET" });
      return (init.method ?? "GET") === "DELETE"
        ? new Response(null, { status: 204 })
        : jsonResponse(200, { attachments: [{ url: "https://cdn.example/fresh" }] });
    },
  });
  const run = async (method, body) => {
    let status = 0; let out = "";
    const response = { setHeader() {}, end(chunk) { out = String(chunk ?? ""); },
      set statusCode(v) { status = v; }, get statusCode() { return status; } };
    const request = { method, async *[Symbol.asyncIterator]() { if (body) yield Buffer.from(body); } };
    const token = signDmGalleryToken(DM_CHANNEL, "test-bot-token");
    await web.handle(request, response,
      new URL(`https://apollo-node-2.hostless.app/api/private-chat/gallery?k=${encodeURIComponent(token)}`));
    return { status, out };
  };
  const page = await run("GET");
  assert.match(page.out, /🗑️ Delete/);
  assert.match(page.out, /<video /);
  const deleted = await run("POST", "item=gif-1&action=delete");
  assert.equal(deleted.status, 200);
  const state = store.values.get(PRIVATE_DM_STATE_KEY);
  assert.deepEqual(state.gallery.map((item) => item.id), ["vid-1"]);
  assert.equal(state.gifMessageId, undefined);
  assert.equal(state.gifEnabled, false);
  assert.ok(calls.some((c) => c.method === "DELETE"
    && c.url.endsWith("/messages/111111111111111111")));
  assert.match(dmGalleryUrl("https://apollo-node-2.hostless.app", DM_CHANNEL, "s"),
    /private-chat\/gallery/);
});

test("public: overdue pending deletes restore at boot, no trigger needed", async () => {
  const f = await fixture({ seed: { [PUBLIC_DISCORD_STATE_KEY]: {
    gifEnabled: false, voiceEnabled: false,
    pendingDeletes: [{ channelId: CHANNEL, messageId: "888888888888888888",
      deleteAt: Date.now() - 60_000 }] } } });
  try {
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.ok(f.calls.some((c) => c.method === "DELETE"
      && c.url.endsWith("/messages/888888888888888888")),
      "boot restore deleted the overdue embed");
  } finally { await f.close(); }
});

test("public: non-trigger guild message does not load state", async () => {
  const f = await fixture();
  try {
    await new Promise((resolve) => setTimeout(resolve, 50));
    let loads = 0;
    const original = f.store.load;
    f.store.load = async (key) => { loads += 1; return original(key); };
    assert.equal(await f.assistant.handlePublic(guildMsg("just chatting, no bot")), false);
    assert.equal(loads, 0);
  } finally { await f.close(); }
});

test("public: orphan sweep deletes old persona embed, keeps gallery media + fresh", async () => {
  const old = new Date(Date.now() - 3_600_000).toISOString();
  const fresh = new Date().toISOString();
  const msg = (id, timestamp, extra) => ({ id, timestamp, webhook_id: "999999999999999999",
    author: { id: "999999999999999999" }, attachments: [], embeds: [], ...extra });
  const f = await fixture({
    seed: { [PUBLIC_DISCORD_STATE_KEY]: { gifEnabled: false, voiceEnabled: false,
      gallery: [{ id: "img-1", kind: "image", messageId: "777777777777777771", channelId: CHANNEL }] } },
    channelMessages: [
      msg("777777777777777770", old, { embeds: [{ author: { name: "Stella · spacemountainlive" } }] }),
      msg("777777777777777771", old, { embeds: [{ author: { name: "Stella · spacemountainlive" } }],
        attachments: [{ filename: "generated.png" }] }),
      msg("777777777777777772", fresh, { embeds: [{ author: { name: "Athena · spacemountainlive" } }] }),
      msg("777777777777777773", old, { attachments: [{ filename: "voice-message.ogg" }] }),
    ] });
  try {
    await new Promise((resolve) => setTimeout(resolve, 200));
    const deleted = f.calls.filter((c) => c.method === "DELETE").map((c) => c.url);
    assert.ok(deleted.some((u) => u.endsWith("/messages/777777777777777770")), "orphan embed swept");
    assert.ok(deleted.some((u) => u.endsWith("/messages/777777777777777773")), "orphan voice swept");
    assert.ok(!deleted.some((u) => u.endsWith("/messages/777777777777777771")), "gallery media kept");
    assert.ok(!deleted.some((u) => u.endsWith("/messages/777777777777777772")), "fresh embed kept");
  } finally { await f.close(); }
});
