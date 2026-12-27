import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { POLISHED_SPACE_MOUNTAIN_CSS } from "../apps/spacemountain/dist/product-shell-css.js";

// Slice 9 restores the two signature behaviors of MT's original rocket flight
// (spacemountain-live src/App.tsx, AppRocketLogic + the exhaust trail effect)
// that Apollo's simplified egg had lost: directional movement and flames.
// The flight, portal, and completion chain themselves were already Apollo's
// and are pinned as unchanged by the last test below.
const base = readFileSync(new URL("../apps/spacemountain/src/shell-ui-base.ts", import.meta.url), "utf8");

test("rocket flight is directional: heading from the travel vector via the original atan2 + 90 formula", () => {
  assert.match(base, /Math\.atan2\(dy, dx\) \* 180 \/ Math\.PI \+ 90/);
  assert.match(base, /setProperty\("--angle"/);
  assert.match(base, /orientRocket\(move\.clientX - rocketX, move\.clientY - rocketY\)/);
  assert.match(POLISHED_SPACE_MOUNTAIN_CSS, /\.spmt-rocket-free img\{[^}]*transform:rotate\(var\(--angle,0deg\)\)/);
  assert.match(POLISHED_SPACE_MOUNTAIN_CSS, /\.spmt-rocket-free img\{[^}]*transition:transform \.16s ease/);
});

test("rocket flight leaves the original exhaust trail: 45ms spawns behind the heading, 0.15 decay", () => {
  assert.match(base, /spmt-rocket-exhaust/);
  assert.match(base, /\}, 45\);/);
  assert.match(base, /particle\.opacity -= 0\.15/);
  assert.match(base, /Math\.sin\(angleRad\) \* 30/);
  assert.match(base, /Math\.cos\(angleRad\) \* 30/);
  assert.match(base, /Math\.random\(\) \* 8 - 4/);
  assert.match(POLISHED_SPACE_MOUNTAIN_CSS, /\.spmt-rocket-exhaust\{[^}]*width:5px[^}]*height:5px/);
  assert.match(POLISHED_SPACE_MOUNTAIN_CSS, /\.spmt-rocket-exhaust\{[^}]*box-shadow:0 0 8px var\(--accent\)/);
  assert.match(POLISHED_SPACE_MOUNTAIN_CSS, /\.spmt-rocket-exhaust\{[^}]*filter:blur\(\.5px\)/);
});

test("flight lifecycle: exhaust starts on launch and is fully cleaned up on restore", () => {
  assert.match(base, /startExhaust\(\);/);
  assert.match(base, /stopExhaust\(\);/);
  assert.match(base, /window\.clearInterval\(exhaustTimer\)/);
  assert.match(base, /exhaust\.forEach\(\(particle\) => particle\.node\.remove\(\)\)/);
});

test("the retired hover wobble no longer drives the flying rocket image", () => {
  assert.doesNotMatch(POLISHED_SPACE_MOUNTAIN_CSS, /spmtRocketFlight/);
});

test("dock toggle, launch disambiguation, portal, and arena chain are unchanged", () => {
  assert.match(base, /rocketClick = window\.setTimeout\(\(\) => onDockToggle\(root\.dataset\.spmtDock !== "collapsed"\), 260\)/);
  assert.match(base, /data-spmt-rocket-trigger/);
  assert.match(base, /document\.body\.appendChild\(rocket\)/);
  assert.match(base, /rocketArenaBlackHole/);
  assert.match(base, /ENTER HERE/);
  assert.match(base, /openHiddenArena\(root\)/);
  assert.match(base, /spmt:easter-egg-complete/);
});
