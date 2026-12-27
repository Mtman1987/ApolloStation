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
