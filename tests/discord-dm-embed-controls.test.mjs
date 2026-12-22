import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  applyGifToEmbed, attachControls, buildAthenaEmbed, buildControlField,
  chunkEmbedText, signPrivateDmControlToken, verifyPrivateDmControlToken,
} from "../apps/streamweaver/dist/private-dm-controls.js";
import { DiscordDmAdultModeAssistant } from "../apps/chat-gateway/dist/discord-dm-adult-mode.js";

const SECRET = "test-control-secret";
const CHANNEL = "1416041303707353119";
const MESSAGE = "1416041303707353120";
const GIF_MESSAGE = "1416041303707353999";

test("control token round-trips and binds channel, message, action", () => {
  const token = signPrivateDmControlToken(
    { channelId: CHANNEL, messageId: MESSAGE, action: "g", gifMessageId: GIF_MESSAGE }, SECRET, 1_000);
  const payload = verifyPrivateDmControlToken(token, "g", SECRET, 2_000);
  assert.equal(payload.c, CHANNEL);
  assert.equal(payload.m, MESSAGE);
  assert.equal(payload.a, "g");
  assert.equal(payload.g, GIF_MESSAGE);
  // Action binding: a GIF token cannot delete.
  assert.equal(verifyPrivateDmControlToken(token, "d", SECRET, 2_000), undefined);
});

test("control token rejects tampering, wrong secret, and expiry", () => {
  const token = signPrivateDmControlToken(
    { channelId: CHANNEL, messageId: MESSAGE, action: "d" }, SECRET, 1_000);
  const [body, signature] = token.split(".");
  const forged = Buffer.from(JSON.stringify(
    { v: 1, c: CHANNEL, m: "999999999999999999", a: "d", e: Date.now() + 1e9 })).toString("base64url");
  assert.equal(verifyPrivateDmControlToken(`${forged}.${signature}`, "d", SECRET, 2_000), undefined);
  assert.equal(verifyPrivateDmControlToken(token, "d", "other-secret", 2_000), undefined);
  assert.equal(verifyPrivateDmControlToken(`${body}.${signature}x`, "d", SECRET, 2_000), undefined);
  const expired = signPrivateDmControlToken(
    { channelId: CHANNEL, messageId: MESSAGE, action: "d" }, SECRET, 1_000 - 31 * 24 * 60 * 60 * 1000);
  assert.equal(verifyPrivateDmControlToken(expired, "d", SECRET, 1_000), undefined);
  assert.equal(verifyPrivateDmControlToken("", "d", SECRET), undefined);
  assert.equal(verifyPrivateDmControlToken(token, "d", ""), undefined);
});

test("control field is an emoji masked-link strip with no components", () => {
  const field = buildControlField({
    baseUrl: "https://apollo-node-2.hostless.app", channelId: CHANNEL,
    messageId: MESSAGE, gifEnabled: false, gifMessageId: GIF_MESSAGE, secret: SECRET, nowMs: 1_000,
  });
  assert.equal(field.name, "\u200B");
  assert.match(field.value, /^\[🎞️\]\(https:\/\/apollo-node-2\.hostless\.app\/api\/private-chat\/control\?k=[^)]+&a=g\)/);
  assert.match(field.value, /\[🗑️\]\(https:\/\/apollo-node-2\.hostless\.app\/api\/private-chat\/control\?k=[^)]+&a=d\)$/);
  const on = buildControlField({
    baseUrl: "https://apollo-node-2.hostless.app/", channelId: CHANNEL,
    messageId: MESSAGE, gifEnabled: true, secret: SECRET, nowMs: 1_000,
  });
  assert.match(on.value, /^\[🚫\]/);
  assert.match(field.value, /\[🔒\]\([^)]+&a=a\)/);
  const adult = buildControlField({ baseUrl: "https://apollo-node-2.hostless.app", channelId: CHANNEL, messageId: MESSAGE, gifEnabled: false, adultMode: true, secret: SECRET, nowMs: 1_000 });
  assert.match(adult.value, /\[🔞\]\([^)]+&a=a\)/);
  const embed = buildAthenaEmbed("hello");
  assert.equal(embed.author.name, "Athena · spacemountainlive");
  assert.match(embed.footer.text, /^Posted \d{2}:\d{2} UTC$/);
  assert.ok(!("components" in embed));
  assert.ok(!embed.footer.text.includes("http"));
});

