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
// Parse a captured Discord call: JSON body, or multipart payload_json.
function discordPayload(entry) {
  try {
    if (entry.body instanceof FormData) return JSON.parse(entry.body.get("payload_json"));
    return JSON.parse(entry.body);
  } catch { return undefined; }
}
function assertEmbedOnly(posts, label) {
  for (const entry of posts) {
    const body = discordPayload(entry);
    assert.ok(body, `${label}: every Discord call carries a payload`);
    assert.equal(body.content, undefined, `${label}: no plain-text message, embed only`);
    assert.ok(body.embeds?.[0], `${label}: embed present`);
  }
}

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
  assert.equal(normalizeDmGallery([{ id: "x", kind: "video", messageId: "123456" }, null, "junk"]).length, 1); // video is a gallery kind now (!vid)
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

// Adult !img long queue (MT 2026-12-21): ONE 640x640/18 Horde job, a
// ~26min wait_time estimate must NOT cancel/fail it — poll through the
// queue until done, ack callback fires with position/wait, no DELETE.
test("adult horde image waits out a long queue on one job, no cancel", async () => {
  const submits = [];
  const methods = [];
  let checks = 0;
  let queued;
  const adult = await generateDmImage("adult scene", {
    adultMode: true, env: {}, hordePollMs: 1,
    onHordeQueued: (info) => { queued = info; },
    fetchImpl: async (url, init = {}) => {
      const u = String(url);
      methods.push(init.method ?? "GET");
      if (u.endsWith("/generate/async")) {
        const body = JSON.parse(init.body);
        submits.push(body);
        assert.equal(body.nsfw, true);
        assert.equal(body.censor_nsfw, false);
        assert.ok(Array.isArray(body.models) && body.models.length > 0,
          "adult jobs name curated photoreal models, never model-less random workers");
        assert.ok(body.prompt.includes("###"), "adult prompt carries a negative prompt");
        assert.equal(body.extra_slow_workers, true);
        assert.equal(body.slow_workers, true);
        assert.equal(body.trusted_workers, false);
        assert.equal(body.validated_backends, false);
        return Response.json({ id: "job-long", kudos: 12.5,
          warnings: [{ code: "NoAvailableWorker", message: "queue is long" }] });
      }
      if (u.includes("/generate/check/job-long")) {
        checks += 1;
        if (checks === 1) {
          return Response.json({ message: "try again", rc: "MaintenanceMode" }, { status: 503 });
        }
        if (checks <= 4) {
          return Response.json({ done: false, is_possible: true, processing: 0,
            wait_time: 1569, queue_position: 1140 });
        }
        return Response.json({ done: true, is_possible: true });
      }
      if (u.includes("/generate/status/job-long")) {
        return Response.json({ generations: [{ img: PNG.toString("base64"), model: "WAI-NSFW-illustrious-SDXL" }] });
      }
      throw new Error(`unexpected fetch ${u}`);
    },
  });
  assert.match(adult.provider, /WAI-NSFW/);
  assert.equal(submits.length, 1, "exactly one Horde job, no re-queue ladder");
  assert.equal(submits[0].params.width, 640);
  assert.equal(submits[0].params.height, 832, "portrait framing");
  assert.equal(submits[0].params.steps, 30);
  assert.equal(queued.kudos, 12.5);
  assert.match(queued.warnings[0], /NoAvailableWorker/);
  assert.ok(!methods.includes("DELETE"), "wait estimate never cancels the job");
  assert.equal(queued.jobId, "job-long");
  assert.equal(queued.waitTimeSec, 1569);
  assert.equal(queued.queuePosition, 1140);
});

