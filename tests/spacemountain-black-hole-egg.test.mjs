import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const base = readFileSync(new URL("../apps/spacemountain/src/shell-ui-base.ts", import.meta.url), "utf8");

test("black hole trigger survives the brand anchor: the click is intercepted before it can reload", () => {
  assert.match(base, /data-spmt-black-hole-trigger/);
  // The brand is an <a href="/"> since PR #454; bindEcosystemEggs must preventDefault
  // or the browser reloads on the first click of a double-click and the egg never opens.
  assert.match(base, /logo\?\.addEventListener\("click", \(event\) => \{\s*\/\/ The brand is an anchor since the home-navigation port \(PR #454\)[\s\S]*?event\.preventDefault\(\);/);
  // A lone click still takes his own 260ms road home.
  assert.match(base, /logoClick = window\.setTimeout\(\(\) => root\.querySelector<HTMLElement>\('\[data-spmt-product-nav="home"\]'\)\?\.click\(\), 260\);/);
  // A click while the hole is open kicks the artifacts instead of navigating.
  assert.match(base, /if \(blackHole\) \{ blackHole\.excite\(\); return; \}/);
  assert.match(base, /logo\?\.addEventListener\("dblclick", \(event\) => \{ event\.preventDefault\(\); window\.clearTimeout\(logoClick\); blackHole = openBlackHole\(root, logo,/);
});

test("the logo mark itself becomes the hole (donor black-hole-puzzle form)", () => {
  assert.match(base, /mark\.classList\.add\("spmt-black-hole-active"\)/);
  assert.match(base, /const glyph = mark\.querySelector<HTMLElement>\("img"\) \?\? mark;/);
  assert.match(base, /BLACK_HOLE_EGG_CSS/);
  assert.match(base, /\$\{BLACK_HOLE_EGG_CSS\}/);
  assert.match(base, /\.spmt-brand\.spmt-black-hole-active img\{opacity:0\}/);
  assert.match(base, /\.spmt-egg-void\{position:fixed/);
});

test("station artifacts drift with the donor's bounce physics and are consumed crossing the hole", () => {
  // His three artifacts, his start positions and velocities, his inline SVGs.
  for (const id of ["planet", "rocket", "asteroid"]) assert.match(base, new RegExp(`id: "${id}"`));
  assert.match(base, /x: 0\.42, y: 0\.28, vx: 0\.62, vy: 0\.44/);
  assert.match(base, /x: 0\.73, y: 0\.46, vx: -0\.55, vy: 0\.7/);
  assert.match(base, /x: 0\.57, y: 0\.72, vx: 0\.48, vy: -0\.63/);
  assert.match(base, /M3\.5 13\.8c2\.6 2\.2 6\.8 2\.6 10\.8 1\.4/);
  // Physics loop: frame step, wall bounce, active drag, segment-crossing capture.
  assert.match(base, /frame = requestAnimationFrame\(step\);/);
  assert.match(base, /artifact\.vx = Math\.abs\(artifact\.vx\)/);
  assert.match(base, /artifact\.vx \*= Math\.pow\(BLACK_HOLE_ACTIVE_DRAG, dt\);/);
  assert.match(base, /blackHoleSegmentCrossesCircle\(previousX, previousY, artifact\.x, artifact\.y, holeX, holeY, holeRadius\)/);
  assert.match(base, /const BLACK_HOLE_DURATION_MS = 120_000;/);
  assert.match(base, /const BLACK_HOLE_MAX_SPEED = 13;/);
  assert.match(base, /const BLACK_HOLE_ACTIVE_DRAG = 0\.994;/);
});

test("clicking the hole excites the artifacts with the donor's random kicks", () => {
  assert.match(base, /artifact\.vx \+= \(Math\.random\(\) - \.5\) \* 12;/);
  assert.match(base, /artifact\.vy \+= \(Math\.random\(\) - \.5\) \* 12;/);
  assert.match(base, /blackHoleClampSpeed\(artifact\);/);
  assert.match(base, /hole\.classList\.add\("kick"\)/);
});

test("completion still rides the canonical egg road and the static click-target game is gone", () => {
  assert.match(base, /showEggResult\(root, "ANOMALY STABILIZED", "blackHole"\)/);
  assert.match(base, /data-egg-count/);
  assert.doesNotMatch(base, /game\.id = "spmt-black-hole-game"/);
  assert.doesNotMatch(base, /\[18, 28\], \[78, 34\], \[48, 78\]/);
  assert.doesNotMatch(base, /"🚀","📡","🌌"/);
});
