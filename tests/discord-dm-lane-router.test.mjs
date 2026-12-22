import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  classifyProviderFailure, DEFAULT_DM_BENCH_MS, devStoreRotationPersistence,
  DmLaneRotation, DmLaneUnavailableError, DmProviderHttpError, dmAccessDecision,
  dmFooterLabel, dmStateKeyForUser, normalizeDmRotationState, parseDmChainConfigJson,
  isDmProviderBanned, parseProviderResetAt, resolveDmLaneConfig, routeDmIntent,
  routeDmIntentWithClassifier, STRICT_FREE_DM_ADULT_PROVIDERS,
  STRICT_FREE_DM_CHAT_PROVIDERS, strictFreeDmChainConfig,
} from "../apps/streamweaver/dist/dm-lane-router.js";
import { DiscordDmAdultModeAssistant } from "../apps/chat-gateway/dist/discord-dm-adult-mode.js";

const DAY = 24 * 60 * 60 * 1000;
const att = (name, contentType) => ({ url: `https://cdn.example.com/${name}`, name, contentType });

// --- Intent routing: reply in kind, extrapolate by context ---

test("voice note routes to voice reply pipeline; transcription only when asked", () => {
  const bare = routeDmIntent({ text: "[Attachment]", attachments: [att("voice-message.ogg", "audio/ogg")] });
  assert.equal(bare.intent, "voice");
  assert.equal(bare.replyKind, "voice");
  assert.deepEqual(bare.pipeline, ["stt", "chat", "voice"]);
  const asked = routeDmIntent({ text: "transcribe this for me", attachments: [att("a.mp3", "audio/mpeg")] });
  assert.equal(asked.intent, "transcribe");
  assert.equal(asked.replyKind, "text");
  const dictation = routeDmIntent({ text: "dictation please, type that out", attachments: [att("a.m4a", "audio/mp4")] });
  assert.equal(dictation.intent, "transcribe");
});

test("image routes image-back unless describe/edit/copy/animate context", () => {
  const img = [att("photo.png", "image/png")];
  assert.equal(routeDmIntent({ text: "[Attachment]", attachments: img }).intent, "image");
  const describe = routeDmIntent({ text: "what is this? summarize it", attachments: img });
  assert.equal(describe.intent, "describe");
  assert.equal(describe.mode, "image-summary");
  assert.equal(routeDmIntent({ text: "edit this, make her hair blue", attachments: img }).intent, "edit");
  const copy = routeDmIntent({ text: "make one like this", attachments: img });
  assert.equal(copy.intent, "image");
  assert.equal(copy.mode, "copy");
  assert.equal(routeDmIntent({ text: "animate this", attachments: img }).intent, "video");
  const ambiguous = routeDmIntent({ text: "look at this lol", attachments: img });
  assert.equal(ambiguous.intent, "image");
  assert.ok(ambiguous.confidence < 0.7);
});

test("video always converts to GIF slot, never analysis (MT: don't look at it)", () => {
  const vid = [att("clip.mp4", "video/mp4")];
  const bare = routeDmIntent({ text: "[Attachment]", attachments: vid });
  assert.equal(bare.intent, "video");
  assert.equal(bare.mode, "gif-slot");
  assert.equal(routeDmIntent({ text: "save this as the special gif", attachments: vid }).mode, "gif-slot");
  const analysis = routeDmIntent({ text: "describe what happens in this", attachments: vid });
  assert.equal(analysis.intent, "video");
  assert.equal(analysis.mode, "gif-slot");
  assert.equal(routeDmIntent({ text: "remake this as a video", attachments: vid }).mode, "gif-slot");
  const gif = routeDmIntent({ text: "[Attachment]", attachments: [att("x.gif", "image/gif")] });
  assert.equal(gif.mode, "gif-slot");
});

test("text-only generation/voice asks route to their lanes; plain text is chat", () => {
  assert.equal(routeDmIntent({ text: "draw me a picture of a mountain" }).intent, "image");
  assert.equal(routeDmIntent({ text: "make a video of waves" }).intent, "video");
  assert.equal(routeDmIntent({ text: "say that in your voice" }).intent, "voice");
  assert.equal(routeDmIntent({ text: "transcribe this" }).intent, "chat"); // nothing attached
  assert.equal(routeDmIntent({ text: "hello Athena, how are you" }).intent, "chat");
});

