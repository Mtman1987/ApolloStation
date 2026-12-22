import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildControlField, discordEmbedStateKey, PRIVATE_DM_STATE_KEY,
  PUBLIC_DISCORD_STATE_KEY, signPrivateDmControlToken, verifyPrivateDmControlToken,
} from "../apps/streamweaver/dist/private-dm-controls.js";
import {
  dmGalleryUrl, DmImageGalleryWeb, purgePrivateLeaksFromPublic,
  signDmGalleryToken, verifyDmGalleryToken,
} from "../apps/streamweaver/dist/dm-image-gallery.js";
import {
  DiscordDmAdultModeAssistant, parsePublicDiscordTrigger,
} from "../apps/chat-gateway/dist/discord-dm-adult-mode.js";

const SECRET = "test-public-secret";
const GUILD = "111111111111111111";
const CHANNEL = "222222222222222222";
const DM_CHANNEL = "1416041303707353119";
const BOT = "333333333333333333";

test("public trigger sweeps commands/persona names, guild only, no lounge theft", () => {
  const guild = (text, extra = {}) => ({ text, guildId: GUILD, ...extra });
  assert.deepEqual(parsePublicDiscordTrigger(guild("!img a cat")), { kind: "img", prompt: "a cat" });
  assert.deepEqual(parsePublicDiscordTrigger(guild("!img")), { kind: "img", prompt: "" });
  assert.deepEqual(parsePublicDiscordTrigger(guild("Stella, what is up?")),
    { kind: "persona", prompt: "what is up?", persona: "Stella" });
  assert.deepEqual(parsePublicDiscordTrigger(guild("hey spmt tell me a joke")),
    { kind: "persona", prompt: "tell me a joke", persona: "Stella" });
  assert.deepEqual(parsePublicDiscordTrigger(guild(`<@${BOT}> hello`), BOT),
    { kind: "persona", prompt: "hello", persona: "Stella" });
  assert.deepEqual(parsePublicDiscordTrigger(guild("adult mode on")), { kind: "adult" });
  assert.deepEqual(parsePublicDiscordTrigger(guild("stella adult mode")), { kind: "adult" });
  // Lounge/Nebula commands stay with their owners.
  assert.equal(parsePublicDiscordTrigger(guild("stella points")), undefined);
  assert.equal(parsePublicDiscordTrigger(guild("spmt tag join")), undefined);
  assert.equal(parsePublicDiscordTrigger(guild("!points")), undefined);
  assert.deepEqual(parsePublicDiscordTrigger(guild("hey Athena guess what?")),
    { kind: "persona", prompt: "guess what?", persona: "Athena" });
  // Name anywhere in the home server (MT corrected 2026-12-22):
  // middle/end mentions trigger, whole message is the prompt.
  assert.deepEqual(parsePublicDiscordTrigger(guild("isn't that right athena")),
    { kind: "persona", prompt: "isn't that right athena", persona: "Athena" });
  assert.deepEqual(parsePublicDiscordTrigger(guild("ill let athena know")),
    { kind: "persona", prompt: "ill let athena know", persona: "Athena" });
  assert.deepEqual(parsePublicDiscordTrigger(guild("what do you think, Stella?")),
    { kind: "persona", prompt: "what do you think, Stella?", persona: "Stella" });
  // Earliest named persona wins; bang commands are never stolen.
  assert.deepEqual(parsePublicDiscordTrigger(guild("stella said athena would know")),
    { kind: "persona", prompt: "stella said athena would know", persona: "Stella" });
  assert.equal(parsePublicDiscordTrigger(guild("!points athena")), undefined);
  // Extra aliases: max 3, owner/admin only (MT 2026-12-22).
  assert.equal(parsePublicDiscordTrigger(guild("yo Blaze where you at?"), undefined, ["Blaze"]), undefined);
  assert.deepEqual(parsePublicDiscordTrigger(guild("yo Blaze where you at?"), undefined, ["Blaze"], { aliasAllowed: true }),
    { kind: "persona", prompt: "where you at?", persona: "Blaze" });
  assert.equal(parsePublicDiscordTrigger(guild("yo Four where you at?"), undefined,
    ["One", "Two", "Three", "Four"], { aliasAllowed: true }), undefined, "4th alias never fires");
  // Alias anywhere too, but still owner/admin only.
  assert.deepEqual(parsePublicDiscordTrigger(guild("where you at blaze?"), undefined, ["Blaze"], { aliasAllowed: true }),
    { kind: "persona", prompt: "where you at blaze?", persona: "Blaze" });
  assert.equal(parsePublicDiscordTrigger(guild("where you at blaze?"), undefined, ["Blaze"]), undefined);
  // @spmt anywhere is the OS fallback -> Stella; name beats it.
  assert.deepEqual(parsePublicDiscordTrigger(guild("hey @spmt tell me a joke")),
    { kind: "persona", prompt: "tell me a joke", persona: "Stella" });
  // Replying to a bot/persona message triggers with no name needed.
  assert.deepEqual(parsePublicDiscordTrigger(guild("just making sure you are around",
    { replyTo: { messageId: "999", authorUsername: "Stella", authorIsBot: true } })),
    { kind: "persona", prompt: "just making sure you are around", persona: "Stella" });
  assert.deepEqual(parsePublicDiscordTrigger(guild("and another thing",
    { replyTo: { messageId: "999", authorUsername: "Athena", authorIsBot: true } })),
    { kind: "persona", prompt: "and another thing", persona: "Athena" });
  assert.equal(parsePublicDiscordTrigger(guild("replying to a human",
    { replyTo: { messageId: "999", authorUsername: "someone", authorIsBot: false } })), undefined);
  assert.equal(parsePublicDiscordTrigger(guild("just chatting")), undefined);
  // DMs never trigger publicly; bots never trigger.
  assert.equal(parsePublicDiscordTrigger({ text: "stella hi" }), undefined);
  assert.equal(parsePublicDiscordTrigger(guild("stella hi", { isBot: true })), undefined);
  assert.equal(parsePublicDiscordTrigger(guild("stella hi", { actor: { isBot: true } })), undefined);
});

