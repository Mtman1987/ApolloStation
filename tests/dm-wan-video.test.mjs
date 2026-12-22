import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  extractWanVideoRef, generateWanMimic, generateWanVideo, parseMimicCommand,
  WanPriorityQueue, WanVideoError, privateWanSpace, wanSpaceBase,
} from "../apps/streamweaver/dist/dm-wan-video.js";
import { DiscordDmAdultModeAssistant } from "../apps/chat-gateway/dist/discord-dm-adult-mode.js";

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.alloc(200, 7)]);
const MP4 = Buffer.concat([
  Buffer.from([0, 0, 0, 24]), Buffer.from("ftypisom"), Buffer.alloc(400, 3),
]);
const ENV = { HF_TOKEN: "hf_test_token" };
const image = { bytes: PNG, contentType: "image/png", filename: "still.png" };
const driving = { bytes: MP4, contentType: "video/mp4", filename: "drive.mp4" };

function sse(events) {
  return new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""),
    { status: 200, headers: { "content-type": "text/event-stream" } });
}
const complete = (data) => sse([
  { msg: "estimation", rank: 2, rank_eta: 90 },
  { msg: "process_completed", output: { data } },
]);

/** Mock HF Space: schema (shuffled params) + upload + call + file. */
function spaceFetch({ schema, onCall, legacy = false, callStatus = 200, callBody } = {}) {
  const seen = [];
  const fetchImpl = async (url, init = {}) => {
    const href = String(url);
    seen.push({ href, init });
    assert.equal(init.headers?.authorization, "Bearer hf_test_token",
      "HF_TOKEN rides only as the Space Authorization header");
    if (href.endsWith("/gradio_api/info")) {
      return schema ? Response.json(schema) : new Response("no", { status: 404 });
    }
    if (href.endsWith("/gradio_api/upload")) {
      assert.ok(init.body instanceof FormData);
      return Response.json(["/tmp/gradio/up123"]);
    }
    if (/\/gradio_api\/call\/\w+$/.test(href)) {
      if (legacy) return new Response("not found", { status: 404 });
      if (callStatus !== 200) return new Response(callBody ?? "boom", { status: callStatus });
      onCall?.(JSON.parse(init.body).data);
      return Response.json({ event_id: "evt-1" });
    }
    if (href.includes("/gradio_api/call/") && href.endsWith("/evt-1")) {
      return complete([{ path: "/tmp/out/clip.mp4", meta: { _type: "gradio.FileData" } }, 42]);
    }
    if (href.endsWith("/gradio_api/queue/join")) {
      const body = JSON.parse(init.body);
      assert.ok(body.session_hash);
      onCall?.(body.data);
      return Response.json({ event_id: "legacy-1" });
    }
    if (href.includes("/gradio_api/queue/data")) {
      return complete([{ path: "/tmp/out/clip.mp4" }]);
    }
    if (href.includes("/gradio_api/file=")) {
      return new Response(MP4, { status: 200, headers: { "content-type": "video/mp4" } });
    }
    throw new Error(`unexpected fetch ${href}`);
  };
  return { fetchImpl, seen };
}

test("!mimic parses, ignores other text", () => {
  assert.deepEqual(parseMimicCommand("!mimic"), { prompt: "" });
  assert.deepEqual(parseMimicCommand(" !MIMIC  do the dance "), { prompt: "do the dance" });
  assert.equal(parseMimicCommand("!mimicry x"), undefined);
});

