import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const read = (path) => readFile(new URL(`../${path}`, import.meta.url), "utf8");

test("public surface contract carries scene pages and host-child page messages", async () => {
  const source = await read("packages/contracts/src/surface.ts");
  assert.match(source, /interface AppSurfaceManifestV1/);
  assert.match(source, /imageUrl: string/);
  assert.match(source, /pages: AppSurfacePageV1\[\]/);
  assert.match(source, /type: "surface\.manifest"/);
  assert.match(source, /type: "page\.open"/);
  assert.match(source, /type: "page\.changed"/);
  assert.match(source, /exactly one home page/);
});

test("SpaceMountain consumes published surface metadata without reading iframe DOM", async () => {
  const source = await read("apps/spacemountain/src/shell-ui.ts");
  assert.match(source, /isAppSurfaceMessageV1/);
  assert.match(source, /message\.type === "surface\.manifest"/);
  assert.match(source, /installProductBackdrop\(this\.options\.root/);
  assert.match(source, /data-spmt-surface-page/);
  assert.match(source, /type: "page\.open"/);
  assert.doesNotMatch(source, /contentDocument/);
});

test("shell viewport and fixed chrome derive geometry from the real header", async () => {
  const source = await read("apps/spacemountain/src/shell-ui.ts");
  assert.match(source, /headerBar\.getBoundingClientRect\(\)/);
  assert.match(source, /main\.style\.setProperty\("position", "fixed", "important"\)/);
  assert.match(source, /main\.style\.setProperty\("top", `\$\{Math\.ceil\(headerRect\.top\) \+ toggleSize \+ gap\}px`, "important"\)/);
  assert.match(source, /dock\.style\.setProperty\("top", `\$\{Math\.max\(8, Math\.ceil\(headerRect\.top\)\)\}px`, "important"\)/);
  assert.match(source, /root\.dataset\.spmtDock === "collapsed"[\s\S]*dock\.style\.setProperty\("bottom", "auto", "important"\)/);
  assert.match(source, /const toggleSize = 72/);
  assert.match(source, /header\.style\.setProperty\("left", `\$\{dockLeft \+ dockWidth \+ gap\}px`, "important"\)/);
  assert.match(source, /dock\.style\.setProperty\("width", `\$\{dockWidth\}px`, "important"\)/);
  assert.match(source, /const dockWidth = groupedDock && !mobile \? 184 : toggleSize/);
  assert.match(source, /const mainBottom = Math\.floor\(main\.getBoundingClientRect\(\)\.bottom\)/);
  assert.match(source, /orbit\.style\.setProperty\("width", `\$\{toggleSize\}px`, "important"\)/);
  assert.match(source, /orbit\.style\.setProperty\("height", `\$\{toggleSize\}px`, "important"\)/);
  assert.doesNotMatch(source, /data-spmt-dock="collapsed"\][\s\S]*\.spmt-shell-header-stack\{left:/);
  assert.match(source, /window\.visualViewport\?\.addEventListener\("resize", this\.geometryListener\)/);
  assert.match(source, /\.spmt-workspace-tray\{z-index:870!important\}/);
  assert.match(source, /\.spmt-rocket-dock\{z-index:860!important\}/);
  assert.match(source, /\.spmt-space-root \.spmt-space-main\{padding:0!important;overflow:hidden!important\}/);
  assert.match(source, /\.spmt-space-root\[data-spmt-view="home"\] \.spmt-hero\{width:100%!important;height:100%!important/);
  assert.match(source, /\.spmt-embedded-app-shell\{box-sizing:border-box!important;border:1px solid/);
  assert.match(source, /\.spmt-hero-logo-large\{width:min\(100%,760px\)!important;height:min\(58cqh,520px\)!important/);
});

test("generic product apps stay transparent in shell mode so the shell owns the one background", async () => {
  const source = await read("packages/app-foundation/src/surface-client.ts");
  const page = await read("packages/app-foundation/src/product-web.ts");
  assert.match(source, /productSurfaceManifest/);
  assert.match(source, /home: true/);
  assert.match(source, /document\.documentElement/);
  assert.match(source, /data-surface="shell"\]>\.spmt-product-backdrop\{display:none!important\}/);
  assert.match(source, /html\[data-spmt-surface-mode="shell"\][\s\S]*background:transparent!important/);
  assert.match(source, /html\.style\.setProperty\('background','transparent','important'\)/);
  assert.match(source, /body\.style\.setProperty\('background','transparent','important'\)/);
  assert.match(source, /function setMode\(mode\)\{html\.dataset\.spmtSurfaceMode=mode;if\(mode==='shell'\)/);
  assert.match(page, /\.owned\[data-surface="shell"\]>\.spmt-product-backdrop\{display:none\}/);
  assert.match(page, /\.owned\[data-surface="shell"\]\{background:transparent\}/);
  assert.match(source, /\.owned \.home\{height:100%!important;min-height:0!important;overflow:hidden!important\}/);
  assert.match(source, /\.owned \.app-page\{height:100%!important;min-height:0!important;overflow:auto!important/);
  assert.match(source, /data-spmt-surface-shortcut/);
  assert.match(source, /const pageSelector='\.home\[data-page\],\.app-page\[data-page\],\[data-hmo-view-panel\]'/);
  assert.doesNotMatch(source, /querySelectorAll\('\[data-page\],\[data-hmo-view-panel\]'\)/);
  assert.match(source, /scrollbar-width:thin/);
  assert.match(source, /::-webkit-scrollbar\{width:4px;height:4px\}/);
});

test("Green app-owned web surfaces publish their own scenes and pages", async () => {
  for (const path of [
    "apps/discord-stream-hub/src/web-server.ts",
    "apps/streamweaver/src/web-server.ts",
    "apps/mountainview/src/web-server.ts",
    "apps/companion/src/web-server.ts",
  ]) {
    const source = await read(path);
    assert.match(source, /productSurfaceManifest/);
    assert.match(source, /appSurfaceBrowserJs/);
    assert.match(source, /sceneUrl:/);
  }
});

test("HearMeOut stays transparent in shell mode and delegates Rooms navigation to real app controls", async () => {
  const surface = await read("apps/hearmeout/src/surface-client.ts");
  const web = await read("apps/hearmeout/src/web-server.ts");
  const webV3 = await read("apps/hearmeout/src/web-server-v3.ts");
  assert.match(surface, /hearmeout-background\.webp/);
  assert.match(surface, /id: "rooms"/);
  assert.match(surface, /data-hmo-open-rooms/);
  assert.match(surface, /document\.documentElement/);
  assert.match(surface, /data-surface="shell"\]>\.spmt-product-backdrop\{display:none!important\}/);
  assert.match(surface, /\.hmo-app\[data-surface="shell"\]\{background:transparent!important/);
  assert.match(surface, /html\.style\.setProperty\('background','transparent','important'\)/);
  assert.match(surface, /body\.style\.setProperty\('background','transparent','important'\)/);
  assert.match(surface, /function setMode\(mode\)\{html\.dataset\.spmtSurfaceMode=mode;if\(mode==='shell'\)/);
  assert.match(surface, /hmo-room-scroll[\s\S]*scrollbar-width:thin/);
  assert.match(surface, /\.hmo-home\{[^}]*border:1px solid var\(--spmt-border\)!important/);
  assert.match(surface, /\.hmo-mark img\{width:clamp\(180px,30vh,300px\)!important/);
  assert.match(surface, /\.hmo-home\[hidden\],\.hmo-rooms\[hidden\]\{display:none!important\}/);
  assert.ok(surface.includes('.hmo-app[data-hmo-view="rooms"] .hmo-home{display:none!important}'));
  assert.match(surface, /\.hmo-app\[data-hmo-view="rooms"\] \.hmo-rooms\{display:grid!important;[^}]*height:100%!important;[^}]*min-height:0!important;[^}]*overflow:hidden!important\}/);
  assert.match(surface, /grid-template-rows:auto minmax\(0,1fr\)!important/);
  assert.match(web, /HEARMEOUT_SURFACE_BROWSER_JS/);
  assert.match(webV3, /\.hmo-console-head\{[^}]*background:var\(--spmt-surface-depth-1\)/);
});

test("Nebula Arcade lets the shell own the background in shell mode", async () => {
  const source = await read("apps/nebula-arcade/src/nebula-theme-css.ts");
  assert.match(source, /data-surface="shell"\]>\.spmt-product-backdrop\{display:none\}/);
  assert.match(source, /data-surface="shell"\]\{[^}]*background:transparent\}/);
  assert.match(source, /nebula-hero-icon\{width:clamp\(180px,30vh,300px\)/);
  assert.match(source, /data-view="home"\] \.hero\{[^}]*border:1px solid var\(--nebula-border\)/);
});

test("Discord Stream Hub uses the canonical bordered logo-first home", async () => {
  const source = await read("apps/discord-stream-hub/src/web-server.ts");
  assert.match(source, /data-surface="shell"\] \.home\{[^}]*border:1px solid var\(--spmt-border\)/);
  assert.match(source, /\.mark img\{width:clamp\(180px,30vh,300px\)/);
  assert.match(source, /dsh-edit-dialog\{[^}]*background:var\(--spmt-surface-depth-1\);color:var\(--spmt-ink\)/);
});
