import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// Slice 3 of the Apollo UI global audit (INVENTORY.md B2, B3, B15 tray
// layer): the workspace tray is the shell's one footer (the workspace bar),
// the vestigial dock-footer CSS is gone from every layer, and the shell's
// own pop-out buttons share one road that moves the live tray into a popup
// window under one window name, with its window controls intact.

const base = readFileSync(new URL("../apps/spacemountain/src/shell-ui-base.ts", import.meta.url), "utf8");
const polished = readFileSync(new URL("../apps/spacemountain/src/product-shell-css.ts", import.meta.url), "utf8");
const page = readFileSync(new URL("../apps/spacemountain-web/src/page.ts", import.meta.url), "utf8");

const tray = base.slice(base.indexOf("  private createWorkspaceTray() {"), base.indexOf("  private toggleWorkspaceTray() {"));

test("the tray is the one workspace bar, named as such (B2, B15)", () => {
  assert.match(tray, /tray\.setAttribute\("aria-label", "Workspace bar"\)/);
  assert.match(tray, /<footer aria-label="Workspace bar">/);
  // The bar's parts: Workspace launcher, the 3 persistent slots, and the
  // window controls. Its slot nav is a frame switcher, not page navigation.
  assert.match(tray, /data-workspace-panel-toggle/);
  assert.match(tray, /<nav aria-label="Persistent app slots">/);
  assert.match(tray, /data-workspace-minimize/);
  assert.match(tray, /data-workspace-maximize/);
  assert.match(tray, /data-workspace-popout/);
  assert.match(tray, /data-workspace-close/);
  // Exactly one footer element exists in the tray: the workspace bar itself.
  assert.equal(tray.split("<footer").length - 1, 1);
});

test("vestigial dock-footer CSS is removed from every shell layer (B2)", () => {
  // The dock markup emits no <footer> (its account block is the Slice 2
  // profile menu), so every .spmt-rocket-dock footer rule was dead weight
  // blurring what "footer" means in the shell.
  assert.doesNotMatch(base, /\.spmt-rocket-dock footer/);
  assert.doesNotMatch(polished, /\.spmt-rocket-dock footer/);
  assert.doesNotMatch(page, /\.spmt-rocket-dock footer/);
});

test("both shell pop-out buttons use the one move-the-frame road (B3)", () => {
  assert.match(base, /this\.openWorkspacePopout\("commlink"\)/);
  assert.match(base, /this\.openWorkspacePopout\(\)/);
  assert.match(base, /private openWorkspacePopout\(/);
  // The live tray node itself moves into the popup; the shell never reloads.
  assert.match(base, /adoptNode\(tray\)/);
  assert.match(base, /spmt-in-popout/);
  assert.match(base, /returnWorkspaceTray/);
  // The old query-string roads are gone from the shell's own buttons.
  assert.doesNotMatch(base, /surface=workspace-popout&tool=commlink/);
  assert.doesNotMatch(base, /surface: "workspace-popout"/);
});

test("one window name for the workspace popout (B3)", () => {
  assert.equal(base.split('"spmt-workspace"').length - 1, 1);
  assert.match(base, /window\.open\("", "spmt-workspace", "popup,width=1440,height=920"\)/);
  assert.doesNotMatch(base, /"spmt-commlink"/);
});

test("no popout hides its own window controls (B3)", () => {
  assert.doesNotMatch(base, /\[data-workspace-surface="popout"\] \[data-workspace-close\],\[data-workspace-surface="popout"\] \[data-workspace-minimize\]\{display:none\}/);
  // In the moved-tray popup, Close brings the tray home and closes the window.
  assert.match(base, /if \(this\.workspacePopoutWindow\) \{ this\.returnWorkspaceTray\(true\); return; \}/);
  // In the published-surface boot mode, Close closes that window outright.
  assert.match(base, /if \(this\.workspacePopout\) \{ window\.close\(\); return; \}/);
});

test("the published workspace-popout surface path stays a boot mode (B3)", () => {
  // Companion's worktray panel and the product pages' workspace menu link to
  // /?surface=workspace-popout (pinned by workspace-consolidation tests);
  // that contract is a boot mode of the shell, not one of its own buttons.
  assert.match(base, /get\("surface"\) === "workspace-popout"/);
  assert.match(base, /this\.workspacePopout \? "popout"/);
});