test("classifier hook only re-places ambiguous routes, confidently, fail-soft", async () => {
  const img = [att("photo.png", "image/png")];
  let calls = 0;
  const classifier = async () => { calls += 1; return { intent: "describe", confidence: 0.9 }; };
  // Explicit verb: classifier never consulted.
  const explicit = await routeDmIntentWithClassifier({ text: "describe this", attachments: img }, classifier);
  assert.equal(explicit.intent, "describe");
  assert.equal(calls, 0);
  const ambiguous = await routeDmIntentWithClassifier({ text: "look at this lol", attachments: img }, classifier);
  assert.equal(ambiguous.intent, "describe");
  assert.equal(calls, 1);
  const shy = await routeDmIntentWithClassifier({ text: "look at this lol", attachments: img },
    async () => ({ intent: "chat", confidence: 0.4 }));
  assert.equal(shy.intent, "image");
  const broken = await routeDmIntentWithClassifier({ text: "look at this lol", attachments: img },
    async () => { throw new Error("classifier down"); });
  assert.equal(broken.intent, "image");
});

// --- Chain config: DM inherits public, per-lane overrides ---

test("DM lane inherits public chain; override replaces only named fields", () => {
  const chain = {
    public: {
      chat: {
        providers: [{ id: "a", provider: "prov-a", model: "m1" }, { id: "b", provider: "prov-b" }],
        rotationBatchSize: 3, blacklist: ["b"],
      },
    },
    dm: { chat: { providers: [{ id: "c", provider: "prov-c" }] } }, // "same as public but this instead"
  };
  const dm = resolveDmLaneConfig(chain, "chat", "dm");
  assert.deepEqual(dm.providers.map((p) => p.id), ["c"]);
  assert.equal(dm.rotationBatchSize, 3); // inherited
  assert.deepEqual(dm.blacklist, ["b"]); // inherited (union)
  assert.equal(dm.benchMs, DEFAULT_DM_BENCH_MS);
  const pub = resolveDmLaneConfig(chain, "chat", "public");
  assert.deepEqual(pub.providers.map((p) => p.id), ["a", "b"]);
  // No config at all: empty pool, nothing hardcoded.
  assert.deepEqual(resolveDmLaneConfig({ public: {} }, "image").providers, []);
});

test("paid-tier entries are dropped from pools (no paid overflow path)", () => {
  const chain = { public: { chat: { providers: [
    { id: "free1", provider: "x", tier: "free" },
    { id: "paid1", provider: "y", tier: "paid" },
  ] } } };
  assert.deepEqual(resolveDmLaneConfig(chain, "chat").providers.map((p) => p.id), ["free1"]);
});

test("chain config JSON parses defensively and degrades to empty pools", () => {
  const parsed = parseDmChainConfigJson(JSON.stringify({
    public: { chat: { providers: [{ provider: "prov-a", model: "m1" }], rotationBatchSize: 2 } },
    dm: { image: { providers: [{ provider: "prov-b" }] } },
    bogus: { providers: [{ provider: "nope" }] },
  }));
  assert.equal(resolveDmLaneConfig(parsed, "chat").providers[0].id, "prov-a:m1");
  assert.equal(resolveDmLaneConfig(parsed, "image").providers[0].id, "prov-b");
  assert.deepEqual(parseDmChainConfigJson("not json"), { public: {} });
  assert.deepEqual(parseDmChainConfigJson(undefined), { public: {} });
});

// --- Failure classification + reset parsing ---

test("quota exhaustion is distinguished from transient and fatal failures", () => {
  assert.equal(classifyProviderFailure(new DmProviderHttpError("x", 429)).kind, "quota");
  assert.equal(classifyProviderFailure(new DmProviderHttpError("x", 402)).kind, "quota");
  assert.equal(classifyProviderFailure(new Error("insufficient_quota: free tier exhausted")).kind, "quota");
  assert.equal(classifyProviderFailure(new DmProviderHttpError("x", 503)).kind, "transient");
  assert.equal(classifyProviderFailure(new Error("socket hang up")).kind, "transient");
  assert.equal(classifyProviderFailure(new DmProviderHttpError("x", 401)).kind, "fatal");
  assert.equal(classifyProviderFailure(new DmProviderHttpError("x", 400)).kind, "fatal");
});

