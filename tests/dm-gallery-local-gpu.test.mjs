import assert from "node:assert/strict";
import test from "node:test";
import {
  cdnUrlFresh, mergeGalleryInto, normalizePrivateDmState,
  resolveShownGif, savePrivateDmStatePatch,
} from "../apps/streamweaver/dist/private-dm-controls.js";
import {
  enqueueLocalGpuJob, LocalGpuQueueWeb, parseLocalCommand,
  signLocalGpuToken, verifyLocalGpuToken,
} from "../apps/streamweaver/dist/local-gpu-queue.js";

const CHANNEL = "1416041303707353119";
const SECRET = "test-local-secret";
const freshUrl = (name) =>
  `https://cdn.discordapp.com/attachments/1/2/${name}?ex=${Math.floor(Date.now() / 1000 + 86400).toString(16)}&is=1&hm=x`;

function memoryStore(initial) {
  let value = initial;
  return {
    enabled: true,
    load: async () => value,
    save: (_key, next) => { value = next; },
    saveNow: async (_key, next) => { value = next; },
    read: () => value,
  };
}

test("gallery union merge sorts newest first (new items never sink)", () => {
  const stale = { gifEnabled: false, gallery: [
    { id: "a", kind: "gif", messageId: "111111111111111111", createdAt: "2026-12-21T00:00:00.000Z" },
    { id: "b", kind: "gif", messageId: "222222222222222222", createdAt: "2026-12-21T01:00:00.000Z" },
  ] };
  const fresh = { gifEnabled: false, gallery: [
    { id: "c", kind: "gif", messageId: "333333333333333333", createdAt: "2026-12-22T08:00:00.000Z", url: freshUrl("c.gif") },
  ] };
  const merged = mergeGalleryInto(stale, fresh);
  assert.equal(merged.gallery[0].messageId, "333333333333333333");
  assert.equal(merged.gallery.length, 3);
});

test("cdnUrlFresh honors Discord ex expiry", () => {
  assert.equal(cdnUrlFresh(freshUrl("a.gif")), true);
  const expired = `https://cdn.discordapp.com/attachments/1/2/a.gif?ex=${Math.floor(Date.now() / 1000 - 60).toString(16)}`;
  assert.equal(cdnUrlFresh(expired), false);
  assert.equal(cdnUrlFresh(undefined), false);
});

test("resolveShownGif serves selected slot from stored URL, zero Discord calls", async () => {
  let calls = 0;
  const state = {
    gifEnabled: true, gifMessageId: "111111111111111111", gifChannelId: CHANNEL,
    gifUrl: freshUrl("picked.gif"),
    gallery: [{ id: "n", kind: "gif", messageId: "999999999999999999", channelId: CHANNEL, url: freshUrl("newer.gif"), createdAt: "2026-12-22T08:00:00.000Z" }],
  };
  const resolved = await resolveShownGif("token", state, CHANNEL, async () => { calls++; throw new Error("no"); });
  assert.equal(resolved.messageId, "111111111111111111");
  assert.equal(calls, 0);
});

test("patch save sets selection without clobbering fresh gallery", async () => {
  const store = memoryStore({
    gifEnabled: false,
    gallery: [{ id: "c", kind: "gif", messageId: "333333333333333333", createdAt: "2026-12-22T08:00:00.000Z" }],
  });
  const saved = await savePrivateDmStatePatch(store, {
    gifMessageId: "333333333333333333", gifEnabled: true, gifUrl: freshUrl("c.gif"),
  });
  assert.equal(saved.gifMessageId, "333333333333333333");
  assert.equal(saved.gallery.length, 1);
  const cleared = await savePrivateDmStatePatch(store, {
    gifMessageId: undefined, gifUrl: undefined, gifEnabled: false,
  });
  assert.equal(cleared.gifMessageId, undefined);
});

