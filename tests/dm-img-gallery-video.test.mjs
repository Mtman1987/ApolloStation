import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  archiveDmGalleryItem, dmGalleryUrl, DmImageGalleryWeb, generateDmImage,
  normalizeDmGallery, parseImgCommand, signDmGalleryToken, verifyDmGalleryToken,
} from "../apps/streamweaver/dist/dm-image-gallery.js";
import { normalizePrivateDmState } from "../apps/streamweaver/dist/private-dm-controls.js";
import { videoGenerationStatus } from "../apps/streamweaver/dist/web-controls.js";
import { streamWeaverGenerationBrowserJs } from "../apps/streamweaver/dist/generation-client.js";
import { DiscordDmAdultModeAssistant } from "../apps/chat-gateway/dist/discord-dm-adult-mode.js";

const CHANNEL = "1416041303707353119";
const SECRET = "test-gallery-secret";
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.alloc(200, 7)]);

test("!img parses gallery vs generate, ignores other text", () => {
  assert.deepEqual(parseImgCommand("!img"), { prompt: "" });
  assert.deepEqual(parseImgCommand("  !img   a red heeler  "), { prompt: "a red heeler" });
  assert.deepEqual(parseImgCommand("!IMG cat"), { prompt: "cat" });
  assert.equal(parseImgCommand("!image cat"), undefined);
  assert.equal(parseImgCommand("draw a cat"), undefined);
});

test("gallery token round-trips, binds channel, rejects tamper/expiry", () => {
  const token = signDmGalleryToken(CHANNEL, SECRET, 1_000);
  assert.equal(verifyDmGalleryToken(token, SECRET, 2_000).c, CHANNEL);
  assert.equal(verifyDmGalleryToken(token, "other", 2_000), undefined);
  assert.equal(verifyDmGalleryToken(`${token}x`, SECRET, 2_000), undefined);
  const expired = signDmGalleryToken(CHANNEL, SECRET, 1_000 - 31 * 24 * 3600 * 1000);
  assert.equal(verifyDmGalleryToken(expired, SECRET, 1_000), undefined);
  assert.match(dmGalleryUrl("https://apollo-node-2.hostless.app/", CHANNEL, SECRET),
    /^https:\/\/apollo-node-2\.hostless\.app\/api\/private-chat\/gallery\?k=/);
});

test("gallery archive is newest-first, deduped, capped; state round-trips", () => {
  let state = { gifEnabled: false };
  state = archiveDmGalleryItem(state, { kind: "gif", messageId: "111111111111111111", url: "https://cdn.example/a.gif" });
  state = archiveDmGalleryItem(state, { kind: "image", messageId: "222222222222222222", prompt: "cat", provider: "pollinations/flux" });
  state = archiveDmGalleryItem(state, { kind: "gif", messageId: "111111111111111111", url: "https://cdn.example/a2.gif" });
  assert.equal(state.gallery.length, 2);
  assert.equal(state.gallery[0].kind, "gif");
  const round = normalizePrivateDmState(JSON.parse(JSON.stringify(state)));
  assert.equal(round.gallery.length, 2);
  assert.equal(round.gallery[1].prompt, "cat");
  assert.deepEqual(normalizeDmGallery([{ id: "x", kind: "video", messageId: "123456" }, null, "junk"]), []);
});

test("strict-free chain: cloudflare first, pollinations fallback, adult horde-only", async () => {
  const env = { CLOUDFLARE_ACCOUNT_ID: "a".repeat(32), CLOUDFLARE_API_TOKEN: "cf-token" };
  const cf = await generateDmImage("cat", { env, fetchImpl: async (url) => {
    assert.match(String(url), /api\.cloudflare\.com/);
    return new Response(PNG, { status: 200, headers: { "content-type": "image/png" } });
  } });
  assert.equal(cf.provider, "cloudflare/flux-1-schnell");

  const seen = [];
  const fallback = await generateDmImage("cat", { env, fetchImpl: async (url) => {
    seen.push(String(url));
    if (String(url).includes("cloudflare")) return new Response("no", { status: 500 });
    return new Response(PNG, { status: 200, headers: { "content-type": "image/jpeg" } });
  } });
  assert.equal(fallback.provider, "pollinations/flux");
  assert.ok(seen[1].includes("image.pollinations.ai"));

  const adultSeen = [];
  const adult = await generateDmImage("adult scene", { adultMode: true, env, fetchImpl: async (url, init = {}) => {
    adultSeen.push(String(url));
    if (String(url).endsWith("/generate/async")) {
      assert.equal(JSON.parse(init.body).nsfw, true);
      return Response.json({ id: "job-1" });
    }
    return Response.json({ done: true, generations: [{ img: PNG.toString("base64"), model: "horde-model" }] });
  } });
  assert.match(adult.provider, /^ai-horde/);
  assert.ok(adultSeen.every((url) => url.includes("aihorde.net")), "adult never downgrades to SFW providers");
});