test("adult horde image fails only on sustained impossible/timeout, still one job", async () => {
  // is_possible=false blips (worker churn) do not kill the job.
  let blips = 0;
  const survived = await generateDmImage("adult scene", {
    adultMode: true, env: {}, hordePollMs: 1, hordeImpossibleMs: 60_000,
    fetchImpl: async (url) => {
      const u = String(url);
      if (u.endsWith("/generate/async")) return Response.json({ id: "job-blip" });
      if (u.includes("/generate/check/")) {
        blips += 1;
        return blips <= 2
          ? Response.json({ done: false, is_possible: false })
          : Response.json({ done: true, is_possible: true });
      }
      return Response.json({ generations: [{ img: PNG.toString("base64"), model: "m" }] });
    },
  });
  assert.match(survived.provider, /ai-horde/);

  let submits = 0;
  await assert.rejects(generateDmImage("adult scene", {
    adultMode: true, env: {}, hordePollMs: 1, hordeImpossibleMs: 5,
    fetchImpl: async (url) => {
      const u = String(url);
      if (u.endsWith("/generate/async")) { submits += 1; return Response.json({ id: "job-x" }); }
      return Response.json({ done: false, is_possible: false });
    },
  }), /is_possible=false sustained/);
  assert.equal(submits, 1);

  // Submit rejection surfaces sanitized rc/message, one attempt only.
  await assert.rejects(generateDmImage("adult scene", {
    adultMode: true, env: {}, hordePollMs: 1,
    fetchImpl: async () => Response.json(
      { message: "not enough kudos", rc: "KudosUpfront" }, { status: 403 }),
  }), /rc=KudosUpfront.*not enough kudos/);

  const methods = [];
  await assert.rejects(generateDmImage("adult scene", {
    adultMode: true, env: {}, hordePollMs: 1, hordeBudgetMs: 20,
    fetchImpl: async (url, init = {}) => {
      methods.push(init.method ?? "GET");
      if (String(url).endsWith("/generate/async")) return Response.json({ id: "job-t" });
      return Response.json({ done: false, is_possible: true, wait_time: 9999, queue_position: 9 });
    },
  }), /timed out/);
  assert.equal(methods.filter((m) => m === "DELETE").length, 1,
    "cancel only when the total budget truly expires");
});

// Adult !img in the DM: ack embed immediately with queue position/wait,
// handle() returns while the job is still queued (sweep/other DMs not
// blocked), then image + gallery archive land in the background.
test("adult DM !img acks queue, returns unblocked, posts image when done", async () => {
  const directory = await mkdtemp(join(tmpdir(), "apollo-dm-adult-img-"));
  const store = fakeStore({ gifEnabled: false, adultMode: true });
  const posts = [];
  let submits = 0;
  let releaseJob = false;
  const fetchImpl = async (url, init = {}) => {
    const href = String(url);
    if (href.endsWith("/generate/async")) {
      submits += 1;
      assert.equal(JSON.parse(init.body).nsfw, true);
      return Response.json({ id: "job-dm" });
    }
    if (href.includes("/generate/check/job-dm")) {
      return releaseJob
        ? Response.json({ done: true, is_possible: true })
        : Response.json({ done: false, is_possible: true, processing: 0, wait_time: 1569, queue_position: 1133 });
    }
    if (href.includes("/generate/status/job-dm")) {
      assert.notEqual(init.method, "DELETE", "queued job is never cancelled");
      return Response.json({ generations: [{ img: PNG.toString("base64"), model: "horde-model" }] });
    }
    if (href.includes("discord.com")) {
      posts.push({ method: init.method ?? "GET", body: init.body });
      if (init.body instanceof FormData) {
        return Response.json({ id: "333333333333333334",
          attachments: [{ url: "https://cdn.example/adult.png" }] });
      }
      return Response.json({ id: "444444444444444445" });
    }
    throw new Error(`unexpected fetch ${href}`);
  };
  const assistant = new DiscordDmAdultModeAssistant({
    client: {
      async invokeCommunityAssistant() { throw new Error("adult !img must not hit stellar"); },
      async getExecutionJob() { return { billedUserId: "owner", state: "succeeded", result: { text: "hi" } }; },
    },
    databasePath: join(directory, "chat.sqlite"),
    resolveIdentity: async () => ({ userId: "owner", tenantRole: "owner" }),
    sender: { provider: "discord", async send() { return { providerMessageId: "sent" }; } },
    pollMs: 1, imgHordePollMs: 1, discordBotToken: SECRET, devStore: store, fetchImpl,
  });
  try {
    await assistant.handle({
      schemaVersion: 1, tenantId: "spacemountainlive", provider: "discord",
      connectionId: "apollo-shared-discord-bot", channelId: CHANNEL,
      messageId: "555555555555555556", text: "!img an adult scene",
      occurredAt: "2026-12-21T00:00:00.000Z", providerUserId: "767875979561009173",
      username: "mtman1987", isBot: false, roles: ["member"], mentions: [],
    });
    // handle() returned with the job still queued: ack posted, no image yet.
    const ack = posts.map((entry) => { try { return JSON.parse(entry.body); } catch { return undefined; } })
      .find((b) => b?.embeds?.[0]?.description?.includes("queued on AI Horde"));
    assert.ok(ack, "immediate ack embed");
    assert.match(ack.embeds[0].description, /position ~1133/);
    assert.match(ack.embeds[0].description, /~26 min/);
    assert.equal(store.read().gallery?.length ?? 0, 0, "not archived before the job lands");
    releaseJob = true;
    await assistant.whenIdle();
    assert.equal(submits, 1);
    assert.equal(store.read().gallery.length, 1);
    assert.equal(store.read().gallery[0].kind, "image");
    assertEmbedOnly(posts, "adult !img");
    const imagePost = posts.map(discordPayload)
      .find((b) => b?.embeds?.[0]?.image?.url?.startsWith("attachment://generated."));
    assert.ok(imagePost, "background completion posts ONE image embed (upload is the reply)");
    assert.match(imagePost.embeds[0].description, /\/api\/private-chat\/gallery\?k=/);
    const strip = posts.filter((e) => e.method === "PATCH").map(discordPayload)
      .find((b) => b?.embeds?.[0]?.fields?.at(-1)?.value?.includes("🗑️"));
    assert.ok(strip, "image message itself gets the trash/control strip");
  } finally {
    releaseJob = true;
    await assistant.whenIdle().catch(() => undefined);
    assistant.close();
    await rm(directory, { recursive: true, force: true });
  }
});

