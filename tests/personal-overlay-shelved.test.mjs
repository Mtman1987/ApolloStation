import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { PRODUCT_UI_CSS } from "../packages/ui/dist/index.js";

const productWeb = readFileSync(new URL("../packages/app-foundation/src/product-web.ts", import.meta.url), "utf8");
const shellBase = readFileSync(new URL("../apps/spacemountain/src/shell-ui-base.ts", import.meta.url), "utf8");
const overlayClient = readFileSync(new URL("../apps/spacemountain-web/src/personal-overlay-client.ts", import.meta.url), "utf8");

test("Slice 14: product glass carries no backdrop-filter (scroll repaint blur box)", () => {
  const glass = PRODUCT_UI_CSS.match(/\.spmt-product-glass \{[^}]*\}/)?.[0] ?? "";
  assert.ok(glass.length > 0, "glass rule must exist");
  assert.doesNotMatch(glass, /backdrop-filter/);
  assert.match(glass, /background: var\(--spmt-surface-depth-1\)/);
});

test("Slice 14: personal overlay is shelved inert on product pages (MT ruling 2026-12-27)", () => {
  assert.doesNotMatch(productWeb, /<iframe class="spmt-personal-overlay"/);
  assert.doesNotMatch(productWeb, /data-spmt-personal-overlay/);
  assert.match(productWeb, /spmt:open-simulation-rooms/);
  assert.match(productWeb, /simulation\.open/);
});

test("Slice 14: shell personal overlay is shelved — never created, default off, stored state cannot re-enable", () => {
  assert.match(shellBase, /PERSONAL_OVERLAY_SHELVED = true/);
  assert.match(shellBase, /personalOverlayEnabled", false\)/);
  assert.doesNotMatch(shellBase, /personalOverlayEnabled", true\)/);
  assert.match(shellBase, /Off \\u2014 shelved/);
});

test("Slice 14: personal overlay device host is inert", () => {
  assert.doesNotMatch(overlayClient, /frame\.src/);
  assert.doesNotMatch(overlayClient, /setInterval/);
  assert.match(overlayClient, /SHELVED by MT ruling 2026-12-27/);
});