test("reset time parses from Retry-After, rate-limit headers, body, and text", () => {
  const now = Date.UTC(2026, 11, 1, 12, 0, 0);
  // Retry-After seconds
  assert.equal(parseProviderResetAt(
    new DmProviderHttpError("x", 429, { headers: { "retry-after": "3600" } }), now), now + 3600_000);
  // Retry-After HTTP date
  const httpDate = new Date(now + 2 * DAY).toUTCString();
  assert.equal(parseProviderResetAt(
    new DmProviderHttpError("x", 429, { headers: new Headers({ "retry-after": httpDate }) }), now),
    now + 2 * DAY);
  // x-ratelimit-reset epoch seconds
  const epochS = Math.floor((now + 3 * DAY) / 1000);
  assert.equal(parseProviderResetAt(
    { status: 429, headers: { "x-ratelimit-reset": String(epochS) } }, now), epochS * 1000);
  // Body fields, nested error object
  assert.equal(parseProviderResetAt(
    { status: 429, body: { error: { retry_after: 7200 } } }, now), now + 7200_000);
  assert.equal(parseProviderResetAt(
    { status: 429, body: { quota_reset_at: new Date(now + DAY).toISOString() } }, now), now + DAY);
  // Body text: "resets Dec 5 1pm"
  const named = parseProviderResetAt(new Error("quota exhausted, resets Dec 5 1pm"), now);
  const namedDate = new Date(named);
  assert.equal(namedDate.getMonth(), 11);
  assert.equal(namedDate.getDate(), 5);
  assert.equal(namedDate.getHours(), 13);
  // Duration text
  assert.equal(parseProviderResetAt(new Error("rate limit, try again in 2 hours"), now), now + 2 * 3600_000);
  // Nothing reported
  assert.equal(parseProviderResetAt(new Error("boom"), now), undefined);
});

// --- Round-robin rotation, bench, half-open retest ---

function poolChain(ids, extra = {}) {
  return { public: { chat: { providers: ids.map((id) => ({ id, provider: `prov-${id}` })), ...extra } } };
}

test("round robin rotates through the pool, batch size honored", async () => {
  const rotation = new DmLaneRotation(poolChain(["a", "b", "c"], { rotationBatchSize: 2 }));
  const picks = [];
  for (let i = 0; i < 7; i += 1) {
    picks.push((await rotation.run("chat", async (p) => p.id)).provider.id);
  }
  assert.deepEqual(picks, ["a", "a", "b", "b", "c", "c", "a"]);
});

test("exhaustion benches ~7 days, next in rotation serves, no hammering", async () => {
  let now = Date.UTC(2026, 11, 21);
  const rotation = new DmLaneRotation(poolChain(["a", "b"]), { now: () => now });
  let aCalls = 0;
  const run = await rotation.run("chat", async (p) => {
    if (p.id === "a") { aCalls += 1; throw new DmProviderHttpError("prov-a", 429); }
    return "ok";
  });
  assert.equal(run.provider.id, "b");
  assert.deepEqual(run.attempts, ["a", "b"]);
  const status = await rotation.snapshot("chat");
  assert.equal(status[0].state, "benched");
  assert.equal(status[0].untilMs, now + DEFAULT_DM_BENCH_MS);
  // While benched, a is never tried again.
  now += DAY;
  await rotation.run("chat", async (p) => p.id);
  assert.equal(aCalls, 1);
});

test("provider-reported reset time replaces the 7-day bench", async () => {
  const now = Date.UTC(2026, 11, 21);
  const rotation = new DmLaneRotation(poolChain(["a", "b"]), { now: () => now });
  await rotation.run("chat", async (p) => {
    if (p.id === "a") {
      throw new DmProviderHttpError("prov-a", 429, { headers: { "retry-after": "86400" } });
    }
    return "ok";
  });
  const status = await rotation.snapshot("chat");
  assert.equal(status[0].untilMs, now + DAY);
});

