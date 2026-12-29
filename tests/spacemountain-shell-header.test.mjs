import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// Slice 2 of the Apollo UI global audit (INVENTORY.md B1 shell half, B6, B7,
// B8, B9, B14, B16, B17): one header with no account controls, one logo site,
// account identity only in the dock account menu, one XP render, a title
// that follows the current view/app, tied Home counts, and a Shipyard that
// lists Commlink without duplicate app cards.

const base = readFileSync(new URL("../apps/spacemountain/src/shell-ui-base.ts", import.meta.url), "utf8");
const wrapper = readFileSync(new URL("../apps/spacemountain/src/shell-ui.ts", import.meta.url), "utf8");
const page = readFileSync(new URL("../apps/spacemountain-web/src/page.ts", import.meta.url), "utf8");

const header = base.slice(base.indexOf("  private header() {"), base.indexOf("  private dock() {"));
const dock = base.slice(base.indexOf("  private dock() {"), base.indexOf("  private body() {"));

test("the shell header carries no account controls (B8)", () => {
  assert.doesNotMatch(header, /spmt-account-summary|spmt-account-link|data-sign-out|data-account-menu/);
  assert.doesNotMatch(base, /spmt-account-summary/);
  // Sign out exists exactly twice in the file: the dock menu item and its
  // one click binding. No bare header sign-out remains.
  assert.equal(base.split("data-sign-out").length - 1, 2);
});

test("account identity lives only in the dock account menu, donor S5 shape (B8)", () => {
  assert.match(dock, /class="spmt-dock-profile" data-account-menu/);
  assert.match(dock, /class="spmt-dock-profile-menu" role="menu"/);
  const menu = dock.slice(dock.indexOf("spmt-dock-profile-menu"));
  // Label block first, then Profile, SPMT Account, and Sign out inside the menu.
  assert.match(menu, /spmt-dock-profile-menu-head/);
  assert.ok(menu.indexOf('data-account-open') > -1 && menu.indexOf('data-account-open') < menu.indexOf('data-sign-out'));
  assert.match(menu, /spmt-account-link/);
  assert.match(base, /\[data-account-menu\]/);
});

test("XP renders exactly once, inside the dock account block (B9)", () => {
  assert.equal(base.split('toLocaleString()} XP').length - 1, 1);
  assert.match(dock, /spmt-dock-profile-xp/);
  assert.doesNotMatch(header, /XP/);
});

test("one logo site: the header brand carries MT's own artwork; the home hero carries his main artwork (B6, D5)", () => {
  // Superseded in Slice 20 under MT's 2026-12-27 front-end copy ruling: the
  // header brand is his original space-logo-header.png (not a per-theme
  // generated variant, and never theme-swapped), and the home hero carries
  // his space-logo-main.png. The themed "spmt" logo kind no longer renders
  // anywhere in the shell base.
  assert.equal(base.split('data-theme-logo="spmt"').length - 1, 0);
  assert.match(header, /<img src="\/assets\/product\/space-logo-header\.png" alt="">/);
  const home = base.slice(base.indexOf("  private home() {"), base.indexOf("  private shipyard()"));
  assert.match(home, /<img class="spmt-hero-logo-large" src="\/assets\/product\/space-logo-main\.png" alt="">/);
  assert.doesNotMatch(base, /data-theme-logo="hero-secondary"/);
  const coreNavIcon = base.slice(base.indexOf("function coreNavIcon"), base.indexOf("function themedHeaderIcon"));
  assert.doesNotMatch(coreNavIcon, /data-theme-logo/);
});

test("gate and auth logos keep the themed logo road; the shell syncs them to the active theme (B7, disposition in Slice 20)", () => {
  assert.match(page, /class="auth-product-logo" data-theme-logo="spmt"/);
  assert.match(page, /class="gate-logo" data-theme-logo="spmt"/);
  // The shell render syncs every themed logo in the document to the active theme.
  assert.match(base, /document\.querySelectorAll<HTMLImageElement>\("img\[data-theme-logo\]"\)/);
});

test("wordmark type follows the legacy spec: system sans, black weight, tracked, gradient .LIVE (D16); page titles keep Space Grotesk", () => {
  // Superseded in Slice 20: DIVERGENCES D16 — the legacy wordmark is the
  // system sans at weight 900 with 0.16em tracking and ".LIVE" as a
  // red-to-amber gradient span, not Space Grotesk in a flat accent.
  assert.match(base, /\.spmt-brand strong\{font-family:Inter,ui-sans-serif,system-ui,sans-serif;font-size:14px;letter-spacing:\.16em;text-transform:uppercase\}/);
  assert.match(base, /\.spmt-brand em\{font-style:normal;background:linear-gradient\(90deg,#ef4444,#f59e0b\);-webkit-background-clip:text;background-clip:text;color:transparent\}/);
  assert.match(base, /\.spmt-page-title h1\{font-family:"Space Grotesk",Inter/);
});

test("the page.ts polish layer no longer re-specifies the shell header (B1 shell half)", () => {
  assert.doesNotMatch(page, /\.spmt-cosmic-header\{min-height:54px/);
  assert.doesNotMatch(page, /\.spmt-shell-header-stack\{position:fixed!important;top:7px/);
  assert.doesNotMatch(page, /\.spmt-brand strong\{display:none!important\}/);
});

test("document title follows the current shell view or app (B14)", () => {
  assert.match(page, /<title>Home · SpaceMountain<\/title>/);
  assert.doesNotMatch(page, /<title>SPMT Account/);
  assert.match(base, /document\.title = `\$\{appTitle \?\? viewTitles\[this\.view\]\}/);
  assert.match(base, /apps: "Shipyard"/);
  assert.match(wrapper, /document\.title = `\$\{surfacePage\.label\}/);
});

test("Home counts are tied to the one installed app set (B16)", () => {
  const home = base.slice(base.indexOf("  private home() {"), base.indexOf("  private shipyard()"));
  assert.match(home, /const installedIds = new Set\(installed\.map\(\(app\) => app\.appId\)\)/);
  assert.match(home, /installedIds\.has\(appId\)/);
  assert.doesNotMatch(home, /isListedApplication\(\{ appId:/);
});

test("Shipyard lists Commlink through its special-case card and dedups by appId (B17)", () => {
  const shipyard = base.slice(base.indexOf("  private shipyard()"), base.indexOf("  private downloads()"));
  assert.match(shipyard, /seenAppIds/);
  assert.match(shipyard, /apps\.push\(this\.commlinkCard\(\)\)/);
});