// Strip-missing regression (MT 2026-12-21): with a saved special GIF,
// the 4-link private strip baked gifMessageId + "private" scope into
// every token and measured ~1136 chars — over Discord's 1024-char
// embed field-value cap, so the control-strip PATCH 400'd and the
// reply landed with no speaker/trash strip.
test("control field stays within Discord's 1024-char field cap with GIF saved", () => {
  const field = buildControlField({
    baseUrl: "https://apollo-node-2.hostless.app", channelId: CHANNEL,
    messageId: MESSAGE, gifEnabled: true, adultMode: true, voiceEnabled: true,
    gifMessageId: GIF_MESSAGE, secret: SECRET, nowMs: 1_000,
  });
  assert.ok(field.value.length <= 1024, `field value ${field.value.length} chars`);
  assert.match(field.value, /\[🚫\]/);
  assert.match(field.value, /\[🔞\]/);
  assert.match(field.value, /\[🔊\]/);
  assert.match(field.value, /\[🗑️\]/);
  // Only the GIF token carries the GIF message id (its fallback);
  // private scope is absent (= private on verify), public is carried.
  const tokens = [...field.value.matchAll(/\?k=([^&)]+)&a=([gavd])/g)];
  assert.equal(tokens.length, 4);
  for (const [, token, action] of tokens) {
    const payload = verifyPrivateDmControlToken(decodeURIComponent(token), action, SECRET, 2_000);
    assert.ok(payload, `token for ${action} verifies`);
    assert.equal(payload.g, action === "g" ? GIF_MESSAGE : undefined);
    assert.equal(payload.s, undefined);
  }
  // Realistic ids + real epoch + long trigger username: the fake
  // nowMs=1_000 / no-username version passed while the live public
  // strip measured 1072 chars and its PATCH 400'd (MT 2026-12-22).
  const pub = buildControlField({
    baseUrl: "https://apollo-node-2.hostless.app", channelId: CHANNEL,
    messageId: MESSAGE, gifEnabled: true, voiceEnabled: true,
    gifMessageId: GIF_MESSAGE, secret: SECRET, nowMs: 1_798_000_000_000,
    scope: "public", triggerUsername: "a_very_long_discord_username_32",
  });
  assert.ok(pub.value.length <= 1024, `public field value ${pub.value.length} chars`);
  assert.match(pub.value, /\[⚙️\]\([^)]+&a=s\)/);
  for (const [, token, action] of pub.value.matchAll(/\?k=([^&)]+)&a=([gvds])/g)) {
    const payload = verifyPrivateDmControlToken(decodeURIComponent(token), action, SECRET, 2_000);
    assert.equal(payload.s, "p");
    assert.equal(payload.g, undefined); // public handler resolves slot from state
    assert.ok(payload.un, "every public token carries trigger hash");
  }
});

test("attachControls is idempotent and preserves other fields", () => {
  const field = buildControlField({
    baseUrl: "https://apollo-node-2.hostless.app", channelId: CHANNEL,
    messageId: MESSAGE, gifEnabled: false, secret: SECRET, nowMs: 1_000,
  });
  const once = attachControls({ description: "hi", fields: [{ name: "keep", value: "me" }] }, field);
  const twice = attachControls(once, field);
  assert.equal(twice.fields.length, 2);
  assert.equal(twice.fields[0].name, "keep");
  assert.equal(twice.fields.filter((item) => item.name === "\u200B").length, 1);
});

test("GIF slot shows/hides without clobbering generated art", () => {
  const gifUrl = `https://cdn.discordapp.com/attachments/${CHANNEL}/${GIF_MESSAGE}/special.gif?ex=abc`;
  const empty = applyGifToEmbed({ description: "hi" }, gifUrl, { gifMessageId: GIF_MESSAGE });
  assert.equal(empty.image.url, gifUrl);
  const generated = { description: "hi", image: { url: "https://example.com/generated.png" } };
  assert.equal(applyGifToEmbed(generated, gifUrl, { gifMessageId: GIF_MESSAGE }).image.url,
    "https://example.com/generated.png");
  // Hiding only clears the GIF slot, even after Discord re-signs the URL.
  const resigned = { description: "hi", image: { url: gifUrl.replace("ex=abc", "ex=xyz") } };
  assert.equal(applyGifToEmbed(resigned, null, { gifMessageId: GIF_MESSAGE }).image, undefined);
  assert.equal(applyGifToEmbed(generated, null, { gifMessageId: GIF_MESSAGE }).image.url,
    "https://example.com/generated.png");
  assert.equal(applyGifToEmbed({ description: "hi" }, null, { gifMessageId: GIF_MESSAGE }).image, undefined);
});

