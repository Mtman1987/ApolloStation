import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { SPACE_MOUNTAIN_CSS } from "../apps/spacemountain/dist/shell-ui.js";
const baseSource = readFileSync(new URL("../apps/spacemountain/src/shell-ui-base.ts", import.meta.url), "utf8");
import { POLISHED_SPACE_MOUNTAIN_CSS } from "../apps/spacemountain/dist/product-shell-css.js";
import { THEMED_SURFACE_CSS } from "../apps/spacemountain/dist/themed-surface-css.js";

// Slice 6 of the Apollo UI global audit (INVENTORY.md B10 + B11):
// one background language (themed surface variables, no near-black literals)
// and one radius scale (shared --spmt-radius-* tokens) across the shell CSS
// sources, plus the I-15 accessibility completions and the I-16 44px floor
// that ride the same CSS surfaces.

const wrapper = readFileSync(new URL("../apps/spacemountain/src/shell-ui.ts", import.meta.url), "utf8");
const ALL = { SPACE_MOUNTAIN_CSS, POLISHED_SPACE_MOUNTAIN_CSS, THEMED_SURFACE_CSS };

test("radius tokens are defined once per root with identical values (B11)", () => {
  const defs = /--spmt-radius-0:0;--spmt-radius-xs:8px;--spmt-radius-sm:10px;--spmt-radius-md:12px;--spmt-radius-lg:14px;--spmt-radius-xl:16px;--spmt-radius-2xl:18px;--spmt-radius-3xl:20px;--spmt-radius-4xl:22px;--spmt-radius-5xl:24px;--spmt-radius-6xl:28px;--spmt-radius-pill:999px;--spmt-radius-circle:50%;/;
  assert.match(SPACE_MOUNTAIN_CSS, defs);
  assert.match(POLISHED_SPACE_MOUNTAIN_CSS, defs);
});

test("no literal border-radius values remain in the shell CSS sources (B11)", () => {
  for (const [name, css] of Object.entries(ALL)) {
    for (const match of css.matchAll(/border-radius\s*:\s*([^;}]+)/g)) {
      const value = match[1];
      assert.ok(
        value.includes("var(--spmt-radius-") || value.includes("clamp(") || value.includes("inherit"),
        `${name}: literal border-radius value left behind: ${value}`,
      );
    }
  }
  for (const match of wrapper.matchAll(/border-radius\s*:\s*([^;}]+)/g)) {
    const value = match[1];
    assert.ok(
      value.includes("var(--spmt-radius-") || value.includes("clamp(") || value.includes("inherit"),
      `shell-ui.ts: literal border-radius value left behind: ${value}`,
    );
  }
});

test("the five near-black literals are gone from background roles (B10)", () => {
  for (const [name, css] of Object.entries(ALL)) {
    for (const literal of ["#050713", "#080b17", "#03050b", "#030407", "#03050d", "#060b18"]) {
      assert.ok(!css.toLowerCase().includes(literal), `${name}: ${literal} still present`);
    }
  }
});

test("background roles resolve to the themed surface variables (B10)", () => {
  // Product fields/buttons depth, deepest product surfaces, themed backdrop.
  assert.match(POLISHED_SPACE_MOUNTAIN_CSS, /background:var\(--spmt-surface-depth-3\)/);
  assert.match(POLISHED_SPACE_MOUNTAIN_CSS, /background:var\(--spmt-surface-depth-4\)/);
  assert.match(POLISHED_SPACE_MOUNTAIN_CSS, /background:var\(--panel\)/);
  assert.match(THEMED_SURFACE_CSS, /\.spmt-product-backdrop\{background:var\(--theme-depth-4\)\}/);
  // Shell fields use the themed layer's own depth variable (asserted on the
  // shell-ui-base source: its form CSS chunks are separate consts that the
  // shell assembles at runtime, not part of the SPACE_MOUNTAIN_CSS export).
  assert.match(baseSource, /background:var\(--theme-depth-3\)/);
});

test("accessibility completions ride the themed layer (I-15)", () => {
  assert.match(THEMED_SURFACE_CSS, /@media\(prefers-reduced-motion:reduce\)/);
  assert.match(THEMED_SURFACE_CSS, /@media\(prefers-contrast:more\)/);
  assert.match(POLISHED_SPACE_MOUNTAIN_CSS, /@media\(prefers-contrast:\s*more\)/);
});

test("44px touch floor for dock and header nav controls (I-16)", () => {
  assert.match(THEMED_SURFACE_CSS, /\.spmt-rocket-dock nav button\{min-height:44px\}/);
  assert.match(THEMED_SURFACE_CSS, /\.spmt-header-actions button\{min-width:44px;min-height:44px\}/);
});
