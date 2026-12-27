import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { appSurfaceBrowserJs, productSurfaceManifest } from "../packages/app-foundation/dist/surface-client.js";

const read = (path) => readFile(new URL(`../${path}`, import.meta.url), "utf8");

// UI audit slice 4 (guest chrome): B1 guest half, B15 guest subnav layer,
// B18 duplicate Home/Settings, Commlink containment, Stellar fragments,
// HearMeOut corrupted stylesheet span.

const DSH_SECTIONS = [
  { id: "shoutouts", label: "Live & Shoutouts" },
  { id: "calendar", label: "Calendar" },
  { id: "applications", label: "Applications" },
  { id: "members", label: "Members" },
  { id: "points", label: "Points" },
  { id: "settings", label: "Settings" },
];
const DSH_SHORTCUTS = [
  { id: "calendar", label: "Open Calendar", pageId: "calendar" },
  { id: "applications", label: "Post Application Embed", pageId: "applications" },
  { id: "settings", label: "Discord Settings", pageId: "settings" },
];

test("B18: DSH manifest carries exactly one Home and one Settings entry", () => {
  const manifest = productSurfaceManifest({
    appId: "discord-stream-hub",
    sceneUrl: "/assets/product/discord-stream-hub-background.webp",
    sections: DSH_SECTIONS,
    shortcuts: DSH_SHORTCUTS,
  });
  assert.equal(manifest.pages.filter((page) => page.id === "home").length, 1);
  assert.equal(manifest.pages.filter((page) => page.home).length, 1);
  assert.equal(manifest.pages.filter((page) => page.id === "settings").length, 1);
  const labels = (manifest.shortcuts ?? []).map((shortcut) => shortcut.label);
  assert.ok(labels.includes("Open Calendar"), "action shortcuts are kept");
  assert.ok(labels.includes("Post Application Embed"), "action shortcuts are kept");
  assert.ok(!labels.includes("Discord Settings"), "the app-name-prefixed restatement of the Settings page is dropped");
});

test("B18: a descriptor with its own home section keeps exactly that one Home", () => {
  const manifest = productSurfaceManifest({
    appId: "example-app",
    sceneUrl: "/assets/product/example-background.webp",
    sections: [
      { id: "home", label: "Home" },
      { id: "settings", label: "Settings" },
    ],
  });
  assert.equal(manifest.pages.filter((page) => page.id === "home").length, 1);
  assert.equal(manifest.pages.filter((page) => page.home).length, 1);
  assert.equal(manifest.pages.length, 2);
});

test("B18: exact-label home-action shortcuts (MountainView/Companion pattern) are kept", () => {
  const manifest = productSurfaceManifest({
    appId: "mountainview",
    sceneUrl: "/assets/product/mountainview-background.webp",
    sections: [
      { id: "devices", label: "Devices" },
      { id: "scan", label: "Scan QR" },
    ],
    shortcuts: [
      { id: "devices", label: "Devices", pageId: "devices" },
      { id: "scan", label: "Scan QR", pageId: "scan" },
    ],
  });
  assert.deepEqual((manifest.shortcuts ?? []).map((shortcut) => shortcut.label), ["Devices", "Scan QR"]);
});

