import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// Slice 13 of the Apollo UI audit (MT's 2026-12-27 screenshot ruling,
// item 2): the universal workspace bar is a footer the app makes room
// for — callable from the header workspace control in every shell view
// and dismissable — not an overlay that deadens the page under it.
// (a) The geometry layer now clears main's bottom edge by the tray's
//     occupied height whenever the bar is open, in every view.
// (b) The geometry layer hears about tray state changes directly (the
//     base shell flips the tray's class/hidden state inside
//     syncWorkspaceTray, which no render or resize follows), and the
//     bar's state is never reset by navigation: it lives in the base
//     shell's fields, outside every view's render path.

const shellUi = readFileSync(new URL("../apps/spacemountain/src/shell-ui.ts", import.meta.url), "utf8");
const base = readFileSync(new URL("../apps/spacemountain/src/shell-ui-base.ts", import.meta.url), "utf8");

const geometry = shellUi.slice(shellUi.indexOf("  private applyShellGeometry() {"), shellUi.indexOf("  private observe() {"));

test("open workspace bar clears main's bottom edge by its occupied height (slice 13a)", () => {
  // The clearance is read from the tray's own box: the frames window's top
  // when expanded, the footer strip's top otherwise.
  assert.match(geometry, /let trayClearance = 0;/);
  assert.match(geometry, /tray\.classList\.contains\("expanded"\)/);
  assert.match(geometry, /frames\.getBoundingClientRect\(\)/);
  assert.match(geometry, /footer\?\.getBoundingClientRect\(\)\.top/);
  assert.match(geometry, /Math\.ceil\(window\.innerHeight - trayTop\) \+ gap/);
  // Main's bottom edge is the larger of the shell edge and the clearance —
  // the app shrinks to make room instead of running underneath the bar.
  assert.match(geometry, /main\.style\.setProperty\("bottom", `\$\{Math\.max\(edge, trayClearance\)\}px`, "important"\)/);
  // A closed (hidden) tray and the in-popout tray reserve nothing.
  assert.match(geometry, /if \(!tray\.hidden && !tray\.classList\.contains\("spmt-in-popout"\)\)/);
  assert.match(geometry, /root\.dataset\.workspaceSurface !== "popout"/);
});

test("geometry re-runs on tray state changes in every view (slice 13b)", () => {
  assert.match(shellUi, /private observeWorkspaceTray\(tray: HTMLElement\)/);
  assert.match(shellUi, /new MutationObserver\(\(\) => this\.applyShellGeometry\(\)\)/);
  assert.match(shellUi, /this\.trayObserver\.observe\(tray, \{ attributes: true, attributeFilter: \["class", "hidden"\] \}\)/);
  // The geometry pass itself (re)attaches the watch whenever it meets the tray.
  assert.match(geometry, /this\.observeWorkspaceTray\(tray\)/);
  // And destroy() tears the watch down with the rest of the shell.
  assert.match(shellUi, /this\.trayObserver\?\.disconnect\(\)/);
});

test("the workspace control stays on the shared render road, not a view body (slice 13b)", () => {
  // One binding, in render(), which every view and the app view share.
  assert.match(base, /root\.querySelector<HTMLElement>\("\[data-workspace-toggle\]"\)\?\.addEventListener\("click", \(\) => this\.toggleWorkspaceTray\(\)\)/);
  const body = base.slice(base.indexOf("  private body() {"), base.indexOf("  private home() {"));
  assert.doesNotMatch(body, /data-workspace-toggle/);
  // Exactly one tray node road: created once in render, appended to root.
  assert.match(base, /if \(!this\.workspaceTray\) \{ this\.workspaceTray = this\.createWorkspaceTray\(\); root\.append\(this\.workspaceTray\); \}/);
});

test("tray state survives view switches — navigation never resets it (slice 13b)", () => {
  const navigate = base.slice(base.indexOf("  navigate(view: SpaceMountainViewV1) {"), base.indexOf("  openAppId(appId: string)"));
  assert.doesNotMatch(navigate, /workspaceOpen|workspaceTray/);
  const openApp = base.slice(base.indexOf("  private openApp(app: SpaceMountainAppCardV1) {"), base.indexOf("  private render() {"));
  assert.doesNotMatch(openApp, /workspaceOpen = false|workspaceTray = undefined/);
  const update = base.slice(base.indexOf("  update(snapshot: SpaceMountainShellSnapshotV1) {"), base.indexOf("  updateEvents("));
  assert.doesNotMatch(update, /workspaceOpen = false|workspaceTray = undefined/);
  // The only roads that close the bar are MT's own controls: the header
  // toggle and the tray's Close button.
  assert.match(base, /private toggleWorkspaceTray\(\) \{ this\.workspaceOpen = !this\.workspaceOpen;/);
});

test("the bar's contents, slots, and controls are unchanged (slice 13)", () => {
  const tray = base.slice(base.indexOf("  private createWorkspaceTray() {"), base.indexOf("  private toggleWorkspaceTray() {"));
  assert.match(tray, /<footer aria-label="Workspace bar">/);
  assert.match(tray, /data-workspace-panel-toggle/);
  assert.match(tray, /<nav aria-label="Persistent app slots">/);
  assert.match(tray, /data-workspace-minimize/);
  assert.match(tray, /data-workspace-maximize/);
  assert.match(tray, /data-workspace-popout/);
  assert.match(tray, /data-workspace-close/);
  // The popout road (Slice 3) still moves the live tray node and returns it.
  assert.match(base, /adoptNode\(tray\)/);
  assert.match(base, /returnWorkspaceTray/);
});
