import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// Guard test: the receiver pulls the DSH media worker (ffmpeg/resvg), so this
// pins the wire contract and wiring by source, matching the card-pack guard
// style. The Nebula-side behavior is covered functionally in
// quackverse-art-route.test.mjs with a fake DSH fetch.
const receiver = readFileSync(new URL("../apps/discord-stream-hub/src/quackverse-enhance-route.ts", import.meta.url), "utf8");
const webServer = readFileSync(new URL("../apps/discord-stream-hub/src/web-server.ts", import.meta.url), "utf8");
const integrated = readFileSync(new URL("../apps/spacemountain-web/src/integrated-server.ts", import.meta.url), "utf8");

test("receiver is Bearer-gated, fail-closed, and reuses the existing renderer", () => {
  assert.match(receiver, /\/api\/internal\/quackverse\/enhance-animate/);
  assert.match(receiver, /quackverse_enhance_unconfigured/);
  assert.match(receiver, /quackverse_enhance_unauthorized/);
  assert.match(receiver, /timingSafeEqual/);
  assert.match(receiver, /renderDshQuackverseArt\(renderer, source\)/);
  assert.match(receiver, /new DshNebulaFfmpegRenderer/);
});
test("receiver is wired into DSH web-server and Node 1 proxy", () => {
  assert.match(webServer, /quackverseEnhance\.handle\(request,response,url\)/);
  assert.match(integrated, /url\.pathname==='\/api\/internal\/quackverse\/enhance-animate'/);
});