test("public control strip has GIF + trash only, never adult", () => {
  const field = buildControlField({
    baseUrl: "https://apollo-node-2.hostless.app", channelId: CHANNEL,
    messageId: "444444444444444444", gifEnabled: false, adultMode: true,
    secret: SECRET, nowMs: 1_000, scope: "public",
  });
  assert.match(field.value, /\[🎞️\]/);
  assert.match(field.value, /\[🗑️\]/);
  assert.ok(!field.value.includes("🔒") && !field.value.includes("🔞"));
  assert.ok(!field.value.includes("&a=a"));
  // A public-scoped adult token is invalid even when correctly signed.
  const forged = signPrivateDmControlToken(
    { channelId: CHANNEL, messageId: "444444444444444444", action: "a", scope: "public" },
    SECRET, 1_000);
  assert.equal(verifyPrivateDmControlToken(forged, "a", SECRET, 2_000), undefined);
  const gif = signPrivateDmControlToken(
    { channelId: CHANNEL, messageId: "444444444444444444", action: "g", scope: "public" },
    SECRET, 1_000);
  assert.equal(verifyPrivateDmControlToken(gif, "g", SECRET, 2_000).s, "public");
});

test("private/public state keys and gallery scopes are separate", () => {
  assert.notEqual(PRIVATE_DM_STATE_KEY, PUBLIC_DISCORD_STATE_KEY);
  assert.equal(discordEmbedStateKey("private"), PRIVATE_DM_STATE_KEY);
  assert.equal(discordEmbedStateKey("public"), PUBLIC_DISCORD_STATE_KEY);
  const pub = signDmGalleryToken(CHANNEL, SECRET, 1_000, "public");
  assert.equal(verifyDmGalleryToken(pub, SECRET, 2_000).s, "public-gallery");
  const priv = signDmGalleryToken(DM_CHANNEL, SECRET, 1_000);
  assert.equal(verifyDmGalleryToken(priv, SECRET, 2_000).s, "gallery");
  assert.match(dmGalleryUrl("https://apollo-node-2.hostless.app", CHANNEL, SECRET, "public"),
    /\/api\/public-chat\/gallery\?k=/);
  assert.match(dmGalleryUrl("https://apollo-node-2.hostless.app", DM_CHANNEL, SECRET),
    /\/api\/private-chat\/gallery\?k=/);
});

function fakeStore() {
  const values = new Map();
  return {
    enabled: true,
    load: async (key) => values.get(key) ?? null,
    save: (key, next) => { values.set(key, next); },
    saveNow: async (key, next) => { values.set(key, next); },
    values,
  };
}
const jsonResponse = (status, body) => new Response(JSON.stringify(body),
  { status, headers: { "content-type": "application/json" } });