function fakeStore(initial) {
  const values = new Map([["discord-dm-assistant:spacemountainlive", initial]]);
  return { enabled: true,
    load: async (k) => values.get(k) ?? { gifEnabled: false },
    save: (k, v) => { values.set(k, v); },
    saveNow: async (k, v) => { values.set(k, v); },
    read: (k = "discord-dm-assistant:spacemountainlive") => values.get(k),
    seed: (k, v) => values.set(k, v) };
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
  // Slideshow fullscreen + settable interval, 5-minute default (MT 2026-12-22)
  assert.match(get.res.body, /id="fullscreen"/);
  assert.match(get.res.body, /requestFullscreen/);
  assert.match(get.res.body, /<option value="300" selected>5 minutes<\/option>/);
  assert.match(get.res.body, /spmt-gallery-slideshow-seconds/);
  assert.match(get.res.body, /id="playpause"/);
  assert.doesNotMatch(get.res.body, /setInterval\(\(\)=>show\(at\+1\),60000\)/);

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
    assertEmbedOnly(posts, "!img");
    assert.equal(posts.filter((e) => e.method === "POST").length, 1,
      "exactly one message: no plain post before the embed");
    const embedPost = posts.map(discordPayload)
      .find((b) => b?.embeds?.[0]?.image?.url?.startsWith("attachment://generated."));
    assert.ok(embedPost, "the upload embed carries the generated image");
    assert.match(embedPost.embeds[0].description, /\/api\/private-chat\/gallery\?k=/);
    assert.ok(posts.filter((e) => e.method === "PATCH").map(discordPayload)
      .some((b) => b?.embeds?.[0]?.fields?.at(-1)?.value?.includes("🗑️")),
      "image message itself gets the trash/control strip");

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
    assertEmbedOnly(posts, "gif capture");
    assert.equal(posts.filter((e) => e.method === "POST").length, 1,
      "exactly one message: no plain 'added a gif' before the embed");
    const reply = posts.map(discordPayload)
      .find((b) => b?.embeds?.[0]?.description?.includes("Saved as your special GIF"));
    assert.ok(reply, "the GIF upload embed confirms save, with gallery link");
    assert.equal(reply.embeds[0].image.url, "attachment://special.gif");
    assert.match(reply.embeds[0].description, /\/api\/private-chat\/gallery\?k=/);
    assert.ok(posts.filter((e) => e.method === "PATCH").map(discordPayload)
      .some((b) => b?.embeds?.[0]?.fields?.at(-1)?.value?.includes("🗑️")),
      "GIF message itself gets the trash/control strip");
  } finally {
    assistant.close();
    await rm(directory, { recursive: true, force: true });
  }
});