test("!local parses, token is scope/channel bound", () => {
  assert.deepEqual(parseLocalCommand("!local a heeler runs"), { prompt: "a heeler runs" });
  assert.deepEqual(parseLocalCommand("!local"), { prompt: "" });
  assert.equal(parseLocalCommand("!vid cat"), undefined);
  const token = signLocalGpuToken(CHANNEL, SECRET);
  assert.equal(verifyLocalGpuToken(token, SECRET).c, CHANNEL);
  assert.equal(verifyLocalGpuToken(token, "other"), undefined);
  const { jobs, job } = enqueueLocalGpuJob(undefined, { prompt: "cat", channelId: CHANNEL });
  assert.equal(jobs[0].id, job.id);
  assert.equal(normalizePrivateDmState({ gifEnabled: false, localJobs: jobs }).localJobs[0].prompt, "cat");
});

test("local GPU claim -> complete posts DM clip and archives gallery", async () => {
  const { jobs, job } = enqueueLocalGpuJob(undefined, { prompt: "heeler frisbee", channelId: CHANNEL });
  const store = memoryStore({ gifEnabled: false, localJobs: jobs, gallery: [] });
  const posts = [];
  const fetchImpl = async (url, init) => {
    posts.push({ url: String(url), init });
    return new Response(JSON.stringify({
      id: "444444444444444444",
      attachments: [{ url: freshUrl("generated.mp4") }],
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const web = new LocalGpuQueueWeb({
    env: { DISCORD_BOT_TOKEN: "bot", BOT_SECRET_KEY: SECRET, DEV_STORE_CHANNEL_ID: CHANNEL },
    fetchImpl, devStore: store,
  });
  const token = signLocalGpuToken(CHANNEL, SECRET);
  const call = async (path, body, headers = {}) => {
    let status = 0; let text = "";
    const request = (async function* () { if (body) yield body; })();
    request.method = "POST"; request.headers = headers;
    const response = {
      setHeader() {}, end(chunk) { text = String(chunk ?? ""); },
      set statusCode(value) { status = value; }, get statusCode() { return status; },
    };
    await web.handle(request, response, new URL(`https://x${path}?k=${encodeURIComponent(token)}`));
    return { status, body: JSON.parse(text) };
  };
  const claimed = await call("/api/local-gpu/claim");
  assert.equal(claimed.body.job.id, job.id);
  assert.equal(claimed.body.job.prompt, "heeler frisbee");
  let status = 0; let text = "";
  const request = (async function* () { yield Buffer.alloc(5000, 1); })();
  request.method = "POST"; request.headers = { "content-type": "video/mp4" };
  const response = {
    setHeader() {}, end(chunk) { text = String(chunk ?? ""); },
    set statusCode(value) { status = value; }, get statusCode() { return status; },
  };
  await web.handle(request, response,
    new URL(`https://x/api/local-gpu/complete?k=${encodeURIComponent(token)}&job=${job.id}`));
  assert.equal(status, 200, text);
  const saved = normalizePrivateDmState(store.read());
  assert.equal(saved.localJobs[0].status, "done");
  assert.equal(saved.gallery[0].kind, "video");
  assert.equal(saved.gallery[0].provider, "local-gpu/wan2.1-browser");
  assert.equal(posts.length, 2); // started-status DM + clip DM
});

import {
  DmImageGalleryWeb, parseGalleryPaste, signDmGalleryToken,
} from "../apps/streamweaver/dist/dm-image-gallery.js";
test("paste fallback: CDN segment is attachment id, not message id", () => {
  const url = "https://cdn.discordapp.com/attachments/1416041303707353119/1584854703693627535/special.gif?ex=abc";
  assert.deepEqual(parseGalleryPaste(url), {
    channelId: "1416041303707353119", attachmentId: "1584854703693627535",
    url, filename: "special.gif",
  });
  assert.deepEqual(parseGalleryPaste("1584854703693627535"), { messageId: "1584854703693627535" });
  assert.deepEqual(
    parseGalleryPaste("https://discord.com/channels/@me/1416041303707353119/1584854703693627500"),
    { channelId: "1416041303707353119", messageId: "1584854703693627500" });
  assert.equal(parseGalleryPaste("https://evil.example/attachments/1/2/x.gif"), undefined);
  assert.equal(parseGalleryPaste("hello"), undefined);
});

test("paste restore of CDN URL finds real message via attachment scan (no false gone)", async () => {
  const ATTACHMENT = "1584854703693627535";
  const MESSAGE = "1584854703693627500";
  const cdn = `https://cdn.discordapp.com/attachments/${CHANNEL}/${ATTACHMENT}/special.gif?ex=${Math.floor(Date.now() / 1000 + 86400).toString(16)}&is=1&hm=x`;
  const values = new Map();
  const store = {
    enabled: true,
    load: async (key) => values.get(key),
    save: (key, next) => { values.set(key, next); },
    saveNow: async (key, next) => { values.set(key, next); },
  };
  const fetchImpl = async (url) => {
    const path = String(url);
    // Fetching the attachment id AS a message id 404s (the old bug).
    if (path.includes(`/messages/${ATTACHMENT}`)) {
      return new Response(JSON.stringify({ message: "Unknown Message" }), { status: 404 });
    }
    if (path.includes(`/channels/${CHANNEL}/messages?limit=100`)) {
      return new Response(JSON.stringify([{
        id: MESSAGE,
        attachments: [{ id: ATTACHMENT, filename: "special.gif", url: cdn }],
      }]), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response("{}", { status: 404 });
  };
  const web = new DmImageGalleryWeb({
    env: { DISCORD_BOT_TOKEN: "bot", BOT_SECRET_KEY: SECRET, DEV_STORE_CHANNEL_ID: CHANNEL },
    fetchImpl, devStore: store,
  });
  const token = signDmGalleryToken(CHANNEL, SECRET);
  const post = async (paste) => {
    let status = 0; let text = "";
    const body = new URLSearchParams({ action: "restore", paste, set: "1" }).toString();
    const request = (async function* () { yield body; })();
    request.method = "POST"; request.headers = {};
    const response = {
      setHeader() {}, end(chunk) { text = String(chunk ?? ""); },
      set statusCode(value) { status = value; }, get statusCode() { return status; },
    };
    await web.handle(request, response,
      new URL(`https://x/api/private-chat/gallery?k=${encodeURIComponent(token)}`));
    return { status, text };
  };
  const byUrl = await post(cdn);
  assert.equal(byUrl.status, 200, byUrl.text);
  assert.match(byUrl.text, /Restored/);
  let saved = normalizePrivateDmState(values.get("discord-dm-assistant:spacemountainlive"));
  assert.equal(saved.gallery[0].messageId, MESSAGE);
  assert.equal(saved.gallery[0].attachmentId, ATTACHMENT);
  assert.equal(saved.gifMessageId, MESSAGE);
  // Bare attachment ID restores too (message fetch 404 -> scan).
  values.clear();
  const byBareId = await post(ATTACHMENT);
  assert.equal(byBareId.status, 200, byBareId.text);
  assert.match(byBareId.text, /Restored/);
  saved = normalizePrivateDmState(values.get("discord-dm-assistant:spacemountainlive"));
  assert.equal(saved.gallery[0].messageId, MESSAGE);
});

import {
  decideVidRoute, localWorkerOnline, signLocalGpuToken as signLocal2,
} from "../apps/streamweaver/dist/local-gpu-queue.js";
import { wanSpaceError, wanSpaceErrorDetail } from "../apps/streamweaver/dist/dm-wan-video.js";

test("!vid routing: local first when worker online, server GIF otherwise, mimic stays HF", () => {
  const base = { scope: "private", kind: "vid", hasImage: false, hasPrompt: true, workerOnline: true, hfConfigured: true };
  assert.equal(decideVidRoute(base), "local-first");
  assert.equal(decideVidRoute({ ...base, workerOnline: false }), "server-gif");
  assert.equal(decideVidRoute({ ...base, workerOnline: false, hfConfigured: false }), "server-gif");
  assert.equal(decideVidRoute({ ...base, hasImage: true }), "hf");
  assert.equal(decideVidRoute({ ...base, kind: "mimic" }), "hf");
  assert.equal(decideVidRoute({ ...base, scope: "public" }), "hf");
  assert.equal(localWorkerOnline({ localWorkerSeenAt: Date.now() - 10_000 }), true);
  assert.equal(localWorkerOnline({ localWorkerSeenAt: Date.now() - 10 * 60_000 }), false);
  assert.equal(localWorkerOnline(undefined), false);
});

test("claim poll writes worker heartbeat (throttled)", async () => {
  const values = new Map();
  const store = {
    enabled: true,
    load: async (key) => values.get(key),
    save: (key, next) => { values.set(key, next); },
    saveNow: async (key, next) => { values.set(key, next); },
  };
  const web = new LocalGpuQueueWeb({
    env: { DISCORD_BOT_TOKEN: "bot", BOT_SECRET_KEY: SECRET, DEV_STORE_CHANNEL_ID: CHANNEL },
    fetchImpl: async () => new Response("{}", { status: 200 }), devStore: store,
  });
  const token = signLocal2(CHANNEL, SECRET);
  const claim = async () => {
    let status = 0; let text = "";
    const request = (async function* () {})();
    request.method = "POST"; request.headers = {};
    const response = {
      setHeader() {}, end(chunk) { text = String(chunk ?? ""); },
      set statusCode(value) { status = value; }, get statusCode() { return status; },
    };
    await web.handle(request, response,
      new URL(`https://x/api/local-gpu/claim?k=${encodeURIComponent(token)}`));
    return { status, body: JSON.parse(text) };
  };
  const first = await claim();
  assert.equal(first.body.job, null);
  const seen = normalizePrivateDmState(values.get("discord-dm-assistant:spacemountainlive")).localWorkerSeenAt;
  assert.ok(seen && Date.now() - seen < 5000, "heartbeat recorded");
  assert.equal(localWorkerOnline({ localWorkerSeenAt: seen }), true);
});

test("Space error surfacing extracts real detail, quota classified", () => {
  assert.equal(wanSpaceErrorDetail('{"detail":"ZeroGPU quota exceeded for today"}'),
    "ZeroGPU quota exceeded for today");
  assert.equal(wanSpaceErrorDetail('{"error":{"message":"nested"}}'), '{"message":"nested"}');
  const quota = wanSpaceError("mtman1212/spacemountain-wan-i2v", '{"detail":"You have exceeded your ZeroGPU runs limit"}');
  assert.equal(quota.code, "quota");
  assert.match(quota.message, /exceeded your ZeroGPU/);
  const crash = wanSpaceError("mtman1212/spacemountain-wan-i2v", "generate_video failed: OutOfMemoryError: CUDA out of memory");
  assert.equal(crash.code, "space-error");
  assert.match(crash.message, /OutOfMemoryError/);
  assert.match(wanSpaceError("a/b", "").message, /no error detail/);
});

import { synthesizeDmVoice } from "../apps/streamweaver/dist/dm-voice.js";
test("TTS failure surfaces Cloudflare detail, success returns ogg clip", async () => {
  const env = { CLOUDFLARE_ACCOUNT_ID: "a".repeat(32), CLOUDFLARE_API_TOKEN: "t" };
  const failing = async () => new Response(
    JSON.stringify({ errors: [{ message: "daily neuron limit exceeded" }] }), { status: 429 });
  await assert.rejects(
    synthesizeDmVoice("hello there", { env, fetchImpl: failing }),
    /HTTP 429: daily neuron limit exceeded/);
  const ogg = Buffer.concat([Buffer.from("OggS"), Buffer.alloc(200, 1)]);
  const ok = async () => new Response(ogg, { status: 200 });
  const clip = await synthesizeDmVoice("hello there", { env, fetchImpl: ok });
  assert.equal(clip.contentType, "audio/ogg");
  assert.match(clip.provider, /aura-2-en\/athena/);
});

import { localGpuWorkerUrl } from "../apps/streamweaver/dist/local-gpu-queue.js";
import { LOCAL_GPU_TEST_HTML, LOCAL_GPU_TEST_JS } from "../apps/streamweaver/dist/local-gpu-test-page.js";
test("painless worker: auto link, auto-start compact page, progress, auto-close", () => {
  assert.match(localGpuWorkerUrl("https://x", CHANNEL, SECRET), /\/local-gpu\?auto=1&k=/);
  assert.match(LOCAL_GPU_TEST_JS, /Auto-starting worker/);
  assert.match(LOCAL_GPU_TEST_HTML, /id="progress"/);
  assert.match(LOCAL_GPU_TEST_JS, /window\.close\(\)/);
  assert.match(LOCAL_GPU_TEST_HTML, /Keep window open/);
  assert.doesNotMatch(LOCAL_GPU_TEST_HTML, /press Start DM worker/);
  // MT phone 2026-12-22: buttons did nothing, log empty. Controls must
  // load as classic same-origin script with instant feedback + honest
  // phone verdict, never a silent module.
  assert.match(LOCAL_GPU_TEST_HTML, /<script src="\/local-gpu\/app\.js" defer><\/script>/);
  assert.doesNotMatch(LOCAL_GPU_TEST_HTML, /type="module"/);
  assert.match(LOCAL_GPU_TEST_JS, /addEventListener\('click'/);
  assert.doesNotMatch(LOCAL_GPU_TEST_JS, /\.onclick=/);
  assert.match(LOCAL_GPU_TEST_JS, /Phone detected: this Wan lane needs a PC browser/);
  assert.match(LOCAL_GPU_TEST_JS, /Controls ready/);
});

import { discordRest } from "../apps/streamweaver/dist/private-dm-controls.js";
test("discordRest honors full retry_after and surfaces bucket/scope", async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    if (calls === 1) {
      return new Response(JSON.stringify({ retry_after: 0.05, global: false }), {
        status: 429,
        headers: { "x-ratelimit-bucket": "bucket-x", "x-ratelimit-scope": "user",
          "x-ratelimit-remaining": "0", "x-ratelimit-reset-after": "0.05" },
      });
    }
    return new Response(JSON.stringify({ id: "1" }), { status: 200 });
  };
  const result = await discordRest("t", "GET",
    "/channels/1416041303707353119/messages/123456789012345678", undefined, fetchImpl);
  assert.equal(result.status, 200);
  assert.equal(calls, 2);
  const alwaysLimited = async () => new Response(
    JSON.stringify({ retry_after: 120, global: true }),
    { status: 429, headers: { "x-ratelimit-bucket": "bucket-y", "x-ratelimit-scope": "global" } });
  const limited = await discordRest("t", "GET",
    "/channels/1416041303707353119/messages/123456789012345678", undefined, alwaysLimited);
  assert.equal(limited.status, 429);
  assert.equal(limited.retryAfterMs, 120000);
  assert.equal(limited.bucket, "bucket-y");
  assert.equal(limited.scope, "global");
});

test("worker preflight, heartbeat, dead-link stop, 8GB preset (MT node2/worker check)", () => {
  assert.match(LOCAL_GPU_TEST_JS, /preflightWorker/);
  assert.match(LOCAL_GPU_TEST_JS, /WanPipeline\.checkAvailability/);
  assert.match(LOCAL_GPU_TEST_JS, /was NOT claimed or lost/);
  assert.match(LOCAL_GPU_TEST_JS, /\/api\/local-gpu\/heartbeat/);
  assert.match(LOCAL_GPU_TEST_JS, /worker link was rejected/);
  assert.match(LOCAL_GPU_TEST_HTML, /value="672x384" selected/);
  // log lives in the worker section, visible in auto mode (not inside .manual)
  const workerSection = LOCAL_GPU_TEST_HTML.split("Local GPU worker")[1] ?? "";
  assert.match(workerSection, /id="log"/);
});
