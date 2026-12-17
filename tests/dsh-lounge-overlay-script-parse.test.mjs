import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

// Regression guard: the overlay page is a TS template literal. A single
// backslash escape in the inline script (e.g. /\/mosaic/) is consumed by the
// template, rendering //mosaic... which the browser reads as a comment — the
// whole script then fails to parse, so no state updates and no Athena video.
// Render the template exactly as the server does and parse the script.
function renderOverlayHtml(panel = "") {
  const source = readFileSync(new URL("../apps/discord-stream-hub/src/lounge-overlay.ts", import.meta.url), "utf8");
  const start = source.indexOf("return `<!doctype html>");
  const endMarker = "</script></body></html>`;";
  const end = source.indexOf(endMarker, start);
  assert.ok(start >= 0 && end > start, "renderOverlay template found");
  const template = source.slice(start + "return `".length, end + "</script></body></html>".length);
  const render = new Function("endpoint", "panel", "STELLA_DONOR_AVATAR_BASE", "return `" + template + "`;");
  return render("/apps/discord-stream-hub/api/lounge/state?tenant=spacemountainlive", panel,
    "https://cdn.jsdelivr.net/gh/Mtman1987/streamweaver@main/public/avatars");
}

test("lounge overlay inline script parses after template rendering", () => {
  for (const panel of ["", "athena", "main"]) {
    const html = renderOverlayHtml(panel);
    const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
    assert.ok(script, `script present panel=${panel}`);
    assert.doesNotThrow(() => new Function(script), `script parses panel=${panel}`);
    assert.match(script, /\\\/mosaic/);
    assert.doesNotMatch(script, /needsHandshake=\/\/mosaic/);
    assert.match(script, /image\\\.pollinations\\\.ai/);
  }
});

test("Athena video is visible by default with idle src; canvas starts hidden", () => {
  const html = renderOverlayHtml("");
  assert.match(html, /<video id="stellaVideo"(?! class="hidden")[^>]*src="https:\/\/cdn\.jsdelivr\.net\/gh\/Mtman1987\/streamweaver@main\/public\/avatars\/idle\.mp4"/);
  assert.match(html, /<canvas id="athenaCanvas" class="hidden"/);
  assert.match(html, /armAthenaWatchdog/);
  // Composite panels translucent + neon frame so starfield shows through.
  assert.match(html, /#21e6ff/);
  assert.match(html, /#7557ff/);
  assert.doesNotMatch(html, /#0a1c4add/);
});