test("half-open: one retest after bench; success re-adds, exhaustion re-benches", async () => {
  let now = Date.UTC(2026, 11, 21);
  let aHealthy = false;
  const rotation = new DmLaneRotation(poolChain(["a", "b"]), { now: () => now });
  const execute = async (p) => {
    if (p.id === "a" && !aHealthy) throw new DmProviderHttpError("prov-a", 429);
    return p.id;
  };
  await rotation.run("chat", execute); // a benched, b serves
  now += DEFAULT_DM_BENCH_MS + 1000; // bench expired: retest due
  assert.equal((await rotation.snapshot("chat"))[0].state, "retest-due");
  const probe = await rotation.run("chat", execute); // probe fails -> re-bench
  assert.equal(probe.provider.id, "b");
  assert.equal((await rotation.snapshot("chat"))[0].state, "benched");
  assert.equal((await rotation.snapshot("chat"))[0].untilMs, now + DEFAULT_DM_BENCH_MS);
  now += DEFAULT_DM_BENCH_MS + 1000;
  aHealthy = true;
  // Cursor sits after b, so a is probed first and re-enters rotation.
  const healed = await rotation.run("chat", execute);
  assert.equal(healed.provider.id, "a");
  assert.equal(healed.wasRetest, true);
  assert.equal((await rotation.snapshot("chat"))[0].state, "ready");
});

test("transient failure cools down briefly and does not bench for a week", async () => {
  const now = Date.UTC(2026, 11, 21);
  const rotation = new DmLaneRotation(poolChain(["a", "b"]), { now: () => now });
  const run = await rotation.run("chat", async (p) => {
    if (p.id === "a") throw new DmProviderHttpError("prov-a", 503);
    return "ok";
  });
  assert.equal(run.provider.id, "b");
  const status = await rotation.snapshot("chat");
  assert.equal(status[0].state, "cooldown");
  assert.ok(status[0].untilMs <= now + 60_000);
});

test("all benched/blacklisted throws unavailable with earliest retry; quality gate works", async () => {
  const now = Date.UTC(2026, 11, 21);
  const rotation = new DmLaneRotation(poolChain(["a", "b"]), { now: () => now });
  await rotation.setBlacklisted("chat", "b", true, "output quality");
  await assert.rejects(
    rotation.run("chat", async () => { throw new DmProviderHttpError("prov-a", 429); }),
    (error) => error instanceof DmLaneUnavailableError);
  // a benched, b blacklisted: no provider is even attempted.
  let attempted = 0;
  await assert.rejects(
    rotation.run("chat", async () => { attempted += 1; return "ok"; }),
    (error) => error instanceof DmLaneUnavailableError
      && error.reason === "all-benched-or-blacklisted"
      && error.retryAtMs === now + DEFAULT_DM_BENCH_MS);
  assert.equal(attempted, 0);
  await rotation.setBlacklisted("chat", "b", false);
  assert.equal((await rotation.run("chat", async (p) => p.id)).provider.id, "b");
  // Unconfigured lane is its own honest error.
  await assert.rejects(rotation.run("image", async () => "x"),
    (error) => error instanceof DmLaneUnavailableError && error.reason === "no-providers-configured");
});

test("rotation state persists through dev-store and survives a fresh instance", async () => {
  let stored;
  const store = {
    enabled: true,
    load: async () => stored,
    save: (key, value) => { stored = value; },
  };
  const now = Date.UTC(2026, 11, 21);
  const first = new DmLaneRotation(poolChain(["a", "b"]), {
    now: () => now,
    persistence: devStoreRotationPersistence(store),
  });
  await first.run("chat", async (p) => {
    if (p.id === "a") throw new DmProviderHttpError("prov-a", 429);
    return "ok";
  });
  await first.flush();
  assert.ok(stored);
  const second = new DmLaneRotation(poolChain(["a", "b"]), {
    now: () => now + DAY,
    persistence: devStoreRotationPersistence(store),
  });
  assert.equal((await second.snapshot("chat"))[0].state, "benched");
  // A broken store degrades to memory-only, never throws.
  const broken = new DmLaneRotation(poolChain(["a"]), {
    persistence: devStoreRotationPersistence({
      enabled: true,
      load: async () => { throw new Error("store down"); },
      save: () => { throw new Error("store down"); },
    }),
  });
  assert.equal((await broken.run("chat", async (p) => p.id)).provider.id, "a");
  assert.deepEqual(normalizeDmRotationState({ junk: true }), { v: 1, lanes: {} });
});

// --- Template / access / footer ---

