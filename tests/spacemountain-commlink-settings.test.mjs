import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { THEMED_SURFACE_CSS } from "../apps/spacemountain/dist/themed-surface-css.js";

const base = readFileSync(new URL("../apps/spacemountain/src/shell-ui-base.ts", import.meta.url), "utf8");

// Slice 15 of the Apollo UI global audit (MT ruling 2026-12-27 ~12:49 CST):
// Commlink follows the universal settings standard. Its styling lives in
// three consts in shell-ui-base.ts; before this slice COMMLINK_LAYOUT_CSS
// pinned the surface to a private blue-grey palette (assembled after, and
// outranking, the themed layer's own cosmo mapping), so the workspace
// appearance settings never reached it. The consts may now speak only the
// shared token language; the only literals allowed are the achromatic
// scrims/shadows the shell's own standard layers also hard-code (#0007,
// #000c).

function constSlice(marker) {
  const start = base.indexOf(marker);
  assert.ok(start >= 0, `${marker} not found`);
  const end = base.indexOf("`;", start);
  assert.ok(end > start, `${marker} not terminated`);
  return base.slice(start, end);
}

const COMMLINK_CONSTS = {
  COMMLINK_MAIL_CSS: constSlice("const COMMLINK_MAIL_CSS"),
  COMMLINK_FORM_CSS: constSlice("const COMMLINK_FORM_CSS"),
  COMMLINK_LAYOUT_CSS: constSlice("const COMMLINK_LAYOUT_CSS"),
};

const PRIVATE_PALETTE = [
  "#e5edf7", "#0b1220", "#101a28", "#0e1825", "#213346", "#bdcfdf",
  "#94a6bc", "#8598ae", "#93a8bd", "#dce6f3", "#becade", "#b2c1d3",
  "#a6bbce", "#afc6d9", "#9eafc4", "#92a6bc", "#c8d8e6", "#a2b4c8",
  "#f4f8ff", "#bce7ee", "#07151e", "#080a1d", "#050715", "#01020bc9",
  "#9da0bd", "#aeb2ca", "#8f94ad", "#9b9eac",
  "#ffffff1c", "#ffffff18", "#ffffff12", "#ffffff14", "#ffffff1a",
  "#ffffff20", "#ffffff0c", "#ffffff06", "#ffffff0e", "#ffffff07",
  "rgba(5,10,18,.97)", "rgba(255,255,255,.05)", "rgba(255,255,255,.1)",
  "rgba(255,255,255,.15)",
];

test("Commlink's private palette is gone from its three CSS consts (Slice 15)", () => {
  for (const [name, css] of Object.entries(COMMLINK_CONSTS)) {
    for (const literal of PRIVATE_PALETTE) {
      assert.ok(!css.toLowerCase().includes(literal), `${name}: private literal ${literal} still present`);
    }
    // No hex colors at all beyond the achromatic scrims the shell standard
    // layers themselves hard-code, and no rgb/rgba literals.
    for (const hex of css.match(/#[0-9a-fA-F]{3,8}/g) ?? []) {
      assert.ok(["#0007", "#000c"].includes(hex.toLowerCase()), `${name}: unexpected hex literal ${hex}`);
    }
    assert.ok(!/rgba?\(/.test(css), `${name}: rgb/rgba literal still present`);
  }
});

test("Commlink chrome resolves through the shared tokens (Slice 15)", () => {
  const layout = COMMLINK_CONSTS.COMMLINK_LAYOUT_CSS;
  assert.match(layout, /\.cosmo-page\{[^}]*color:var\(--spmt-ink\)/);
  assert.match(layout, /\.cosmo-page button\{border:1px solid var\(--theme-border\);[^}]*background:var\(--theme-depth-3\)/);
  assert.match(layout, /\.cosmo-page \.cosmo-message p\{[^}]*color:var\(--spmt-ink\)/);
  assert.match(layout, /\.cosmo-page \.cosmo-rail small\{[^}]*color:var\(--spmt-muted\)/);
  assert.match(layout, /\.cosmo-page \.cosmo-search input\{[^}]*background:var\(--theme-depth-4\)/);
  assert.match(layout, /\.cosmo-page \.cosmo-mail-dialog\{[^}]*background:var\(--panel\)/);
  assert.match(COMMLINK_CONSTS.COMMLINK_MAIL_CSS, /\.cosmo-mail-dialog\{[^}]*background:var\(--panel\)/);
  assert.match(COMMLINK_CONSTS.COMMLINK_MAIL_CSS, /background:var\(--theme-depth-4\)/);
  assert.match(COMMLINK_CONSTS.COMMLINK_FORM_CSS, /\.dialog-reply textarea\{[^}]*border:1px solid var\(--theme-border\)/);
});

test("the layout sheet no longer overrides the themed layer's Commlink pane mapping (Slice 15)", () => {
  const layout = COMMLINK_CONSTS.COMMLINK_LAYOUT_CSS;
  // The frame and the panes the themed layer maps carry no background of
  // their own in the layout sheet anymore, so the themed depth mapping is
  // the single source: frame transparent, rail/depth-1, topbar+composer
  // depth-2, desk panels depth-1.
  assert.doesNotMatch(layout, /\.cosmo-commlink\{[^}]*background:/);
  assert.doesNotMatch(layout, /\.cosmo-rail\{[^}]*background:/);
  assert.doesNotMatch(layout, /\.cosmo-topbar\{[^}]*background:/);
  assert.doesNotMatch(layout, /\.cosmo-composer\{[^}]*background:/);
  assert.doesNotMatch(layout, /\.cosmo-desk-panel\{[^}]*background:/);
  // The standard's own mapping is intact in the themed layer.
  assert.match(THEMED_SURFACE_CSS, /\.cosmo-commlink\{border:0;background:transparent/);
  assert.match(THEMED_SURFACE_CSS, /\.cosmo-rail,\.cosmo-feed-pane,\.cosmo-context,\.cosmo-desk-panel\{border-color:var\(--theme-border\);background:var\(--theme-depth-1\)/);
  assert.match(THEMED_SURFACE_CSS, /\.cosmo-topbar,\.cosmo-sources,\.cosmo-toolbar,\.cosmo-composer\{border-color:var\(--theme-border\);background:var\(--theme-depth-2\)/);
});

test("the universal settings road itself is untouched (Slice 15)", () => {
  // The shell still applies the workspace appearance onto the root tokens.
  assert.match(base, /root\.style\.setProperty\("--accent", theme\.accent\)/);
  assert.match(base, /root\.style\.setProperty\("--spmt-blur", /);
  assert.match(base, /root\.style\.setProperty\("--spmt-border-mix", /);
  // The Commlink layout sheet is still part of the one assembled stylesheet.
  assert.match(base, /\$\{COMMLINK_LAYOUT_CSS\}/);
});

test("the Commlink black-hole egg (Slice 10) is undisturbed (Slice 15)", () => {
  assert.match(base, /spmt-egg-physics-layer/);
  assert.match(base, /blackHoleSegmentCrossesCircle/);
  assert.match(base, /spmt-black-hole-active/);
  assert.match(base, /\$\{BLACK_HOLE_EGG_CSS\}/);
  assert.match(base, /showEggResult\(root, "ANOMALY STABILIZED", "blackHole"\)/);
});