// GIF too large (MT 2026-12-21): Discord's default bot upload limit is
// 20 MiB, not the old 8 MiB cap that rejected every rung of MT's clip
// (19,937,427 bytes at rung 1). Cap 19.5 MiB, exact current recipe
// first (480/12/palette128/bayer5/10s), then shave stepwise to
// 256/8/64 last. Never above 12fps.
test("GIF size ladder shrinks video and oversized GIF until they fit", async () => {
  const { DM_GIF_LADDER, MAX_GIF_BYTES, gifDimensions } = await import(
    "../apps/chat-gateway/dist/discord-dm-adult-mode.js");
  assert.equal(MAX_GIF_BYTES, Math.floor(19.5 * 1024 * 1024),
    "cap is 19.5 MiB, under Discord's 20 MiB bot limit");
  assert.ok(MAX_GIF_BYTES > 19937427, "MT's 19.9MB rung-1 GIF now fits");
  assert.deepEqual(DM_GIF_LADDER.map((r) => [r.width, r.fps, r.maxColors, r.durationSec]),
    [[480, 12, 128, 10], [480, 12, 96, 10], [432, 12, 96, 10], [384, 10, 80, 10],
     [320, 10, 64, 10], [256, 8, 64, 10]]);
  const header = Buffer.alloc(10); header.write("GIF89a"); header.writeUInt16LE(1024, 6); header.writeUInt16LE(576, 8);
  assert.deepEqual(gifDimensions(header), { width: 1024, height: 576 });

  const directory = await mkdtemp(join(tmpdir(), "apollo-dm-gif-ladder-"));
  const { writeFile, chmod, readFile } = await import("node:fs/promises");
  const logPath = join(directory, "ffmpeg.log");
  const fakeFfmpeg = join(directory, "ffmpeg");
  // Fake ffmpeg: both 480 rungs come out over the 19.5MiB cap, 432 fits.
  await writeFile(fakeFfmpeg, `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "-version") { console.log("ffmpeg fake"); process.exit(0); }
fs.appendFileSync(${JSON.stringify(logPath)}, args.join(" ") + "\\n");
const vf = args[args.indexOf("-vf") + 1];
const width = Number(/scale=(\\d+)/.exec(vf)[1]);
const size = width > 432 ? 21 * 1024 * 1024 : 1024 * 1024;
const out = Buffer.alloc(size, 7); out.write("GIF89a"); out.writeUInt16LE(width, 6); out.writeUInt16LE(270, 8);
fs.writeFileSync(args.at(-1), out);
`);
  await chmod(fakeFfmpeg, 0o755);

  const store = fakeStore({ gifEnabled: false, adultMode: false });
  const uploads = [];
  const bigGif = Buffer.concat([header, Buffer.alloc(21 * 1024 * 1024, 3)]);
  const fetchImpl = async (url, init = {}) => {
    const href = String(url);
    if (href.includes("cdn.example/clip.mp4")) {
      return new Response(Buffer.alloc(2048, 1), { status: 200, headers: { "content-type": "video/mp4" } });
    }
    if (href.includes("cdn.example/big.gif")) {
      return new Response(bigGif, { status: 200, headers: { "content-type": "image/gif" } });
    }
    if (href.includes("discord.com")) {
      if (init.body instanceof FormData) {
        const file = init.body.get("files[0]");
        uploads.push(file.size);
        return Response.json({ id: "777777777777777778",
          attachments: [{ url: "https://cdn.example/special.gif" }] });
      }
      return Response.json({ id: "888888888888888889" });
    }
    throw new Error(`unexpected fetch ${href}`);
  };
  const assistant = new DiscordDmAdultModeAssistant({
    client: {
      async invokeCommunityAssistant() { throw new Error("media capture must not call AI"); },
      async getExecutionJob() { return { billedUserId: "owner", state: "succeeded", result: { text: "hi" } }; },
    },
    databasePath: join(directory, "chat.sqlite"),
    resolveIdentity: async () => ({ userId: "owner", tenantRole: "owner" }),
    sender: { provider: "discord", async send() { return { providerMessageId: "sent" }; } },
    pollMs: 1, discordBotToken: SECRET, devStore: store, fetchImpl, ffmpegBinary: fakeFfmpeg,
  });
  const dmMedia = (messageId, attachment) => ({
    schemaVersion: 1, tenantId: "spacemountainlive", provider: "discord",
    connectionId: "apollo-shared-discord-bot", channelId: CHANNEL, messageId,
    text: "[Attachment]", occurredAt: "2026-12-21T00:00:00.000Z",
    providerUserId: "767875979561009173", username: "mtman1987", isBot: false,
    roles: ["member"], mentions: [],
    rich: { source: "discord", eventType: "message", attachments: [attachment] },
  });
  try {
    await assistant.handle(dmMedia("100000000000000010",
      { url: "https://cdn.example/clip.mp4", name: "clip.mp4", contentType: "video/mp4", size: 2048 }));
    assert.equal(store.read().gifEnabled, true, "video GIF saved after ladder");
    assert.deepEqual(uploads, [1024 * 1024], "only the fitting rung is uploaded");
    let calls = (await readFile(logPath, "utf8")).trim().split("\n");
    assert.deepEqual(calls.map((c) => /scale=(\d+)/.exec(c)[1]), ["480", "480", "432"]);
    assert.match(calls[0], /fps=12/);
    assert.match(calls[0], /palettegen=max_colors=128/);
    assert.match(calls[0], /paletteuse=dither=bayer:bayer_scale=5/);
    assert.match(calls[1], /palettegen=max_colors=96/);
    assert.match(calls[2], /fps=12/);
    assert.ok(calls.every((c) => !/fps=1[3-9]/.test(c)), "never raise fps above current 12");

    uploads.length = 0;
    await assistant.handle(dmMedia("100000000000000011",
      { url: "https://cdn.example/big.gif", name: "big.gif", contentType: "image/gif", size: bigGif.length }));
    assert.deepEqual(uploads, [1024 * 1024], "oversized direct GIF shrunk before upload");
    assert.equal(store.read().gallery[0].kind, "gif", "shrunk GIF archived in gallery");
    calls = (await readFile(logPath, "utf8")).trim().split("\n");
    assert.equal(calls.length, 6, "direct GIF also walks the ladder");
  } finally {
    assistant.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("gallery recovery scan re-archives missing items, nav toggle, tombstones stick", async () => {
  const store = fakeStore({ gifEnabled: true, gifMessageId: "999999999999999999",
    gifUrl: "https://cdn.example/shown.gif",
    galleryDeleted: ["777777777777777777"],
    gallery: [{ id: "img-0", kind: "image", messageId: "888888888888888888",
      url: "https://cdn.example/kept.png", prompt: "kept", createdAt: "2026-12-21T00:00:00Z" },
    { id: "img-gone", kind: "image", messageId: "666666666666666666",
      createdAt: "2026-12-21T00:00:00Z" }] });
  const history = [
    { id: "333333333333333333", timestamp: "2026-12-21T03:00:00Z",
      attachments: [{ filename: "generated.png", url: "https://cdn.example/gen2.png", content_type: "image/png" }],
      embeds: [{ description: "🖼️ a lighthouse\n\nGallery: x", footer: { text: "Athena · cloudflare/flux-1-schnell" } }] },
    { id: "222222222222222222", timestamp: "2026-12-21T02:00:00Z",
      attachments: [{ filename: "generated.jpg", url: "https://cdn.example/gen1.jpg", content_type: "image/jpeg" }],
      embeds: [{ description: "🖼️ a heeler", footer: { text: "Athena · pollinations/flux" } }] },
    { id: "111111111111111111", timestamp: "2026-12-21T01:00:00Z",
      attachments: [{ filename: "special.gif", url: "https://cdn.example/special.gif", content_type: "image/gif" }],
      embeds: [{ description: "🎞️ Saved as your special GIF" }] },
    { id: "777777777777777777", timestamp: "2026-12-21T00:30:00Z",
      attachments: [{ filename: "generated.png", url: "https://cdn.example/deleted.png", content_type: "image/png" }],
      embeds: [{ description: "🖼️ deleted one" }] },
    { id: "555555555555555555", timestamp: "2026-12-21T00:15:00Z",
      attachments: [{ filename: "random.png", url: "https://cdn.example/random.png", content_type: "image/png" }] },
  ];
  const web = new DmImageGalleryWeb({
    env: { DISCORD_BOT_TOKEN: SECRET, DEV_STORE_CHANNEL_ID: CHANNEL },
    devStore: store,
    fetchImpl: async (url) => {
      const href = String(url);
      if (href.includes("/messages?limit=100")) return Response.json(history);
      if (href.includes("/messages/666666666666666666")) return new Response("gone", { status: 404 });
      return Response.json({ attachments: [{ url: "https://cdn.example/fresh.png" }] });
    },
  });
  const token = signDmGalleryToken(CHANNEL, SECRET);
  const get = mockExchange("GET");
  await web.handle(get.req, get.res, new URL(`https://x/api/private-chat/gallery?k=${encodeURIComponent(token)}`));
  assert.equal(get.res.statusCode, 200);
  // 2 images + 1 gif from history + shown-gif seed recovered; deleted stays deleted.
  assert.match(get.res.body, /Recovered 4 items/);
  assert.match(get.res.body, /a lighthouse/);
  assert.match(get.res.body, /a heeler/);
  assert.doesNotMatch(get.res.body, /deleted one/);
  assert.doesNotMatch(get.res.body, /random\.png/);
  // Unresolvable item = placeholder card, not silently skipped.
  assert.match(get.res.body, /Couldn't load this image/);
  // Toggle nav: private active, public linked.
  assert.match(get.res.body, /🔒 Private gallery/);
  assert.match(get.res.body, /\/api\/public-chat\/gallery\?k=/);
  const saved = store.read();
  assert.equal(saved.gallery.length, 6); // kept + gone-placeholder + 4 recovered
  assert.ok(saved.gallery.some((i) => i.messageId === "999999999999999999" && i.kind === "gif"));

  // Public page: private button locked, no private token minted.
  const pubToken = signDmGalleryToken(CHANNEL, SECRET, Date.now(), "public");
  const pubStore = fakeStore({ gifEnabled: false });
  const pubWeb = new DmImageGalleryWeb({
    env: { DISCORD_BOT_TOKEN: SECRET }, devStore: pubStore,
    fetchImpl: async () => Response.json([]),
  });
  const pubGet = mockExchange("GET");
  await pubWeb.handle(pubGet.req, pubGet.res,
    new URL(`https://x/api/public-chat/gallery?k=${encodeURIComponent(pubToken)}`));
  assert.equal(pubGet.res.statusCode, 200);
  assert.match(pubGet.res.body, /Private gallery \(locked/);
  assert.doesNotMatch(pubGet.res.body, /\/api\/private-chat\/gallery\?k=/);
});

test("public gallery never leaks private DM media (recovery-scan leak regression)", async () => {
  const store = fakeStore({ gifEnabled: true, gifMessageId: "111111111111111111", gifChannelId: CHANNEL, gallery: [
    { id: "priv-gif", kind: "gif", messageId: "111111111111111111", channelId: CHANNEL, url: "https://cdn.example/private.gif", createdAt: "2026-12-21T00:00:00Z" },
  ] });
  store.seed("discord-public-assistant:spacemountainlive", { gifEnabled: true,
    gifMessageId: "111111111111111111", gifChannelId: CHANNEL, gallery: [
    { id: "leaked", kind: "gif", messageId: "111111111111111111", channelId: CHANNEL, url: "https://cdn.example/private.gif", createdAt: "2026-12-21T00:00:00Z" },
    { id: "pub-img", kind: "image", messageId: "333333333333333333", channelId: "999999999999999999", url: "https://cdn.example/public.png", prompt: "public cat", createdAt: "2026-12-21T01:00:00Z" },
  ] });
  const fetched = [];
  const web = new DmImageGalleryWeb({
    env: { DISCORD_BOT_TOKEN: SECRET, DEV_STORE_CHANNEL_ID: CHANNEL },
    devStore: store,
    fetchImpl: async (url) => { fetched.push(String(url)); return Response.json([]); },
  });
  // Old-style public token carrying the DM channel (the leak vector).
  const token = signDmGalleryToken(CHANNEL, SECRET, Date.now(), "public");
  const get = mockExchange("GET");
  await web.handle(get.req, get.res,
    new URL(`https://x/api/public-chat/gallery?k=${encodeURIComponent(token)}`));
  assert.equal(get.res.statusCode, 200);
  assert.doesNotMatch(get.res.body, /private\.gif/);
  assert.match(get.res.body, /public cat/);
  assert.ok(!fetched.some((u) => u.includes(`/channels/${CHANNEL}/messages`)),
    "public load must never scan the private DM channel");
  const pub = store.read("discord-public-assistant:spacemountainlive");
  assert.deepEqual(pub.gallery.map((i) => i.messageId), ["333333333333333333"]);
  assert.ok(pub.galleryDeleted.includes("111111111111111111"), "leaked item tombstoned");
  assert.equal(pub.gifMessageId, undefined, "leaked shown-GIF slot cleared");
  // Private record untouched.
  assert.equal(store.read().gallery.length, 1);
});