test("embed text chunks stay within 4000 chars", () => {
  const chunks = chunkEmbedText("word ".repeat(3000));
  assert.ok(chunks.length > 1);
  for (const chunk of chunks) assert.ok(chunk.length <= 4000);
});

function fakeDevStore(initial) {
  let value = initial;
  return {
    enabled: true,
    load: async () => value,
    save: (key, next) => { value = next; },
    saveNow: async (key, next) => { value = next; },
    read: () => value,
  };
}

async function assistantFixture({ state, discord }) {
  const directory = await mkdtemp(join(tmpdir(), "apollo-dm-embed-"));
  const sent = [];
  const store = fakeDevStore(state);
  const assistant = new DiscordDmAdultModeAssistant({
    client: {
      async invokeCommunityAssistant() { return { status: "accepted", jobId: "job-1" }; },
      async getExecutionJob() {
        return { billedUserId: "canonical-owner", state: "succeeded", result: { text: "Embed answer." } };
      },
    },
    databasePath: join(directory, "chat.sqlite"),
    resolveIdentity: async () => ({ userId: "canonical-owner", tenantRole: "owner" }),
    sender: { provider: "discord", async send(message) { sent.push(message); return { providerMessageId: "sent-1" }; } },
    pollMs: 1,
    discordBotToken: "test-bot-token",
    devStore: store,
    fetchImpl: discord,
  });
  return { directory, assistant, sent, store,
    close: async () => { assistant.close(); await rm(directory, { recursive: true, force: true }); } };
}

const dm = (text, overrides = {}) => ({
  schemaVersion: 1, tenantId: "spacemountainlive", provider: "discord",
  connectionId: "apollo-shared-discord-bot", channelId: CHANNEL,
  messageId: MESSAGE, text, occurredAt: "2026-12-21T00:00:00.000Z",
  providerUserId: "767875979561009173", username: "mtman1987", displayName: "MT",
  isBot: false, roles: ["member"], mentions: [], ...overrides,
});

const jsonResponse = (status, body) => new Response(JSON.stringify(body),
  { status, headers: { "content-type": "application/json" } });

test("owner DM reply is an embed POST then control-strip PATCH, no components", async () => {
  const calls = [];
  const discord = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method ?? "GET", body: init.body ? JSON.parse(init.body) : undefined });
    if (init.method === "POST") return jsonResponse(200, { id: "1416041303707353200" });
    return jsonResponse(200, { id: "1416041303707353200" });
  };
  const f = await assistantFixture({ state: { gifEnabled: false }, discord });
  try {
    await f.assistant.handle(dm("hello Athena"));
    assert.equal(f.sent.length, 0);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].method, "POST");
    assert.ok(!("components" in calls[0].body));
    assert.deepEqual(calls[0].body.allowed_mentions, { parse: [] });
    assert.equal(calls[0].body.message_reference.message_id, MESSAGE);
    assert.equal(calls[0].body.embeds[0].description, "Embed answer.");
    assert.equal(calls[0].body.embeds[0].author.name, "Athena · spacemountainlive");
    assert.equal(calls[1].method, "PATCH");
    const field = calls[1].body.embeds[0].fields.at(-1);
    assert.equal(field.name, "\u200B");
    assert.match(field.value, /\[🎞️\]/);
    assert.match(field.value, /\[🗑️\]/);
  } finally { await f.close(); }
});

// A single transient PATCH failure must not leave a permanently
// strip-less embed; with a saved GIF the patched field must also fit
// Discord's 1024-char cap (see field-length regression above).
test("control strip PATCH retries once and fits the field cap with GIF saved", async () => {
  const calls = [];
  let patches = 0;
  const discord = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method ?? "GET", body: init.body ? JSON.parse(init.body) : undefined });
    if (init.method === "POST") return jsonResponse(200, { id: "1416041303707353200" });
    if (init.method === "PATCH") {
      patches += 1;
      return patches === 1
        ? jsonResponse(500, { message: "boom" })
        : jsonResponse(200, { id: "1416041303707353200" });
    }
    return jsonResponse(404, { message: "no webhooks" });
  };
  const f = await assistantFixture({
    state: { gifEnabled: false, gifMessageId: GIF_MESSAGE }, discord });
  try {
    await f.assistant.handle(dm("hello Athena"));
    assert.equal(f.sent.length, 0);
    assert.equal(patches, 2);
    const patched = calls.filter((call) => call.method === "PATCH").at(-1);
    const field = patched.body.embeds[0].fields.at(-1);
    assert.ok(field.value.length <= 1024, `field value ${field.value.length} chars`);
    assert.match(field.value, /\[🔇\]/);
    assert.match(field.value, /\[🗑️\]/);
  } finally { await f.close(); }
});

