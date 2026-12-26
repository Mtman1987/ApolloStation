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
test("manifest donor shape", () => {
  const r = handleQuackverseArtRoute(deps, "GET", "/api/quackverse/art", {}, {});
  assert.equal(r.status, 200); assert.ok(r.body.cards["1"].static); assert.equal(r.body.cards["2"].static, null);
});
test("preview prompt", () => {
  const r = handleQuackverseArtRoute(deps, "POST", "/api/quackverse/art/generate", {}, { previewOnly: true, cardIds: [1], customInstructions: "gold" });
  assert.match(r.body.results[0].prompt, /gold/);
});
test("upload auth + static->master", () => {
  assert.equal(handleQuackverseArtRoute(deps, "POST", "/api/quackverse/art", {}, { cardId: 1 }).status, 401);
  const r = handleQuackverseArtRoute(deps, "POST", "/api/quackverse/art", { "x-bot-secret": "s3cret" }, { cardId: 1, variant: "static", file: { base64: Buffer.from("123456").toString("base64") } });
  assert.equal(r.body.variant, "master");
});
test("delete all + animate 501 plain", () => {
  assert.deepEqual(handleQuackverseArtRoute(deps, "DELETE", "/api/quackverse/art", { "x-bot-secret": "s3cret" }, { cardId: 1, variant: "all" }).body.deleted, [true, true]);
  assert.equal(handleQuackverseArtRoute(deps, "POST", "/api/quackverse/art/enhance-animate", { "x-bot-secret": "s3cret" }, { cardId: 1 }).status, 501);
});
test("ai image donor shape", async () => {
  const gen = async () => ({ resourceUrls: ["https://example.com/a.png"], provider: "seaart" });
  assert.equal((await handleAiImageRoute({ generate: gen }, {}, { prompt: "x" })).status, 401);
  const r = await handleAiImageRoute({ generate: gen }, { "x-mountainview-bridge": "1" }, { prompt: "duck", scope: "public" });
  assert.equal(r.body.data.persistedImageUrls[0], "https://example.com/a.png");
});