test("wan !vid: schema-mapped inputs, upload, queue SSE, mp4 download", async () => {
  let data;
  const statuses = [];
  const { fetchImpl, seen } = spaceFetch({
    schema: { named_endpoints: { "/generate_video": { parameters: [
      { parameter_name: "prompt", type: { type: "string" } },
      { parameter_name: "duration_seconds", type: { type: "number" } },
      { parameter_name: "input_image", component: "Image" },
      { parameter_name: "steps", type: { type: "number" } },
      { parameter_name: "negative_prompt", type: { type: "string" } },
      { parameter_name: "guidance_scale", type: { type: "number" } },
      { parameter_name: "guidance_scale_2", type: { type: "number" } },
      { parameter_name: "seed", type: { type: "number" } },
      { parameter_name: "randomize_seed", type: { type: "boolean" } },
      { parameter_name: "advanced_toggle", parameter_has_default: true, parameter_default: "keep-me" },
    ] } } },
    onCall: (d) => { data = d; },
  });
  const out = await generateWanVideo(image, "the heeler leaps for the frisbee", {
    env: ENV, fetchImpl, queue: new WanPriorityQueue(),
    onStatus: (s) => statuses.push(s),
  });
  assert.equal(out.contentType, "video/mp4");
  assert.ok(out.bytes.equals(MP4));
  assert.match(out.provider, /wan2\.2-i2v/);
  assert.equal(data[0], "the heeler leaps for the frisbee");
  assert.equal(data[1], 4, "lean 4s duration");
  assert.equal(data[2].path, "/tmp/gradio/up123");
  assert.equal(data[2].meta._type, "gradio.FileData");
  assert.equal(data[3], 6);
  assert.match(data[4], /blurry/);
  assert.equal(data[9], "keep-me", "unknown Space controls keep schema defaults");
  assert.ok(seen.every((s) => s.href.includes(".hf.space")), "pinned Space host only");
  assert.ok(statuses.some((s) => s.spacePosition === 2), "queue rank surfaced");
});

test("wan !mimic: driving video + reference image mapped by name, defaults kept", async () => {
  let data;
  const { fetchImpl } = spaceFetch({
    schema: { named_endpoints: { "/animate_scene": { parameters: [
      { parameter_name: "input_video", component: "Video" },
      { parameter_name: "max_duration_s", type: { type: "number" } },
      { parameter_name: "edited_frame", component: "Image" },
      { parameter_name: "mode", parameter_has_default: true, parameter_default: "animate" },
      { parameter_name: "advanced", type: { type: "boolean" } },
    ] } } },
    onCall: (d) => { data = d; },
  });
  const out = await generateWanMimic(image, driving, {
    env: ENV, fetchImpl, queue: new WanPriorityQueue(),
  });
  assert.match(out.provider, /wan2\.2-animate/);
  assert.equal(data[0].orig_name, "drive.mp4");
  assert.equal(data[1], 5, "lean duration cap");
  assert.equal(data[2].orig_name, "still.png");
  assert.equal(data[3], "animate", "Space mode default preserved");
  assert.equal(data[4], false);
});

test("wan adult gate uses MT private Space defaults, missing token fails first", async () => {
  const fetchImpl = async () => { throw new Error("must not be called"); };
  // Private Space ids are baked-in defaults: no env vars needed, so the
  // gate can never claim "no own Space" after a deploy/env round-trip.
  assert.equal(privateWanSpace("i2v", {}), "mtman1212/spacemountain-wan-i2v");
  assert.equal(privateWanSpace("animate", {}), "mtman1212/spacemountain-wan-animate");
  await assert.rejects(
    generateWanVideo(image, "adult scene", { env: {}, fetchImpl, adultMode: true }),
    (e) => e instanceof WanVideoError && e.code === "not-configured"
      && /HF_TOKEN/.test(e.message));
  await assert.rejects(
    generateWanVideo(image, "cat", { env: {}, fetchImpl }),
    (e) => e.code === "not-configured" && /HF_TOKEN/.test(e.message));
});

test("wan quota exhaustion is honest, legacy queue protocol still works", async () => {
  const quota = spaceFetch({ callStatus: 429, callBody: "ZeroGPU quota exceeded" });
  await assert.rejects(
    generateWanVideo(image, "cat", { env: ENV, fetchImpl: quota.fetchImpl, queue: new WanPriorityQueue() }),
    (e) => e.code === "quota" && /5|resets ~24h/.test(e.message));

  let data;
  const legacy = spaceFetch({ legacy: true, onCall: (d) => { data = d; } });
  const out = await generateWanVideo(image, "cat waves", {
    env: ENV, fetchImpl: legacy.fetchImpl, queue: new WanPriorityQueue(),
  });
  assert.ok(out.bytes.equals(MP4));
  assert.equal(data[1], "cat waves", "positional fallback without schema");
});