// Adult !img retry ladder (MT 2026-12-21): first rung impossible in the
// NSFW queue -> cheaper rung with adult models, check-poll, then status.
test("adult horde image retries smaller rung when first is impossible", async () => {
  const submits = [];
  let job = 0;
  const adult = await generateDmImage("adult scene", { adultMode: true, env: {}, fetchImpl: async (url, init = {}) => {
    const u = String(url);
    if (u.endsWith("/generate/async")) {
      const body = JSON.parse(init.body);
      submits.push(body);
      assert.equal(body.nsfw, true);
      assert.equal(body.censor_nsfw, false);
      assert.equal(body.allow_downgrade, true);
      return Response.json({ id: `job-${++job}` });
    }
    if (u.includes("/generate/check/job-1")) return Response.json({ done: false, is_possible: false });
    if (u.includes("/generate/check/job-2")) return Response.json({ done: true, is_possible: true });
    if (u.includes("/generate/status/job-2")) {
      return Response.json({ generations: [{ img: PNG.toString("base64"), model: "WAI-NSFW-illustrious-SDXL" }] });
    }
    return Response.json({}); // DELETE cancel of job-1
  } });
  assert.match(adult.provider, /WAI-NSFW/);
  assert.equal(submits.length, 2);
  assert.ok(submits[0].params.width > submits[1].params.width, "retry rung is smaller/cheaper");
  assert.ok(submits[0].models.includes("WAI-NSFW-illustrious-SDXL"));
});

function fakeStore(initial) {
  let value = initial;
  return { enabled: true, load: async () => value, save: (k, v) => { value = v; },
    saveNow: async (k, v) => { value = v; }, read: () => value };
}
function mockExchange(method, body = "") {
  const req = { method, async *[Symbol.asyncIterator]() { if (body) yield Buffer.from(body); } };
  const res = { statusCode: 0, headers: {}, body: "",
    setHeader(k, v) { this.headers[k] = v; }, end(v) { this.body = String(v ?? ""); } };
  return { req, res };
}

test("signed gallery lists items and Set GIF updates private-dm state", async () => {
  const store = fakeStore({ gifEnabled: false, gallery: [
    { id: "gif-1", kind: "gif", messageId: "111111111111111111", url: "https://cdn.example/old.gif", createdAt: "2026-12-21T00:00:00Z" },
    { id: "img-1", kind: "image", messageId: "222222222222222222", url: "https://cdn.example/cat.png", prompt: "a cat", provider: "pollinations/flux", createdAt: "2026-12-21T01:00:00Z" },
  ] });
  const web = new DmImageGalleryWeb({
    env: { DISCORD_BOT_TOKEN: SECRET, DEV_STORE_CHANNEL_ID: CHANNEL },
    devStore: store,
    fetchImpl: async () => Response.json({ attachments: [{ url: "https://cdn.example/fresh.gif" }] }),
  });
  const token = signDmGalleryToken(CHANNEL, SECRET);
  const get = mockExchange("GET");
  assert.equal(await web.handle(get.req, get.res,
    new URL(`https://x/api/private-chat/gallery?k=${encodeURIComponent(token)}`)), true);
  assert.equal(get.res.statusCode, 200);
  assert.match(get.res.body, /a cat/);
  assert.match(get.res.body, /Set as shown GIF/);
  assert.match(get.res.body, /slideshow/);

  const post = mockExchange("POST", "item=gif-1");
  await web.handle(post.req, post.res,
    new URL(`https://x/api/private-chat/gallery?k=${encodeURIComponent(token)}`));
  assert.equal(post.res.statusCode, 200);
  assert.equal(store.read().gifMessageId, "111111111111111111");
  assert.equal(store.read().gifEnabled, true);

  const bad = mockExchange("GET");
  await web.handle(bad.req, bad.res, new URL("https://x/api/private-chat/gallery?k=nope"));
  assert.equal(bad.res.statusCode, 403);
});

