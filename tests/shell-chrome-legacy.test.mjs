import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// Slice 20 of the Apollo UI global audit — the chrome pass (front-end copy
// Stage 2, shell portion): D1 app artwork, D5 his logos, D16 wordmark type,
// D2 header/dock text sizes, D9 header silhouette, D10 dock active state.
// Spec: ~/workspace/ui-frontend-copy/DIVERGENCES.md (Stage 1 enumeration).

const base = readFileSync(new URL("../apps/spacemountain/src/shell-ui-base.ts", import.meta.url), "utf8");
const wrapper = readFileSync(new URL("../apps/spacemountain/src/shell-ui.ts", import.meta.url), "utf8");
const polished = readFileSync(new URL("../apps/spacemountain/src/product-shell-css.ts", import.meta.url), "utf8");
const themed = readFileSync(new URL("../apps/spacemountain/src/themed-surface-css.ts", import.meta.url), "utf8");
const page = readFileSync(new URL("../apps/spacemountain-web/src/page.ts", import.meta.url), "utf8");
const server = readFileSync(new URL("../apps/spacemountain-web/src/server.ts", import.meta.url), "utf8");

test("D1: apps with legacy artwork render it in every theme; the rest keep the themed set", () => {
  const road = base.slice(base.indexOf("export function themedAppIconUrl"), base.indexOf("function coreNavIcon"));
  assert.match(road, /"streamweaver": "\/assets\/product\/app-art\/streamweaver\.png"/);
  assert.match(road, /"hearmeout": "\/assets\/product\/app-art\/hearmeout\.png"/);
  assert.match(road, /"discord-stream-hub": "\/assets\/product\/app-art\/discord-stream-hub\.png"/);
  // The themed set remains the road for apps without legacy artwork.
  assert.match(road, /`\/assets\/product\/app-icons\/\$\{themeId\}\/\$\{id\}\.png`/);
  // The dock-owned header rides the same road in the wrapper.
  assert.match(wrapper, /themedAppIconUrl\(theme\.themeId \?\? "solar-flare", appId\)/);
  // And the web host serves the artwork files.
  assert.match(server, /`\/assets\/product\/app-art\/\$\{appId\}\.png`/);
  assert.match(server, /apps\/spacemountain-web\/assets\/app-art\/\$\{appId\}\.png/);
});

test("D5: the header brand is his header artwork in the legacy box with its glow; nothing strips the glow", () => {
  assert.match(polished, /\.spmt-brand img\{width:68px;height:48px;object-fit:contain;filter:drop-shadow\(0 0 12px color-mix\(in srgb,var\(--accent\) 75%,transparent\)\)\}/);
  assert.doesNotMatch(themed, /\.spmt-brand img\{filter:none\}/);
});

test("D2: no layer miniaturizes the wordmark or the clocks; handset layers yield them instead", () => {
  for (const source of [base, wrapper, themed, page]) {
    assert.doesNotMatch(source, /spmt-brand strong\{[^}]*font-size:8px/);
    assert.doesNotMatch(source, /spmt-header-clocks\{[^}]*font-size:7px/);
    assert.doesNotMatch(source, /spmt-header-clocks small\{font-size:6px/);
    assert.doesNotMatch(source, /clamp\(7px,1\.15vw,10px\)/);
    assert.doesNotMatch(source, /clamp\(6px,1vw,8px\)/);
  }
  // Desktop clocks are legible; the wordmark's desktop size is the legacy 14px.
  assert.match(polished, /\.spmt-header-clocks\{[^}]*font-size:11px/);
  assert.match(polished, /\.spmt-header-clocks small\{[^}]*font-size:8px/);
  // The phone header action row no longer scrolls sideways.
  assert.match(wrapper, /\.spmt-header-actions\{overflow-x:visible!important\}/);
});

test("D2/D10: dock labels sit at the legacy 10.5px in every layer and never vanish", () => {
  assert.match(base, /\.spmt-rocket-dock nav label\{font-size:10\.5px;font-weight:750\}/);
  assert.doesNotMatch(base, /\.spmt-rocket-dock nav label\{display:none\}/);
  assert.match(wrapper, /\.spmt-rocket-dock nav label\{display:block!important;font-size:10\.5px!important\}/);
  assert.doesNotMatch(page, /spmt-rocket-dock nav label\{font-size:[78]px/);
  assert.match(themed, /\.spmt-dock-owned>header strong\{[^}]*font-size:10\.5px/);
  assert.match(wrapper, /\.spmt-dock-owned header\{[^}]*font-size:10\.5px\}/);
});

test("D10: the dock active state is the accent gradient in token language", () => {
  assert.match(base, /\.spmt-rocket-dock nav button\.active\{color:white;border-color:color-mix\(in srgb,var\(--accent\) 34%,transparent\);background:linear-gradient\(135deg,color-mix\(in srgb,var\(--accent\) 20%,transparent\),color-mix\(in srgb,var\(--accent2\) 8%,transparent\)\)\}/);
});

test("D9: the header takes the legacy floating-pill top inset and rounded-2xl radius", () => {
  assert.match(base, /\.spmt-cosmic-header\{position:fixed;top:max\(16px,env\(safe-area-inset-top\)\);[^}]*border-radius:var\(--spmt-radius-xl\)/);
});

test("one icon size per surface: dock app icons agree at 25px across layers", () => {
  assert.match(polished, /\.spmt-dock-app-icon\{width:25px;height:25px;/);
  assert.match(page, /\.spmt-dock-app-icon\{width:25px!important;height:25px!important\}/);
});

test("the eggs keep their bindings: rocket geometry vars and the black-hole brand trigger survive", () => {
  assert.match(base, /data-spmt-black-hole-trigger/);
  assert.match(base, /spmt-black-hole-active/);
  assert.match(polished + base, /--angle/);
  assert.match(polished + base, /spmt-rocket-exhaust/);
});