test("wan priority queue: private jumps queued public, FIFO within lane", async () => {
  const queue = new WanPriorityQueue();
  const order = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const first = queue.run("public", async () => { order.push("public-1"); await gate; });
  const pub2 = queue.run("public", async () => { order.push("public-2"); });
  const priv = queue.run("private", async () => { order.push("private-1"); });
  const pub3 = queue.run("public", async () => { order.push("public-3"); });
  release();
  await Promise.all([first, pub2, priv, pub3]);
  assert.deepEqual(order, ["public-1", "private-1", "public-2", "public-3"]);
});

test("extractWanVideoRef takes the first (final) video, skips pose/mask", () => {
  const ref = extractWanVideoRef([
    { path: "/tmp/final.mp4" }, { path: "/tmp/pose.mp4" }, { path: "/tmp/mask.mp4" },
  ]);
  assert.equal(ref.path, "/tmp/final.mp4");
  assert.equal(extractWanVideoRef([{ path: "/tmp/x.png" }]), undefined);
});

// --- assistant integration ---

function fakeStore(initial) {
  let value = initial;
  return { enabled: true, load: async () => value, save: (k, v) => { value = v; },
    saveNow: async (k, v) => { value = v; }, read: () => value };
}
function discordPayload(entry) {
  try {
    if (entry.body instanceof FormData) return JSON.parse(entry.body.get("payload_json"));
    return JSON.parse(entry.body);
  } catch { return undefined; }
}
function makeAssistant({ directory, store, fetchImpl, scope }) {
  return new DiscordDmAdultModeAssistant({
    client: {
      async invokeCommunityAssistant() { throw new Error("wan must not hit stellar"); },
      async getExecutionJob() { return { billedUserId: "owner", state: "succeeded", result: { text: "hi" } }; },
    },
    databasePath: join(directory, `chat-${scope ?? "private"}.sqlite`),
    resolveIdentity: async () => ({ userId: "owner", tenantRole: "owner" }),
    sender: { provider: "discord", async send() { return { providerMessageId: "sent" }; } },
    pollMs: 1, discordBotToken: "test-bot-token", devStore: store, fetchImpl,
    wanEnv: ENV, ...(scope ? { scope } : {}),
  });
}
const dm = (text, messageId, extra = {}) => ({
  schemaVersion: 1, tenantId: "spacemountainlive", provider: "discord",
  connectionId: "apollo-shared-discord-bot", channelId: "1416041303707353119",
  messageId, text, occurredAt: "2026-12-21T00:00:00.000Z",
  providerUserId: "767875979561009173", username: "mtman1987",
  isBot: false, roles: ["member"], mentions: [], ...extra,
});