test("owner template, 18+ gate decision, per-user state keys, footer label", () => {
  assert.equal(dmAccessDecision({ userId: "mt", tenantRole: "owner" },
    { requireAgeVerification: true }).allowed, true);
  assert.equal(dmAccessDecision({ userId: "u1" }, { requireAgeVerification: true }).allowed, false);
  assert.equal(dmAccessDecision({ userId: "u1", ageVerified: true },
    { requireAgeVerification: true }).allowed, true);
  assert.equal(dmStateKeyForUser("mt", true), "discord-dm-assistant:spacemountainlive");
  assert.equal(dmStateKeyForUser("u1", false), "discord-dm-assistant:user:u1");
  assert.equal(dmFooterLabel({ provider: "prov-a", model: "m1" }), "prov-a/m1");
  assert.equal(dmFooterLabel({ provider: "prov-a" }), "prov-a");
  assert.equal(dmFooterLabel({}), undefined);
});

// --- DM assistant integration ---

const CHANNEL = "1416041303707353119";
const MESSAGE = "1416041303707353120";
const dm = (text, overrides = {}) => ({
  schemaVersion: 1, tenantId: "spacemountainlive", provider: "discord",
  connectionId: "apollo-shared-discord-bot", channelId: CHANNEL,
  messageId: MESSAGE, text, occurredAt: "2026-12-21T00:00:00.000Z",
  providerUserId: "767875979561009173", username: "mtman1987", displayName: "MT",
  isBot: false, roles: ["member"], mentions: [], ...overrides,
});
const jsonResponse = (status, body) => new Response(JSON.stringify(body),
  { status, headers: { "content-type": "application/json" } });

async function assistantFixture(options = {}) {
  const directory = await mkdtemp(join(tmpdir(), "apollo-dm-lanes-"));
  const calls = [];
  const discord = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method ?? "GET",
      body: init.body && typeof init.body === "string" ? JSON.parse(init.body) : undefined });
    return jsonResponse(200, { id: "1416041303707353200" });
  };
  let stored = { gifEnabled: false };
  const assistant = new DiscordDmAdultModeAssistant({
    client: {
      async invokeCommunityAssistant() { return { status: "accepted", jobId: "job-1" }; },
      async getExecutionJob() {
        return { billedUserId: "canonical-owner", state: "succeeded",
          result: { text: "Chat answer.", provider: "prov-chat", model: "m-chat" } };
      },
    },
    databasePath: join(directory, "chat.sqlite"),
    resolveIdentity: async () => ({ userId: "canonical-owner", tenantRole: "owner" }),
    sender: { provider: "discord", async send() { return { providerMessageId: "sent-1" }; } },
    pollMs: 1,
    discordBotToken: "test-bot-token",
    devStore: {
      enabled: true, load: async () => stored,
      save: (key, value) => { stored = value; },
      saveNow: async (key, value) => { stored = value; },
    },
    fetchImpl: discord,
    ...options,
  });
  const embeds = () => calls.filter((c) => c.method === "POST").map((c) => c.body.embeds[0]);
  return { assistant, calls, embeds,
    close: async () => { assistant.close(); await rm(directory, { recursive: true, force: true }); } };
}

test("chat lane unchanged by default; footer shows prompter + UTC, no provider", async () => {
  const f = await assistantFixture();
  try {
    await f.assistant.handle(dm("hello Athena"));
    assert.equal(f.embeds()[0].description, "Chat answer.");
    assert.match(f.embeds()[0].footer.text, /Posted \d{2}:\d{2} UTC/);
    assert.equal(f.embeds()[0].author.name, "Athena · spacemountainlive");
  } finally { await f.close(); }
});