test("B1: framed guests hide their own identity chrome at the shared surface road", () => {
  const manifest = productSurfaceManifest({
    appId: "discord-stream-hub",
    sceneUrl: "/assets/product/discord-stream-hub-background.webp",
    sections: DSH_SECTIONS,
    shortcuts: DSH_SHORTCUTS,
  });
  const js = appSurfaceBrowserJs(manifest);
  assert.match(js, /\.owned\[data-surface="shell"\] \.hero \.mark\{display:none!important\}/);
  assert.match(js, /\.owned\[data-surface="shell"\] \.hero>footer\{display:none!important\}/);
  assert.match(js, /\.owned\[data-surface="shell"\] \.app-page>header\{display:none!important\}/);
  // Standalone mode is untouched: the hiding rules are shell-scoped only.
  assert.doesNotMatch(js, /\.owned \.hero \.mark\{display:none/);
});

test("Slice 12: no app-level bottom navigation — the grouped subnav pill is removed, page search stays (MT ruling)", () => {
  const manifest = productSurfaceManifest({
    appId: "streamweaver",
    sceneUrl: "/assets/product/streamweaver-background.webp",
    sections: [
      { id: "a", label: "A", navigationGroup: "One" },
      { id: "b", label: "B", navigationGroup: "Two" },
    ],
  });
  const js = appSurfaceBrowserJs(manifest);
  // MT ruling (2026-12-27, slice 12): any app-level bottom navigation bar
  // counts as a second footer beside the shell's universal workspace bar,
  // and section navigation belongs to the shell's sidebar/dock alone. The
  // grouped subnav pill — markup, CSS, group heading, section buttons, and
  // the space reservation slice 4 once added for its bar form — is gone
  // entirely, in shell mode and standalone alike.
  assert.doesNotMatch(js, /spmt-subnav/);
  assert.doesNotMatch(js, /Section navigation/);
  assert.doesNotMatch(js, /main\{padding-bottom:72px!important\}/);
  // The Cmd/Ctrl-K page search the pill carried is preserved on its own
  // road: the overlay renders only while invoked and is not nav chrome.
  assert.match(js, /spmt-page-search/);
  assert.match(js, /event\.key\.toLowerCase\(\)==='k'/);
  assert.match(js, /metaKey\|\|event\.ctrlKey/);
});

test("Stellar fragments: renderer apps get document scroll in the app view", async () => {
  const source = await read("apps/spacemountain/src/shell-ui.ts");
  assert.match(source, /root\.dataset\.spmtView === "app" && main\.querySelector\("\[data-shell-app-frame\]"\)/);
  assert.match(source, /root\.dataset\.spmtView === "app" \|\| root\.dataset\.spmtView === "account"/);
});

test("Commlink contains its own overflow inside the app view", async () => {
  const source = await read("apps/spacemountain/src/shell-ui-base.ts");
  assert.match(source, /\.cosmo-page\{position:relative;height:100%;max-height:100%;overflow:hidden;/);
});

test("HearMeOut stylesheet: the corrupted span is restored and the button base rule exists", async () => {
  const source = await read("apps/hearmeout/src/web-server-v3.ts");
  assert.doesNotMatch(source, /tokens truncated/);
  assert.match(source, /\.hmo-button\{border:1px solid var\(--spmt-border\);border-radius:14px;background:var\(--spmt-surface-depth-3\);color:var\(--spmt-ink\)/);
  assert.match(source, /\.hmo-button\.primary\{background:color-mix\(in srgb,var\(--spmt-accent\) 28%,var\(--spmt-surface-depth-2\)\)\}/);
  assert.match(source, /\.hmo-feature-strip,\.hmo-hero-actions\{display:flex;flex-wrap:wrap;gap:10px;align-items:center\}/);
  assert.match(source, /\.hmo-empty\{padding:24px;border:1px dashed var\(--spmt-border\)/);
});

test("Slice 8 (one footer): product pages render no workspace footer of their own", async () => {
  const source = await read("packages/app-foundation/src/product-web.ts");
  // The per-app <aside class="spmt-overlay-footer"> — a fixed bottom "Workspace"
  // pill duplicating the shell's universal workspace bar — is gone from the
  // shared renderer, so no product app renders a footer of its own in any mode.
  assert.doesNotMatch(source, /spmt-overlay-footer/);
  assert.doesNotMatch(source, /data-spmt-workspace-menu/);
  // Slice 14 (MT ruling, later 2026-12-27): the personal overlay is SHELVED —
  // default off and completely inert — so product pages render no overlay
  // iframe either. The simulation-rooms event road stays.
  assert.doesNotMatch(source, /data-spmt-personal-overlay/);
  assert.match(source, /spmt:open-simulation-rooms/);
});