test("private !vid: still -> Wan -> clip embed + gallery, honest quota ack", async () => {
  const directory = await mkdtemp(join(tmpdir(), "apollo-dm-wan-"));
  const store = fakeStore({ gifEnabled: false });
  const posts = [];
  const space = spaceFetch({});
  const fetchImpl = async (url, init = {}) => {
    const href = String(url);
    if (href.includes("image.pollinations.ai")) {
      return new Response(PNG, { status: 200, headers: { "content-type": "image/png" } });
    }
    if (href.includes(".hf.space")) return space.fetchImpl(url, init);
    if (href.includes("discord.com")) {
      posts.push({ method: init.method ?? "GET", body: init.body, href });
      if (init.body instanceof FormData) {
        const file = init.body.get("files[0]");
        assert.equal(file.type, "video/mp4");
        return Response.json({ id: "333333333333333333",
          attachments: [{ url: "https://cdn.example/generated.mp4" }] });
      }
      return Response.json({ id: "444444444444444444" });
    }
    throw new Error(`unexpected fetch ${href}`);
  };
  const assistant = makeAssistant({ directory, store, fetchImpl });
  try {
    await assistant.handle(dm("!vid a red heeler leaping for a frisbee", "555555555555555551"));
    const ack = posts.map(discordPayload)
      .find((b) => b?.embeds?.[0]?.description?.includes("Wan 2.2"));
    assert.ok(ack, "immediate ack embed");
    assert.match(ack.embeds[0].description, /5 GPU-minutes\/day/);
    assert.match(ack.embeds[0].description, /jumps ahead of any queued public/);
    await assistant.whenIdle();
    assert.equal(store.read().gallery.length, 1);
    assert.equal(store.read().gallery[0].kind, "video");
    assert.match(store.read().gallery[0].provider, /wan2\.2-i2v/);
    const clip = posts.map(discordPayload)
      .find((b) => b?.embeds?.[0]?.description?.includes("Gallery:"));
    assert.ok(clip, "clip embed posted");
    assert.match(clip.embeds[0].description, /\/api\/private-chat\/gallery\?k=/);
  } finally {
    await assistant.whenIdle().catch(() => undefined);
    assistant.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("private Adult ON: !vid and !mimic gated, Space never called", async () => {
  const directory = await mkdtemp(join(tmpdir(), "apollo-dm-wan-adult-"));
  const store = fakeStore({ gifEnabled: false, adultMode: true });
  const posts = [];
  let spaceCalls = 0;
  const fetchImpl = async (url, init = {}) => {
    const href = String(url);
    if (href.includes(".hf.space")) { spaceCalls += 1; throw new Error("adult must not reach Space"); }
    if (href.includes("discord.com")) {
      posts.push({ method: init.method ?? "GET", body: init.body });
      return Response.json({ id: "444444444444444444" });
    }
    throw new Error(`unexpected fetch ${href}`);
  };
  const assistant = makeAssistant({ directory, store, fetchImpl });
  try {
    await assistant.handle(dm("!vid an adult scene", "555555555555555552"));
    await assistant.handle(dm("!mimic", "555555555555555553", {
      rich: { source: "discord", eventType: "message", attachments: [
        { url: "https://cdn.example/a.png", name: "a.png", contentType: "image/png", size: 300 },
        { url: "https://cdn.example/b.mp4", name: "b.mp4", contentType: "video/mp4", size: 500 },
      ] },
    }));
    await assistant.whenIdle();
    assert.equal(spaceCalls, 0);
    const texts = posts.filter((p) => p.method === "POST").map(discordPayload).map((b) => b?.embeds?.[0]?.description ?? "");
    assert.equal(texts.filter((t) => /community Hugging Face Space/.test(t)).length, 2);
    assert.equal(store.read().gallery?.length ?? 0, 0);
  } finally {
    assistant.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("public !mimic: standard-only, self-cleaning ack, clip to public gallery", async () => {
  const directory = await mkdtemp(join(tmpdir(), "apollo-public-wan-"));
  const store = fakeStore({ gifEnabled: false });
  const posts = [];
  const space = spaceFetch({});
  const fetchImpl = async (url, init = {}) => {
    const href = String(url);
    if (href.includes(".hf.space")) return space.fetchImpl(url, init);
    if (href === "https://cdn.example/who.png") {
      return new Response(PNG, { status: 200, headers: { "content-type": "image/png" } });
    }
    if (href === "https://cdn.example/dance.mp4") {
      return new Response(MP4, { status: 200, headers: { "content-type": "video/mp4" } });
    }
    if (href.includes("discord.com")) {
      posts.push({ method: init.method ?? "GET", body: init.body, href });
      if (href.endsWith("/webhooks")) return new Response("no", { status: 403 });
      if ((init.method ?? "GET") === "DELETE") return new Response(null, { status: 204 });
      if (init.body instanceof FormData) {
        return Response.json({ id: "333333333333333335",
          attachments: [{ url: "https://cdn.example/generated.mp4" }] });
      }
      return Response.json({ id: "444444444444444446" });
    }
    throw new Error(`unexpected fetch ${href}`);
  };
  const assistant = makeAssistant({ directory, store, fetchImpl, scope: "public" });
  try {
    const handled = await assistant.handlePublic(dm("!mimic", "555555555555555554", {
      guildId: "999999999999999999", channelId: "888888888888888888",
      rich: { source: "discord", eventType: "message", attachments: [
        { url: "https://cdn.example/dance.mp4", name: "dance.mp4", contentType: "video/mp4", size: 500 },
        { url: "https://cdn.example/who.png", name: "who.png", contentType: "image/png", size: 300 },
      ] },
    }));
    assert.equal(handled, true);
    const ack = posts.map(discordPayload)
      .find((b) => b?.embeds?.[0]?.description?.includes("Wan 2.2 Animate"));
    assert.ok(ack, "public ack embed");
    assert.match(ack.embeds[0].description, /private DM jobs jump ahead/);
    await assistant.whenIdle();
    assert.equal(store.read().gallery.length, 1);
    assert.equal(store.read().gallery[0].kind, "video");
    assert.match(store.read().gallery[0].provider, /wan2\.2-animate/);
    assert.ok(posts.some((p) => p.method === "DELETE"
      && p.href.includes("/messages/555555555555555554")), "trigger message self-cleaned");
    assert.ok((store.read().pendingDeletes ?? []).length > 0,
      "ack scheduled for self-delete");
  } finally {
    await assistant.whenIdle().catch(() => undefined);
    assistant.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("wan adult routes only to MT private Space when configured", async () => {
  assert.equal(privateWanSpace("i2v", { WAN_PRIVATE_I2V_SPACE: "mtman1212/spacemountain-wan-i2v" }),
    "mtman1212/spacemountain-wan-i2v");
  assert.equal(privateWanSpace("i2v", { WAN_PRIVATE_I2V_SPACE: "https://evil.example/x" }),
    "mtman1212/spacemountain-wan-i2v", "invalid env falls back to MT private default, never community");
  assert.equal(wanSpaceBase("mtman1212/spacemountain-wan-i2v"),
    "https://mtman1212-spacemountain-wan-i2v.hf.space");
  const priv = spaceFetch({});
  const out = await generateWanVideo(image, "adult scene", {
    env: { ...ENV, WAN_PRIVATE_I2V_SPACE: "mtman1212/spacemountain-wan-i2v" },
    fetchImpl: priv.fetchImpl, adultMode: true, queue: new WanPriorityQueue(),
  });
  assert.ok(out.bytes.equals(MP4));
  assert.equal(out.space, "mtman1212/spacemountain-wan-i2v");
  assert.ok(priv.seen.every(({ href }) => href.startsWith("https://mtman1212-spacemountain-wan-i2v.hf.space")),
    "adult job touched only the private Space host");
});

test("wan SSE null keepalives do not crash (reading 'msg')", async () => {
  const fetchImpl = async (url, init = {}) => {
    const href = String(url);
    if (href.endsWith("/gradio_api/info")) return new Response("no", { status: 404 });
    if (href.endsWith("/gradio_api/upload")) return Response.json(["/tmp/gradio/up123"]);
    if (/\/gradio_api\/call\/\w+$/.test(href)) return Response.json({ event_id: "evt-null" });
    if (href.endsWith("/evt-null")) {
      return new Response(
        "data: null\n\ndata: 42\n\ndata: \"ping\"\n\n"
        + `data: ${JSON.stringify({ msg: "process_completed", output: { data: [{ path: "/tmp/out/clip.mp4" }] } })}\n\n`,
        { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    if (href.includes("/gradio_api/file=")) {
      return new Response(MP4, { status: 200, headers: { "content-type": "video/mp4" } });
    }
    throw new Error(`unexpected fetch ${href}`);
  };
  const out = await generateWanVideo(image, "wave", {
    env: ENV, fetchImpl, queue: new WanPriorityQueue(),
  });
  assert.ok(out.bytes.equals(MP4));
});

test("wan SSE stream drop resumes same event instead of failing", async () => {
  let streamHits = 0;
  const fetchImpl = async (url) => {
    const href = String(url);
    if (href.endsWith("/gradio_api/info")) return new Response("no", { status: 404 });
    if (href.endsWith("/gradio_api/upload")) return Response.json(["/tmp/gradio/up123"]);
    if (/\/gradio_api\/call\/\w+$/.test(href)) return Response.json({ event_id: "evt-resume" });
    if (href.endsWith("/evt-resume")) {
      streamHits += 1;
      if (streamHits === 1) {
        // Stream ends mid-job (proxy drop / Space restart): estimation
        // only, no completion — must reconnect, not fail.
        return sse([{ msg: "estimation", rank: 1, rank_eta: 60 }]);
      }
      return complete([{ path: "/tmp/out/clip.mp4" }]);
    }
    if (href.includes("/gradio_api/file=")) {
      return new Response(MP4, { status: 200, headers: { "content-type": "video/mp4" } });
    }
    throw new Error(`unexpected fetch ${href}`);
  };
  const out = await generateWanMimic(image, driving, {
    env: ENV, fetchImpl, queue: new WanPriorityQueue(),
  });
  assert.ok(out.bytes.equals(MP4));
  assert.equal(streamHits, 2, "reconnected to the same queue event");
});

test("wan modern Gradio SSE: event: complete array is the result (Animate stream-ended bug)", async () => {
  const fetchImpl = async (url) => {
    const href = String(url);
    if (href.endsWith("/gradio_api/info")) return new Response("no", { status: 404 });
    if (href.endsWith("/gradio_api/upload")) return Response.json(["/tmp/gradio/up123"]);
    if (/\/gradio_api\/call\/\w+$/.test(href)) return Response.json({ event_id: "evt-modern" });
    if (href.endsWith("/evt-modern")) {
      // Real modern call-API framing, incl. a generating intermediate
      // that must NOT be taken as the result, and no trailing newline.
      return new Response(
        "event: heartbeat\ndata: null\n\n"
        + 'event: generating\ndata: [{"path":"/tmp/partial.mp4"}]\n\n'
        + 'event: complete\ndata: [{"path":"/tmp/out/clip.mp4","meta":{"_type":"gradio.FileData"}},null,null,null,null]',
        { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    if (href.includes("/gradio_api/file=")) {
      assert.match(href, /clip\.mp4/, "final clip downloaded, not the generating partial");
      return new Response(MP4, { status: 200, headers: { "content-type": "video/mp4" } });
    }
    throw new Error(`unexpected fetch ${href}`);
  };
  const out = await generateWanMimic(image, driving, {
    env: ENV, fetchImpl, queue: new WanPriorityQueue(),
  });
  assert.ok(out.bytes.equals(MP4));
});

test("wan modern Gradio SSE: event: error surfaces honestly (quota, not stream-ended)", async () => {
  const fetchImpl = async (url) => {
    const href = String(url);
    if (href.endsWith("/gradio_api/info")) return new Response("no", { status: 404 });
    if (href.endsWith("/gradio_api/upload")) return Response.json(["/tmp/gradio/up123"]);
    if (/\/gradio_api\/call\/\w+$/.test(href)) return Response.json({ event_id: "evt-err" });
    if (href.endsWith("/evt-err")) {
      return new Response(
        'event: error\ndata: "You have exceeded your ZeroGPU runs limit. Authenticate with a Hugging Face token."\n\n',
        { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    throw new Error(`unexpected fetch ${href}`);
  };
  await assert.rejects(
    generateWanMimic(image, driving, { env: ENV, fetchImpl, queue: new WanPriorityQueue() }),
    (e) => e instanceof WanVideoError && e.code === "quota"
      && /exceeded your ZeroGPU/.test(e.message)
      && !/stream ended/.test(e.message));
});
