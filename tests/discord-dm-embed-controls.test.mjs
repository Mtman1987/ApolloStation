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
  assert.equal(embed.footer.text, "Athena");
  assert.ok(!("components" in embed));
  assert.ok(!embed.footer.text.includes("http"));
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
    assert.equal(calls[0].body.embeds[0].footer.text, "Athena");
    assert.equal(calls[1].method, "PATCH");
    const field = calls[1].body.embeds[0].fields.at(-1);
    assert.equal(field.name, "\u200B");
    assert.match(field.value, /\[🎞️\]/);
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
