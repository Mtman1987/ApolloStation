import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { SPACE_MOUNTAIN_CSS } from "../apps/spacemountain/dist/shell-ui.js";
import { POLISHED_SPACE_MOUNTAIN_CSS } from "../apps/spacemountain/dist/product-shell-css.js";

// Slice 1 of the Apollo UI global audit (INVENTORY.md B5 + B4):
// one geometry owns the dock width, main clears the dock in every mode,
// and the dock CSS layers stop disagreeing about width and label size.

const wrapper = readFileSync(new URL("../apps/spacemountain/src/shell-ui.ts", import.meta.url), "utf8");

test("shell geometry offsets main by the dock width in every dock mode (B5)", () => {
  assert.match(
    wrapper,
    /main\.style\.setProperty\("left", `\$\{dockLeft \+ dockWidth \+ gap\}px`, "important"\);/,
  );
  assert.doesNotMatch(wrapper, /groupedDock && !mobile \? dockLeft \+ dockWidth \+ gap : edge/);
});

test("shell geometry derives the workspace tray position from the same dock offset (B5)", () => {
  assert.match(wrapper, /querySelector<HTMLElement>\("\.spmt-workspace-tray"\)/);
  assert.match(
    wrapper,
    /tray\.style\.setProperty\("left", `\$\{mobile \? dockLeft : dockLeft \+ dockWidth \+ gap\}px`, "important"\);/,
  );
  // The stylesheet default for the tray is the collapsed-dock offset
  // (16 dock-left + 72 dock + 14 gap), not the retired 112px-dock value.
  assert.match(POLISHED_SPACE_MOUNTAIN_CSS, /\.spmt-workspace-tray\{[^}]*left:102px/);
  assert.doesNotMatch(POLISHED_SPACE_MOUNTAIN_CSS, /left:142px/);
});

test("dock CSS layers agree on the geometry widths: 72 collapsed, 184 grouped (B4)", () => {
  assert.match(SPACE_MOUNTAIN_CSS, /\.spmt-rocket-dock\{[^}]*width:72px/);
  assert.doesNotMatch(SPACE_MOUNTAIN_CSS, /\.spmt-rocket-dock\{[^}]*width:108px/);
  assert.match(POLISHED_SPACE_MOUNTAIN_CSS, /\.spmt-rocket-dock\{[^}]*width:72px/);
  assert.doesNotMatch(POLISHED_SPACE_MOUNTAIN_CSS, /\.spmt-rocket-dock\{[^}]*width:112px/);
  assert.match(
    POLISHED_SPACE_MOUNTAIN_CSS,
    /\[data-spmt-dock="collapsed"\] \.spmt-rocket-dock\{[^}]*width:72px;height:72px/,
  );
});

test("dock nav labels use the legible 13px weight-800 size the grouped geometry already sets (B4)", () => {
  assert.match(
    POLISHED_SPACE_MOUNTAIN_CSS,
    /\.spmt-rocket-dock nav label\{font-size:13px;font-weight:800;line-height:1\.15/,
  );
  assert.doesNotMatch(POLISHED_SPACE_MOUNTAIN_CSS, /\.spmt-rocket-dock nav label\{font-size:9px/);
  assert.match(
    wrapper,
    /\[data-spmt-grouped-dock="true"\] \.spmt-rocket-dock nav label\{display:block!important;font-size:13px!important;font-weight:800/,
  );
});
