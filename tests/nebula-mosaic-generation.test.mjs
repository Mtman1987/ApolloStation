import test from "node:test";
import assert from "node:assert/strict";
import sharp from "sharp";
import { createMosaicGenerator, createStreamWeaverMosaicGenerator } from "../apps/nebula-arcade/dist/mosaic-generation.js";
import { MOSAIC_CELL_COUNT } from "../apps/nebula-arcade/dist/mosaic-core.js";

test("Mosaic generator needs no service token (free provider) and rejects unverified paid providers", () => {
  assert.equal(typeof createMosaicGenerator(), "function");
  assert.equal(typeof createMosaicGenerator({ serviceToken: "" }), "function");
  assert.equal(createStreamWeaverMosaicGenerator, createMosaicGenerator);
  assert.throws(() => createMosaicGenerator({ provider: "openai" }), /potentially paid/);
});

test("Mosaic generator renders directly via pollinations and quantizes to 2,000 cells", async () => {
  const png = await sharp({ create: { width: 80, height: 100, channels: 3, background: { r: 239, g: 68, b: 68 } } }).png().toBuffer();
  const requests = [];
  const fetchImpl = async (input, init = {}) => {
    const url = String(input);
    requests.push({ url, init });
    return new Response(png, { status: 200, headers: { "content-type": "image/png" } });
  };
  const generate = createMosaicGenerator({ provider: "pollinations", fallbackProviders: [], fetchImpl });
  const result = await generate("red pixel dragon", { tenantId: "tenant-a", channel: "main" });
  assert.equal(result.provider, "pollinations");
  assert.equal(result.target.length, MOSAIC_CELL_COUNT);
  assert.equal(result.target.every((color) => color === "R"), true);
  assert.equal(requests.length, 1, "one direct image request, no StreamWeaver hop");
  const url = new URL(requests[0].url);
  assert.equal(url.hostname, "image.pollinations.ai");
  assert.match(decodeURIComponent(url.pathname), /red pixel dragon/);
  assert.equal(url.searchParams.get("width"), "800");
  assert.equal(url.searchParams.get("height"), "1000");
  assert.equal(requests[0].init.headers.authorization, undefined, "no token sent to the free provider");
  assert.doesNotMatch(requests[0].url, /fly\.dev|api\/ai\/image/);
});

test("Mosaic generator waits out one free-tier rate limit (402) and retries", async () => {
  const png = await sharp({ create: { width: 80, height: 100, channels: 3, background: { r: 59, g: 130, b: 246 } } }).png().toBuffer();
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    if (calls === 1) {
      return new Response(JSON.stringify({ status: 402, error: { code: "FREE_LIMIT", message: "Free limit reached: 1 image every 45 seconds per network. Retry after 36s" } }), { status: 402, headers: { "content-type": "application/json" } });
    }
    return new Response(png, { status: 200, headers: { "content-type": "image/png" } });
  };
  const generate = createMosaicGenerator({ provider: "pollinations", fallbackProviders: [], fetchImpl, retryDelayMs: 0 });
  const result = await generate("blue pixel whale", { tenantId: "tenant-a", channel: "main" });
  assert.equal(calls, 2);
  assert.equal(result.target.length, MOSAIC_CELL_COUNT);
});

test("Mosaic generator surfaces provider failure instead of inventing artwork", async () => {
  const fetchImpl = async () => new Response("nope", { status: 500, headers: { "content-type": "text/plain" } });
  const generate = createMosaicGenerator({ provider: "pollinations", fallbackProviders: [], fetchImpl });
  await assert.rejects(() => generate("pixel fox", { tenantId: "tenant-a", channel: "main" }), /Mosaic image generation failed: pollinations: Free image provider returned HTTP 500/);
});
