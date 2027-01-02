import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// Slice 19 of the Apollo UI global audit (MT repair order item 3, 2026-12-28):
// the header account and the home Account Overview card are restored from the
// legacy spacemountain.live front end, the visual spec under the front-end
// copy ruling (DIVERGENCES.md D7 and D12). The legacy header account button
// carries the photo avatar in an accent gradient ring with a presence dot,
// the display name, a LVL badge, and the "● SPMT | N XP" line; its dropdown
// holds the identity header, Open SPMT Account, SpaceMountain Settings, and
// Logout. Every entry rides the shell's existing roads: the shared
// data-account-menu toggle, data-nav navigation, and the one data-sign-out
// binding to onSignOut.

const base = readFileSync(new URL("../apps/spacemountain/src/shell-ui-base.ts", import.meta.url), "utf8");
const server = readFileSync(new URL("../apps/spacemountain-web/src/server.ts", import.meta.url), "utf8");

const headerAccount = base.slice(base.indexOf("  private headerAccount() {"), base.indexOf("  private header() {"));
const header = base.slice(base.indexOf("  private header() {"), base.indexOf("  private dock() {"));
const dock = base.slice(base.indexOf("  private dock() {"), base.indexOf("  private body() {"));
const home = base.slice(base.indexOf("  private accountOverviewCard() {"), base.indexOf("  private shipyard()"));

test("the header account button carries the legacy identity composition (D7)", () => {
  assert.match(headerAccount, /class="spmt-header-account-button" data-account-menu/);
  assert.match(headerAccount, /aria-controls="spmt-header-account-menu"/);
  // His photo asset, not the initials span the dock pod descendant still uses.
  assert.match(headerAccount, /<img src="\/assets\/product\/astronaut-avatar\.jpg"/);
  assert.match(headerAccount, /spmt-header-avatar/);
  assert.match(headerAccount, /spmt-level-badge">LVL /);
  // The legacy meta line: emerald presence dot, SPMT, then the XP balance.
  assert.match(headerAccount, /spmt-header-account-meta/);
  assert.match(headerAccount, /SPMT<\/em>/);
  assert.match(headerAccount, /\$\{xp\} XP/);
  // The level follows the legacy component's own read: the session record's
  // level when the profile carries one, else 1 (CosmicHeader's fallback).
  assert.match(headerAccount, /recordNumber\(this\.snapshot\.session, "level"\) \?\? 1/);
});

test("the header dropdown holds the legacy entries in the legacy order (D7)", () => {
  const menu = headerAccount.slice(headerAccount.indexOf("spmt-header-account-menu"));
  assert.match(menu, /id="spmt-header-account-menu" role="menu"/);
  assert.match(menu, /spmt-header-account-menu-head/);
  assert.match(menu, /@spmt\.live/);
  const open = menu.indexOf("Open SPMT Account");
  const settings = menu.indexOf("SpaceMountain Settings");
  const logout = menu.indexOf("Logout");
  assert.ok(open > -1 && settings > open && logout > settings, "identity head, Open SPMT Account, SpaceMountain Settings, Logout");
  // Slice 21 brought the account road home: Open SPMT Account rides the
  // shell's internal account view, never the retired off-system spmt.live
  // deployment. The donor header's external link is superseded here.
  assert.match(menu, /role="menuitem" data-account-open>Open SPMT Account<\/button>/);
  assert.doesNotMatch(base, /href="https:\/\/spmt\.live\/"/);
  // SpaceMountain Settings rides the existing data-nav road.
  assert.match(menu, /data-nav="settings">SpaceMountain Settings/);
  // Logout is the one sign-out in the shell, styled as the legacy's red item
  // and wired to the existing onSignOut binding.
  assert.match(menu, /class="spmt-logout" data-sign-out>Logout/);
  assert.match(base, /\.spmt-header-account-menu \.spmt-logout\{color:#fca5a5\}/);
});

test("signed out, the header shows the shell's existing sign-in entry in the same place", () => {
  assert.match(headerAccount, /class="spmt-header-signin" href="\/">Sign In with SPMT<\/a>/);
  // The header renders the account block inside the cosmic header, after the
  // header actions, and the dropdown as a sibling in the header stack where
  // the cosmic header's overflow cannot clip it.
  assert.ok(header.indexOf("this.headerAccount()") > header.indexOf("spmt-header-actions"));
  assert.ok(header.indexOf("this.headerAccountMenu()") > header.indexOf("${liveTray}"));
});

test("both account menus share the one toggle binding through aria-controls", () => {
  assert.match(dock, /aria-controls="spmt-dock-account-menu"/);
  assert.match(dock, /id="spmt-dock-account-menu"/);
  assert.match(base, /querySelectorAll<HTMLElement>\("\[data-account-menu\]"\)\.forEach/);
  assert.match(base, /CSS\.escape\(controls\)/);
  // Opening one menu closes the other.
  assert.match(base, /"\.spmt-dock-profile-menu, \.spmt-header-account-menu"/);
  assert.match(base, /querySelectorAll<HTMLElement>\("\[data-account-open\]"\)\.forEach/);
  assert.match(base, /querySelectorAll<HTMLButtonElement>\("\[data-sign-out\]"\)\.forEach/);
});

test("the phone suppression of the account menus is gone", () => {
  assert.doesNotMatch(base, /\.spmt-rocket-dock>\.spmt-dock-profile,\.spmt-rocket-dock \.spmt-dock-account-menu,\.spmt-dock-profile-menu\{display:none\}/);
  assert.doesNotMatch(base, /\.spmt-dock-profile-menu\{display:none\}/);
  // The dock menu still hides only through its hidden attribute.
  assert.match(base, /\.spmt-dock-profile-menu\[hidden\]\{display:none\}/);
  assert.match(base, /\.spmt-header-account-menu\[hidden\]\{display:none\}/);
});

test("home carries the Account Overview card beside the hero (D12)", () => {
  assert.match(home, /spmt-home-layout/);
  assert.ok(home.indexOf("spmt-hero") > -1 && home.indexOf("spmt-hero") < home.indexOf("this.accountOverviewCard()"));
  assert.match(home, /class="spmt-home-rail"/);
  assert.match(home, /spmt-account-overview-kicker">Account Overview/);
  assert.match(home, /<img src="\/assets\/product\/astronaut-avatar\.jpg"/);
  // The verify star rides the avatar, as in the legacy card.
  assert.match(home, /spmt-account-overview-avatar/);
  // View Profile rides the existing account-view road.
  assert.match(home, /data-account-open>View Profile<\/button>/);
  // Signed out, the card shows the legacy guest line and the sign-in road.
  assert.match(home, /Sign in with SPMT/);
  assert.match(home, /spmt-account-overview-action" href="\/">Sign In with SPMT<\/a>/);
  // The layout: a 280px rail beside the hero on wide screens; on phone the
  // rail takes the first row so the card is never clipped by the fixed
  // home box.
  assert.match(base, /\.spmt-home-layout\{display:grid;grid-template-columns:minmax\(0,1fr\) 280px/);
  assert.match(base, /\.spmt-home-rail\{grid-row:1\}/);
});

test("the avatar asset is served on the product asset road", () => {
  assert.match(server, /\["\/assets\/product\/astronaut-avatar\.jpg", \{ file: resolve\(REPOSITORY_ROOT, "apps\/spacemountain-web\/assets\/astronaut-avatar\.jpg"\), type: "image\/jpeg" \}\]/);
});
