import test from "node:test";
import assert from "node:assert/strict";
import { handleQuackverseArtRoute } from "../apps/nebula-arcade/src/quackverse-art-route.ts";
import { handleAiImageRoute } from "../apps/streamweaver/src/ai-image-route.ts";

const rows = [{ cardId: 1, variant: "master", mime: "image/png", url: null, updatedAt: "2026-12-26T00:00:00Z" }];
const deps = {
  tenantId: "spacemountainlive", botSecret: "s3cret",
  cards: [{ id: 1, name: "Duck", type: "Duck" }, { id: 2, name: "Sword", type: "Equipment" }],
  art: {
    list: () => rows,
    prompt: (id) => ({ card: { id, name: "Duck", type: "Duck" }, prompt: "a duck", negativePrompt: "text" }),
    put: (t, id, variant, bytes) => ({ cardId: id, variant, size: bytes.length }),
    delete: () => true,
  },
};
test("manifest donor shape", async () => {
  const r = await handleQuackverseArtRoute(deps, "GET", "/api/quackverse/art", {}, {});
  assert.equal(r.status, 200); assert.ok(r.body.cards["1"].static); assert.equal(r.body.cards["2"].static, null);
});
test("preview prompt", async () => {
  const r = await handleQuackverseArtRoute(deps, "POST", "/api/quackverse/art/generate", {}, { previewOnly: true, cardIds: [1], customInstructions: "gold" });
  assert.match(r.body.results[0].prompt, /gold/);
});
test("upload auth + static->master", async () => {
  assert.equal((await handleQuackverseArtRoute(deps, "POST", "/api/quackverse/art", {}, { cardId: 1 })).status, 401);
  const r = await handleQuackverseArtRoute(deps, "POST", "/api/quackverse/art", { "x-bot-secret": "s3cret" }, { cardId: 1, variant: "static", file: { base64: Buffer.from("123456").toString("base64") } });
  assert.equal(r.body.variant, "master");
});
test("delete all", async () => {
  assert.deepEqual((await handleQuackverseArtRoute(deps, "DELETE", "/api/quackverse/art", { "x-bot-secret": "s3cret" }, { cardId: 1, variant: "all" })).body.deleted, [true, true]);
});
test("enhance-animate renders via DSH receiver and persists master + hover", async () => {
  const puts = [];
  const animateDeps = {
    ...deps, dshOrigin: "https://dsh.example", dshSecret: "dsh-secret",
    art: { ...deps.art, get: () => ({ mime: "image/png", bytes: Buffer.from("123456") }),
           put: (t, id, variant, bytes) => { puts.push([variant, bytes.length]); return { cardId: id, variant }; } },
    fetchImpl: async (url, init) => {
      assert.equal(url, "https://dsh.example/api/internal/quackverse/enhance-animate");
      assert.equal(init.headers.authorization, "Bearer dsh-secret");
      assert.equal(JSON.parse(init.body).cardId, 1);
      return { ok: true, status: 200, json: async () => ({ success: true,
        static: { width: 2048, height: 1280, base64: Buffer.from("master-bytes").toString("base64") },
        hover: { width: 640, height: 400, fps: 10, base64: Buffer.from("GIF89a-hover").toString("base64") } }) };
    },
  };
  assert.equal((await handleQuackverseArtRoute(animateDeps, "POST", "/api/quackverse/art/enhance-animate", {}, { cardId: 1 })).status, 401);
  const r = await handleQuackverseArtRoute(animateDeps, "POST", "/api/quackverse/art/enhance-animate", { "x-bot-secret": "s3cret" }, { cardId: 1 });
  assert.equal(r.status, 200); assert.equal(r.body.success, true);
  assert.equal(r.body.static.width, 2048); assert.equal(r.body.hover.fps, 10);
  assert.deepEqual(puts.map(([variant]) => variant), ["master", "hover"]);
});
test("enhance-animate fails closed without DSH secret", async () => {
  const r = await handleQuackverseArtRoute({ ...deps, dshSecret: "" }, "POST", "/api/quackverse/art/enhance-animate", { "x-bot-secret": "s3cret" }, { cardId: 1 });
  assert.equal(r.status, 503);
});
test("ai image donor shape", async () => {
  const gen = async () => ({ resourceUrls: ["https://example.com/a.png"], provider: "seaart" });
  assert.equal((await handleAiImageRoute({ generate: gen }, {}, { prompt: "x" })).status, 401);
  const r = await handleAiImageRoute({ generate: gen }, { "x-mountainview-bridge": "1" }, { prompt: "duck", scope: "public" });
  assert.equal(r.body.data.persistedImageUrls[0], "https://example.com/a.png");
});

test("generate non-preview requires x-bot-secret and refuses named non-free provider", async () => {
  assert.equal((await handleQuackverseArtRoute(deps, "POST", "/api/quackverse/art/generate", {}, { cardIds: [1] })).status, 401);
  const r = await handleQuackverseArtRoute(deps, "POST", "/api/quackverse/art/generate", { "x-bot-secret": "s3cret" }, { cardIds: [1], provider: "seaart" });
  assert.equal(r.status, 501); assert.match(r.body.error, /does not silently downgrade/);
});
test("generate non-preview renders via free Pollinations lane and persists master", async () => {
  const puts = [];
  const genDeps = {
    ...deps, imageOrigin: "https://image.example",
    art: { ...deps.art, put: (t, id, variant, bytes) => { puts.push([variant, bytes.length]); return { cardId: id, variant }; } },
    fetchImpl: async (url, init) => {
      assert.match(url, /^https:\/\/image\.example\/prompt\//);
      assert.match(decodeURIComponent(url), /a duck gold/);
      assert.match(url, /width=1536&height=960&seed=1988/);
      return { ok: true, status: 200, headers: new Headers({ "content-type": "image/png" }),
        arrayBuffer: async () => new TextEncoder().encode("png-bytes").buffer };
    },
  };
  const r = await handleQuackverseArtRoute(genDeps, "POST", "/api/quackverse/art/generate",
    { "x-bot-secret": "s3cret" }, { cardIds: [1], customInstructions: "gold", resolution: "1536x960" });
  assert.equal(r.status, 200); assert.equal(r.body.success, true);
  assert.equal(r.body.results[0].provider, "pollinations");
  assert.deepEqual(puts, [["master", 9]]);
});
test("generate non-preview retries once on free-tier rate limit, then surfaces failure", async () => {
  let calls = 0;
  const genDeps = { ...deps, retryDelayMs: 1,
    fetchImpl: async () => { calls += 1; return { ok: false, status: 429, headers: new Headers(),
      text: async () => "Retry after 45s", arrayBuffer: async () => new ArrayBuffer(0) }; } };
  const r = await handleQuackverseArtRoute(genDeps, "POST", "/api/quackverse/art/generate",
    { "x-bot-secret": "s3cret" }, { cardIds: [1] });
  assert.equal(calls, 2); assert.equal(r.status, 502);
  assert.match(r.body.errors[0].error, /HTTP 429/);
});