async function publicFixture() {
  const directory = await mkdtemp(join(tmpdir(), "apollo-public-"));
  const store = fakeStore();
  const calls = [];
  const invocations = [];
  const discord = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method ?? "GET",
      body: init.body && typeof init.body === "string" ? JSON.parse(init.body) : undefined });
    return jsonResponse(200, { id: "555555555555555555" });
  };
  const assistant = new DiscordDmAdultModeAssistant({
    client: {
      async invokeCommunityAssistant(tenantId, input, key) {
        invocations.push({ tenantId, input, key });
        return { status: "accepted", jobId: "job-public-1" };
      },
      async getExecutionJob() {
        return { billedUserId: "provider:discord:777777777777777777",
          state: "succeeded", result: { text: "Public answer.", provider: "cloudflare", model: "llama" } };
      },
    },
    databasePath: join(directory, "chat.sqlite"),
    resolveIdentity: async () => { throw new Error("not linked"); },
    sender: { provider: "discord", async send() { return { providerMessageId: "sent" }; } },
    pollMs: 1,
    discordBotToken: "test-bot-token",
    devStore: store,
    fetchImpl: discord,
    scope: "public",
    botDiscordUserId: BOT,
  });
  return { directory, assistant, store, calls, invocations,
    close: async () => { assistant.close(); await rm(directory, { recursive: true, force: true }); } };
}
const guildMsg = (text, overrides = {}) => ({
  schemaVersion: 1, tenantId: "spacemountainlive", provider: "discord",
  connectionId: "apollo-shared-discord-bot", channelId: CHANNEL, guildId: GUILD,
  messageId: "666666666666666666", text, occurredAt: "2026-12-21T00:00:00.000Z",
  providerUserId: "777777777777777777", username: "someone", displayName: "Someone",
  isBot: false, roles: ["member"], mentions: [], ...overrides,
});

test("public persona reply: Stella embed, no adult strip, public memory conversation", async () => {
  const f = await publicFixture();
  try {
    assert.equal(await f.assistant.handlePublic(guildMsg("just chatting")), false);
    assert.equal(await f.assistant.handlePublic(guildMsg("Stella, hello there")), true);
    await f.assistant.whenIdle();
    assert.equal(f.invocations.length, 1);
    const input = f.invocations[0].input;
    assert.equal(input.surface, "stream"); // public memory, never private context
    assert.equal(input.conversationId,
      `streamweaver:discord-sisters:chat:discord:${CHANNEL}`);
    assert.ok(!input.conversationId.includes("private"));
    assert.equal(input.presentation.displayName, "Stella");
    assert.match(input.presentation.instructions, /Adult Mode does not exist/);
    const post = f.calls.find((call) => call.method === "POST");
    assert.equal(post.body.embeds[0].description, "Public answer.");
    assert.match(post.body.embeds[0].author.name, /^Stella · spacemountainlive$/);
    assert.match(post.body.embeds[0].footer.text, /Posted \d{2}:\d{2} UTC · Deletes \d{2}:\d{2} UTC/);
    const patch = f.calls.find((call) => call.method === "PATCH");
    const field = patch.body.embeds[0].fields.at(-1);
    assert.ok(!field.value.includes("&a=a"), "no adult toggle publicly");
    assert.match(field.value, /\[🔇\]/, "voice toggle present, off by default");
    assert.match(field.value, /\[🗑️\]/);
    // Nothing was written to the private record.
    assert.equal(f.store.values.has(PRIVATE_DM_STATE_KEY), false);
  } finally { await f.close(); }
});