test("DM !img generates + archives, !img alone replies gallery URL", async () => {
  const directory = await mkdtemp(join(tmpdir(), "apollo-dm-img-"));
  const store = fakeStore({ gifEnabled: false });
  const posts = [];
  const fetchImpl = async (url, init = {}) => {
    const href = String(url);
    if (href.includes("image.pollinations.ai")) {
      return new Response(PNG, { status: 200, headers: { "content-type": "image/png" } });
    }
    if (href.includes("discord.com")) {
      posts.push({ method: init.method ?? "GET", body: init.body });
      if (init.body instanceof FormData) {
        return Response.json({ id: "333333333333333333",
          attachments: [{ url: "https://cdn.example/generated.png" }] });
      }
      return Response.json({ id: "444444444444444444" });
    }
    throw new Error(`unexpected fetch ${href}`);
  };
  const assistant = new DiscordDmAdultModeAssistant({
    client: {
      async invokeCommunityAssistant() { return { status: "accepted", jobId: "job-1" }; },
      async getExecutionJob() { return { billedUserId: "owner", state: "succeeded", result: { text: "hi" } }; },
    },
    databasePath: join(directory, "chat.sqlite"),
    resolveIdentity: async () => ({ userId: "owner", tenantRole: "owner" }),
    sender: { provider: "discord", async send() { return { providerMessageId: "sent" }; } },
    pollMs: 1, discordBotToken: SECRET, devStore: store, fetchImpl,
  });
  const dm = (text, messageId) => ({
    schemaVersion: 1, tenantId: "spacemountainlive", provider: "discord",
    connectionId: "apollo-shared-discord-bot", channelId: CHANNEL, messageId, text,
    occurredAt: "2026-12-21T00:00:00.000Z", providerUserId: "767875979561009173",
    username: "mtman1987", isBot: false, roles: ["member"], mentions: [],
  });
  try {
    await assistant.handle(dm("!img a red heeler with a frisbee", "555555555555555555"));
    assert.equal(store.read().gallery.length, 1);
    assert.equal(store.read().gallery[0].kind, "image");
    assert.match(store.read().gallery[0].prompt, /red heeler/);
    const embedPost = posts.map((p) => { try { return JSON.parse(p.body); } catch { return undefined; } })
      .find((b) => b?.embeds?.[0]?.image?.url === "https://cdn.example/generated.png");
    assert.ok(embedPost, "reply embed carries the generated image");
    assert.match(embedPost.embeds[0].description, /\/api\/private-chat\/gallery\?k=/);

    posts.length = 0;
    await assistant.handle(dm("!img", "666666666666666666"));
    const galleryPost = posts.map((p) => { try { return JSON.parse(p.body); } catch { return undefined; } })
      .find((b) => b?.embeds?.[0]?.description?.includes("/api/private-chat/gallery?k="));
    assert.ok(galleryPost, "!img alone replies with the signed gallery URL");
    assert.match(galleryPost.embeds[0].description, /1 item/);
  } finally {
    assistant.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("StreamWeaver video: honest degrade by default, studio has video mode", () => {
  const off = videoGenerationStatus({});
  assert.equal(off.configured, false);
  assert.match(off.message, /strict-free/);
  assert.match(off.message, /Upload video/);
  const on = videoGenerationStatus({
    STREAMWEAVER_VIDEO_GENERATION_ENABLED: "1",
    STREAMWEAVER_SEAART_CLI_TOKEN: "t", STREAMWEAVER_SEAART_MODEL_NO: "m",
    STREAMWEAVER_SEAART_MODEL_VER_NO: "v",
  });
  assert.equal(on.configured, true);
  const js = streamWeaverGenerationBrowserJs();
  assert.match(js, /data-video-create/);
  assert.match(js, /accept="video\/mp4,video\/webm"/);
  assert.match(js, /generate-video/);
  assert.match(js, /data-gen-video/);
});

test("adult toggle from web process persists across messages (no reset/clobber)", async () => {
  const directory = await mkdtemp(join(tmpdir(), "apollo-dm-adult-persist-"));
  const store = fakeStore({ gifEnabled: false, adultMode: false });
  let stellarCalls = 0;
  const strips = [];
  const fetchImpl = async (url, init = {}) => {
    const href = String(url);
    if (href.includes("aihorde.net/api/v2/generate/text/async")) return Response.json({ id: "adult-job" });
    if (href.includes("aihorde.net/api/v2/generate/text/status/")) {
      return Response.json({ done: true, generations: [{ text: "adult lane answer", model: "horde-model" }] });
    }
    if (href.includes("discord.com")) {
      if (init.method === "PATCH") {
        const body = JSON.parse(init.body);
        strips.push(body.embeds[0].fields.at(-1).value);
      }
      return Response.json({ id: "777777777777777777" });
    }
    throw new Error(`unexpected fetch ${href}`);
  };
  const assistant = new DiscordDmAdultModeAssistant({
    client: {
      async invokeCommunityAssistant() { stellarCalls += 1; return { status: "accepted", jobId: "job-1" }; },
      async getExecutionJob() { return { billedUserId: "owner", state: "succeeded", result: { text: "standard answer" } }; },
    },
    databasePath: join(directory, "chat.sqlite"),
    resolveIdentity: async () => ({ userId: "owner", tenantRole: "owner" }),
    sender: { provider: "discord", async send() { return { providerMessageId: "sent" }; } },
    pollMs: 1, discordBotToken: SECRET, devStore: store, fetchImpl,
  });
  const dm = (text, messageId) => ({
    schemaVersion: 1, tenantId: "spacemountainlive", provider: "discord",
    connectionId: "apollo-shared-discord-bot", channelId: CHANNEL, messageId, text,
    occurredAt: "2026-12-21T00:00:00.000Z", providerUserId: "767875979561009173",
    username: "mtman1987", isBot: false, roles: ["member"], mentions: [],
  });
  try {
    await assistant.handle(dm("hello", "100000000000000001"));
    assert.equal(stellarCalls, 1);
    assert.match(strips.at(-1), /🔒/);
    // Emoji toggle happens in the StreamWeaver web process: it writes the
    // dev-store record directly, bypassing this gateway's cached state.
    await store.saveNow("k", { ...store.read(), adultMode: true });
    await assistant.handle(dm("hello again", "100000000000000002"));
    assert.equal(stellarCalls, 1, "adult ON must route to the isolated adult lane, not stellar");
    assert.match(strips.at(-1), /🔞/, "strip must reflect persisted adult state");
    assert.equal(store.read().adultMode, true, "persist must not clobber the toggle back off");
    await store.saveNow("k", { ...store.read(), adultMode: false });
    await assistant.handle(dm("hello once more", "100000000000000003"));
    assert.equal(stellarCalls, 2, "adult OFF returns to the standard lane");
    assert.match(strips.at(-1), /🔒/);
    assert.equal(store.read().adultMode, false);
  } finally {
    assistant.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("video/GIF attachment converts+saves only, even Adult ON, no AI call", async () => {
  const directory = await mkdtemp(join(tmpdir(), "apollo-dm-video-"));
  const store = fakeStore({ gifEnabled: false, adultMode: true });
  const posts = [];
  let aiCalls = 0;
  const GIF = Buffer.from("R0lGODlhAQABAAAAACw=", "base64");
  const fetchImpl = async (url, init = {}) => {
    const href = String(url);
    if (href.includes("cdn.example/clip.gif")) {
      return new Response(GIF, { status: 200, headers: { "content-type": "image/gif" } });
    }
    if (href.includes("aihorde") || href.includes("cloudflare") || href.includes("pollinations")) {
      aiCalls += 1;
      throw new Error("AI must not be called for a video/GIF attachment");
    }
    if (href.includes("discord.com")) {
      posts.push({ method: init.method ?? "GET", body: init.body });
      if (init.body instanceof FormData) {
        return Response.json({ id: "777777777777777777",
          attachments: [{ url: "https://cdn.example/special.gif" }] });
      }
      return Response.json({ id: "888888888888888888" });
    }
    throw new Error(`unexpected fetch ${href}`);
  };
  const assistant = new DiscordDmAdultModeAssistant({
    client: {
      async invokeCommunityAssistant() { aiCalls += 1; return { status: "accepted", jobId: "job-x" }; },
      async getExecutionJob() { return { billedUserId: "owner", state: "succeeded", result: { text: "hi" } }; },
    },
    databasePath: join(directory, "chat.sqlite"),
    resolveIdentity: async () => ({ userId: "owner", tenantRole: "owner" }),
    sender: { provider: "discord", async send() { return { providerMessageId: "sent" }; } },
    pollMs: 1, discordBotToken: SECRET, devStore: store, fetchImpl,
  });
  try {
    await assistant.handle({
      schemaVersion: 1, tenantId: "spacemountainlive", provider: "discord",
      connectionId: "apollo-shared-discord-bot", channelId: CHANNEL,
      messageId: "999999999999999999", text: "[Attachment]",
      occurredAt: "2026-12-21T00:00:00.000Z", providerUserId: "767875979561009173",
      username: "mtman1987", isBot: false, roles: ["member"], mentions: [],
      rich: { source: "discord", eventType: "message", attachments: [
        { url: "https://cdn.example/clip.gif", name: "clip.gif", contentType: "image/gif", size: GIF.length },
      ] },
    });
    assert.equal(aiCalls, 0, "no AI description/analysis for media attachments");
    assert.equal(store.read().gifEnabled, true);
    assert.equal(store.read().gifMessageId, "777777777777777777");
    assert.equal(store.read().gallery[0].kind, "gif");
    const reply = posts.map((p) => { try { return JSON.parse(p.body); } catch { return undefined; } })
      .find((b) => b?.embeds?.[0]?.description?.includes("Saved as your special GIF"));
    assert.ok(reply, "reply confirms save, with gallery link");
    assert.match(reply.embeds[0].description, /\/api\/private-chat\/gallery\?k=/);
  } finally {
    assistant.close();
    await rm(directory, { recursive: true, force: true });
  }
});
