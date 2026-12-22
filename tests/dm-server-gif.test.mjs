import assert from "node:assert/strict";
import test from "node:test";
import {
  parseGifCommand, serverGifDimensions, serverGifEffectForPrompt,
  serverGifFilter, serverGifMapInputs, serverGifProviderLabel,
  SERVER_GIF_FPS, SERVER_GIF_SECONDS, SERVER_GIF_WIDTH,
} from "../apps/streamweaver/dist/dm-gif-lane.js";
import { decideVidRoute } from "../apps/streamweaver/dist/local-gpu-queue.js";

test("!gif parses, !vid/!img are not stolen", () => {
  assert.deepEqual(parseGifCommand("!gif a shark surfing sand dunes"),
    { prompt: "a shark surfing sand dunes" });
  assert.deepEqual(parseGifCommand("!GIF"), { prompt: "" });
  assert.equal(parseGifCommand("!vid a shark"), undefined);
  assert.equal(parseGifCommand("!img a shark"), undefined);
  assert.equal(parseGifCommand("gif please"), undefined);
});

test("effect follows the prompt's own words, sway is the floor", () => {
  assert.equal(serverGifEffectForPrompt("a shark surfing ocean waves"), "ripple");
  assert.equal(serverGifEffectForPrompt("campfire at sunset"), "ember");
  assert.equal(serverGifEffectForPrompt("neon galaxy magic"), "sparkle");
  assert.equal(serverGifEffectForPrompt("a red heeler with a frisbee"), "sway");
});

test("dimensions cap width, keep aspect, stay even, never upscale past 2x", () => {
  assert.deepEqual(serverGifDimensions(1024, 1024), { width: 480, height: 480 });
  assert.deepEqual(serverGifDimensions(640, 832), { width: 480, height: 624 });
  assert.deepEqual(serverGifDimensions(100, 50), { width: 200, height: 100 });
  assert.deepEqual(serverGifDimensions(0, 0), { width: 480, height: 480 });
  const odd = serverGifDimensions(333, 777);
  assert.equal(odd.width % 2, 0);
  assert.equal(odd.height % 2, 0);
});

test("filter is displacement + palette at the proven GIF recipe, no pan/zoom", () => {
  const filter = serverGifFilter(480, 624, "ripple");
  assert.match(filter, /scale=480:624/);
  assert.match(filter, new RegExp(`fps=${SERVER_GIF_FPS}`));
  assert.match(filter, /displace=edge=mirror/);
  assert.match(filter, /palettegen=max_colors=128/);
  assert.match(filter, /paletteuse=dither=bayer:bayer_scale=5/);
  assert.doesNotMatch(filter, /zoompan|crop=/);
  const inputs = serverGifMapInputs(480, 624, "ripple").join(" ");
  assert.match(inputs, /gradients=s=480x624/);
  assert.match(inputs, new RegExp(`-t ${SERVER_GIF_SECONDS}`));
  assert.equal(SERVER_GIF_WIDTH, 480);
  assert.equal(serverGifProviderLabel("ember"), "server-gif/ember");
});

test("!vid worker offline routes server GIF, never HF quota", () => {
  const base = {
    scope: "private", kind: "vid", hasImage: false, hasPrompt: true,
    workerOnline: false, hfConfigured: true,
  };
  assert.equal(decideVidRoute(base), "server-gif");
  assert.equal(decideVidRoute({ ...base, hfConfigured: false }), "server-gif");
  assert.equal(decideVidRoute({ ...base, workerOnline: true }), "local-first");
  assert.equal(decideVidRoute({ ...base, kind: "mimic" }), "hf");
});

test("dials stay gentle: grayscale maps, no hue grade (Bailey ghosting fix)", () => {
  for (const effect of ["sway", "ripple", "ember", "sparkle"]) {
    const filter = serverGifFilter(480, 480, effect);
    assert.match(filter, /\[1:v\]format=gray,gblur/);
    assert.match(filter, /\[2:v\]format=gray,gblur/);
    assert.doesNotMatch(filter, /hue=/);
    // Displacement range capped at ±8px: map grays within 0x78..0x88.
    const inputs = serverGifMapInputs(480, 480, effect).join(" ");
    for (const m of inputs.matchAll(/0x([0-9a-f]{2})/g)) {
      const v = parseInt(m[1], 16);
      assert.ok(v >= 0x78 && v <= 0x88, `${effect} map gray ${m[0]} exceeds ±8px`);
    }
  }
});