test("public adult probe changes no state; !img gallery is the public one", async () => {
  const f = await publicFixture();
  try {
    assert.equal(await f.assistant.handlePublic(guildMsg("adult mode on",
      { messageId: "666666666666666667" })), true);
    const post = f.calls.find((call) => call.method === "POST");
    assert.match(post.body.embeds[0].description, /isn't available in public/);
    // No adult/voice/gallery state changes; only the self-clean queue
    // is persisted so the refusal embed deletes itself in 10 minutes.
    const pubState = f.store.values.get(PUBLIC_DISCORD_STATE_KEY);
    assert.ok(!pubState?.adultMode && !pubState?.voiceEnabled && !pubState?.gallery);
    assert.equal(pubState?.pendingDeletes?.length, 1);
    assert.equal(f.store.values.has(PRIVATE_DM_STATE_KEY), false);

    f.calls.length = 0;
    assert.equal(await f.assistant.handlePublic(guildMsg("!img",
      { messageId: "666666666666666668" })), true);
    await f.assistant.whenIdle();
    const galleryPost = f.calls.find((call) => call.method === "POST");
    assert.match(galleryPost.body.embeds[0].description, /Public gallery/);
    assert.match(galleryPost.body.embeds[0].description, /\/api\/public-chat\/gallery\?k=/);
    assert.ok(!galleryPost.body.embeds[0].description.includes("private-chat"));
  } finally { await f.close(); }
});

test("gallery web: private token cannot open public gallery and vice versa", async () => {
  const store = fakeStore();
  store.values.set(PUBLIC_DISCORD_STATE_KEY, { gifEnabled: false, gallery: [] });
  store.values.set(PRIVATE_DM_STATE_KEY, { gifEnabled: false, gallery: [] });
  const web = new DmImageGalleryWeb({
    env: { DISCORD_BOT_TOKEN: "test-bot-token", DEV_STORE_CHANNEL_ID: DM_CHANNEL },
    devStore: store,
    fetchImpl: async () => jsonResponse(404, {}),
  });
  const run = async (path) => {
    let status = 0; let body = "";
    const response = { setHeader() {}, end(chunk) { body = String(chunk ?? ""); },
      set statusCode(value) { status = value; }, get statusCode() { return status; } };
    await web.handle({ method: "GET" }, response,
      new URL(`https://apollo-node-2.hostless.app${path}`));
    return { status, body };
  };
  const pubToken = signDmGalleryToken(CHANNEL, "test-bot-token", Date.now(), "public");
  const privToken = signDmGalleryToken(DM_CHANNEL, "test-bot-token");
  assert.equal((await run(`/api/public-chat/gallery?k=${pubToken}`)).status, 200);
  assert.equal((await run(`/api/private-chat/gallery?k=${pubToken}`)).status, 403);
  assert.equal((await run(`/api/public-chat/gallery?k=${privToken}`)).status, 403);
  assert.equal((await run(`/api/private-chat/gallery?k=${privToken}`)).status, 200);
});

test("purge keeps guild-channel public media, purges DM-channel leaks", () => {
  const item = (messageId, channelId) => ({
    id: `id-${messageId}`, kind: "image", messageId, channelId,
    url: "https://cdn.discordapp.com/attachments/x/y/generated.png",
    createdAt: "2026-12-22T17:00:00.000Z",
  });
  const pub = { gifEnabled: false, gallery: [
    item("100000000000000001", CHANNEL), // legit public, also indexed private
    item("100000000000000002", DM_CHANNEL), // leaked private
    item("100000000000000003", undefined), // channel-less, in private index
  ] };
  const priv = { gifEnabled: false, gallery: [
    item("100000000000000001", CHANNEL),
    item("100000000000000002", DM_CHANNEL),
    item("100000000000000003", DM_CHANNEL),
  ] };
  const { state, purged } = purgePrivateLeaksFromPublic(pub, priv, DM_CHANNEL);
  assert.equal(purged, 2);
  assert.deepEqual(state.gallery.map((i) => i.messageId), ["100000000000000001"]);
  assert.ok(!state.galleryDeleted.includes("100000000000000001"));
});

test("empty public gallery recovers generated image from token guild channel", async () => {
  const store = fakeStore();
  // Emptied index + a tombstone from the old purge: recovery must
  // still bring the channel's generated image back and stick.
  store.values.set(PUBLIC_DISCORD_STATE_KEY, {
    gifEnabled: false, gallery: [], galleryDeleted: ["1584973955763015682"],
    galleryScanAt: Date.now(),
  });
  store.values.set(PRIVATE_DM_STATE_KEY, { gifEnabled: false, gallery: [] });
  const web = new DmImageGalleryWeb({
    env: { DISCORD_BOT_TOKEN: "test-bot-token", DEV_STORE_CHANNEL_ID: DM_CHANNEL },
    devStore: store,
    fetchImpl: async (url) => {
      assert.match(String(url), new RegExp(`/channels/${CHANNEL}/messages`));
      return jsonResponse(200, [{
        id: "1584973955763015682",
        timestamp: "2026-12-22T17:10:00.000Z",
        attachments: [{
          id: "1584973955763015683", filename: "generated.png",
          content_type: "image/png",
          url: "https://cdn.discordapp.com/attachments/1/2/generated.png",
        }],
        embeds: [{ description: "🖼️ a red heeler", footer: { text: "Stella · test" } }],
      }]);
    },
  });
  let status = 0; let body = "";
  const response = { setHeader() {}, end(chunk) { body = String(chunk ?? ""); },
    set statusCode(value) { status = value; }, get statusCode() { return status; } };
  const pubToken = signDmGalleryToken(CHANNEL, "test-bot-token", Date.now(), "public");
  await web.handle({ method: "GET" }, response,
    new URL(`https://apollo-node-2.hostless.app/api/public-chat/gallery?k=${pubToken}`));
  assert.equal(status, 200);
  assert.match(body, /Recovered 1 item/);
  assert.match(body, /a red heeler/);
  const saved = store.values.get(PUBLIC_DISCORD_STATE_KEY);
  assert.deepEqual(saved.gallery.map((i) => i.messageId), ["1584973955763015682"]);
  assert.ok(!(saved.galleryDeleted ?? []).includes("1584973955763015682"),
    "un-tombstone sticks through patch-save");
  // Private record untouched by public recovery.
  assert.deepEqual(store.values.get(PRIVATE_DM_STATE_KEY).gallery, []);
});