test("unwired voice/image lanes degrade honestly instead of faking", async () => {
  const f = await assistantFixture();
  try {
    await f.assistant.handle(dm("[Attachment]", {
      messageId: "1416041303707353121",
      rich: { source: "discord", eventType: "message",
        attachments: [{ url: "https://cdn.example.com/voice.ogg", name: "voice.ogg", contentType: "audio/ogg" }] },
    }));
    assert.match(f.embeds()[0].description, /voice replies lane, which isn't wired/);
    await f.assistant.handle(dm("describe this", {
      messageId: "1416041303707353122",
      rich: { source: "discord", eventType: "message",
        attachments: [{ url: "https://cdn.example.com/p.png", name: "p.png", contentType: "image/png" }] },
    }));
    assert.match(f.embeds()[1].description, /description lane, which isn't wired/);
  } finally { await f.close(); }
});

test("wired lane executor runs through rotation; author + image slot set", async () => {
  const seen = [];
  const f = await assistantFixture({
    laneChainConfig: { public: { image: { providers: [
      { id: "img-a", provider: "prov-a", model: "m-a" },
      { id: "img-b", provider: "prov-b", model: "m-b" },
    ] } } },
    laneExecutors: {
      image: async (request, provider) => {
        seen.push(provider.id);
        return { text: "Here you go.", imageUrl: "https://cdn.example.com/gen.png" };
      },
    },
  });
  try {
    await f.assistant.handle(dm("[Attachment]", {
      rich: { source: "discord", eventType: "message",
        attachments: [{ url: "https://cdn.example.com/p.png", name: "p.png", contentType: "image/png" }] },
    }));
    await f.assistant.handle(dm("[Attachment]", {
      messageId: "1416041303707353123",
      rich: { source: "discord", eventType: "message",
        attachments: [{ url: "https://cdn.example.com/p.png", name: "p.png", contentType: "image/png" }] },
    }));
    assert.deepEqual(seen, ["img-a", "img-b"]); // round robin, not hammering img-a
    assert.equal(f.embeds()[0].image.url, "https://cdn.example.com/gen.png");
    assert.match(f.embeds()[0].footer.text, /Posted \d{2}:\d{2} UTC/);
    assert.equal(f.embeds()[0].author.name, "Athena · spacemountainlive");
    assert.match(f.embeds()[1].footer.text, /Posted \d{2}:\d{2} UTC/);
    assert.equal(f.embeds()[1].author.name, "Athena · spacemountainlive");
    // Control strip still attached last, no components.
    const patch = f.calls.find((c) => c.method === "PATCH");
    assert.equal(patch.body.embeds[0].fields.at(-1).name, "\u200B");
    assert.ok(!("components" in patch.body));
  } finally { await f.close(); }
});

test("all-benched lane replies honestly with reset time, chat still works", async () => {
  const chain = { public: { describe: { providers: [{ id: "d1", provider: "prov-d" }] } } };
  const rotation = new DmLaneRotation(chain);
  await rotation.run("describe", async () => {
    throw new DmProviderHttpError("prov-d", 429, { headers: { "retry-after": "86400" } });
  }).catch(() => undefined);
  const f = await assistantFixture({
    laneChainConfig: chain,
    laneRotation: rotation,
    laneExecutors: { describe: async () => ({ text: "should not run" }) },
  });
  try {
    await f.assistant.handle(dm("what is this?", {
      rich: { source: "discord", eventType: "message",
        attachments: [{ url: "https://cdn.example.com/p.png", name: "p.png", contentType: "image/png" }] },
    }));
    assert.match(f.embeds()[0].description, /every free provider in my describe lane is benched/i);
    assert.match(f.embeds()[0].description, /resets around/);
    await f.assistant.handle(dm("hello again", { messageId: "1416041303707353124" }));
    assert.equal(f.embeds()[1].description, "Chat answer.");
  } finally { await f.close(); }
});

test("strict-free: banned paid/trial providers dropped even if configured", () => {
  const chain = { public: { chat: { providers: [
    { provider: "venice", model: "venice-uncensored-1-2" },
    { provider: "Cohere" }, { provider: "sambanova" },
    { provider: "nvidia-nim" }, { provider: "groq", model: "openai/gpt-oss-120b" },
  ] } } };
  assert.deepEqual(
    resolveDmLaneConfig(chain, "chat").providers.map((p) => p.provider), ["groq"]);
  assert.equal(isDmProviderBanned("Venice"), true);
  assert.equal(isDmProviderBanned("ai-horde"), false);
});

test("strict-free chat pool: $0 rotation with keyless overflow, adult = AI Horde only", () => {
  const providers = resolveDmLaneConfig(strictFreeDmChainConfig(), "chat").providers;
  assert.deepEqual(providers.map((p) => p.provider), [
    "gemini", "gemini", "cloudflare", "groq", "zai",
    "openrouter", "pollinations", "ovh", "ai-horde",
  ]);
  assert.ok(providers.every((p) => p.tier === "free"));
  assert.deepEqual(
    STRICT_FREE_DM_ADULT_PROVIDERS.map((p) => p.provider), ["ai-horde"]);
  assert.ok(STRICT_FREE_DM_CHAT_PROVIDERS.every((p) => !isDmProviderBanned(p.provider)));
});