test("embed POST failure falls back to the plain-text sender", async () => {
  const discord = async () => jsonResponse(500, { message: "boom" });
  const f = await assistantFixture({ state: { gifEnabled: false }, discord });
  try {
    await f.assistant.handle(dm("hello Athena"));
    assert.equal(f.sent.length, 1);
    assert.equal(f.sent[0].text, "Embed answer.");
  } finally { await f.close(); }
});

test("sweep baselines first run, then feeds only human non-marker DMs oldest-first", async () => {
  const calls = [];
  let phase = 0;
  const discord = async (url, init = {}) => {
    calls.push(String(url));
    if (String(url).includes("limit=1")) {
      return jsonResponse(200, [{ id: "1000000000000000100" }]);
    }
    if (String(url).includes("after=") && phase === 0) {
      phase = 1;
      return jsonResponse(200, [
        { id: "1000000000000000103", content: "second human", timestamp: "2026-12-21T00:03:00.000Z",
          author: { id: "767875979561009173", username: "mtman1987" }, attachments: [] },
        { id: "1000000000000000102", content: "spacemountain-dev-store:discord-dm-assistant:spacemountainlive",
          timestamp: "2026-12-21T00:02:00.000Z", author: { id: "999", username: "bot", bot: true }, attachments: [] },
        { id: "1000000000000000101", content: "adult mode status", timestamp: "2026-12-21T00:01:00.000Z",
          author: { id: "767875979561009173", username: "mtman1987" }, attachments: [] },
      ]);
    }
    if (init.method === "POST") return jsonResponse(200, { id: "1000000000000000200" });
    return jsonResponse(200, { id: "1000000000000000200" });
  };
  const f = await assistantFixture({ state: { gifEnabled: false }, discord });
  try {
    await f.assistant.sweepOnce(); // baseline only, no replay
    assert.equal(f.store.read().lastKnownId, "1000000000000000100");
    await f.assistant.sweepOnce();
    assert.equal(f.store.read().lastKnownId, "1000000000000000103");
    // Two human messages handled (adult-mode status + chat), marker skipped.
    const posts = calls.filter((url) => url.includes("/messages") && !url.includes("after=") && !url.includes("limit=1"));
    assert.ok(posts.length >= 2);
  } finally { await f.close(); }
});

test("resolveShownGif falls back past a deleted slot message (toggle-on 404)", async () => {
  const { resolveShownGif, normalizePrivateDmState } = await import("../apps/streamweaver/dist/private-dm-controls.js");
  const alive = "1416041303707353888";
  const fetchImpl = async (url) => {
    const u = String(url);
    if (u.includes(alive)) return { status: 200, ok: true, json: async () => ({ attachments: [{ url: "https://cdn.discordapp.com/attachments/1/2/special.gif" }] }) };
    return { status: 404, ok: false, json: async () => ({ code: 10008 }) };
  };
  const state = normalizePrivateDmState({
    gifEnabled: false, gifMessageId: GIF_MESSAGE, gifChannelId: "00000",
    gallery: [{ id: "g1", kind: "gif", messageId: alive, channelId: CHANNEL, createdAt: "2026-12-22T00:00:00.000Z" }],
  });
  assert.equal(state.gifChannelId, undefined); // sentinel dropped
  const resolved = await resolveShownGif("bot", state, CHANNEL, fetchImpl);
  assert.equal(resolved.messageId, alive);
  assert.match(resolved.url, /special\.gif/);
});

test("applyGifToEmbed recognises the slot by special.gif filename (attachment id, not message id)", () => {
  const embed = { description: "hi", image: { url: "https://cdn.discordapp.com/attachments/111/222/special.gif?ex=abc" } };
  const closed = applyGifToEmbed(embed, null, { gifMessageId: "999999999999999999" });
  assert.equal(closed.image, undefined);
  const art = { description: "hi", image: { url: "https://cdn.discordapp.com/attachments/111/222/generated.png?ex=abc" } };
  assert.equal(applyGifToEmbed(art, null, {}).image.url, art.image.url);
});
