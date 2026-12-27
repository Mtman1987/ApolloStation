import test from "node:test";
import assert from "node:assert/strict";
import { productSurfaceManifest } from "../packages/app-foundation/dist/surface-client.js";
import { renderProductAppWebPage } from "../packages/app-foundation/dist/product-web.js";
import { renderNebulaControlPage } from "../apps/nebula-arcade/dist/control-page.js";
import { renderNebulaArcadePage } from "../apps/nebula-arcade/dist/nebula-arcade-page.js";

// Slice 5 (B12): StreamWeaver's surfaces are re-homed under MT's eight
// consolidated homes. The manifest is the road the shell dock and the
// grouped subnav render from, so the homes are pinned here at that layer.
const HOMES = ["Dashboard", "Connections", "Community", "Library", "Commands", "Actions", "Flows", "Setup & Use"];
const SECTIONS = [
  ["chatdesk", "Chat Desk", "Dashboard"], ["streamops", "Stream Operations", "Dashboard"], ["media", "Media & Mixer", "Dashboard"],
  ["integrations", "Accounts & Chat", "Connections"], ["devices", "Devices & OBS", "Connections"],
  ["economy", "Points", "Community"], ["games", "Games", "Community"],
  ["assets", "Media Files", "Library"], ["generation", "Image & Video Studio", "Library"], ["avatar-studio", "Avatar Studio", "Library"],
  ["overlays", "Overlays", "Library"], ["research", "Research", "Library"], ["assistant", "Speech & Notes", "Library"],
  ["commands", "My Commands", "Commands"], ["voice", "Voice Commander", "Commands"],
  ["builder", "Flow Builder", "Actions"],
  ["community", "Community Flows", "Flows"], ["activity", "Activity", "Flows"],
  ["setup", "Setup Guide", "Setup & Use"], ["persona", "Bot & Persona", "Setup & Use"],
].map(([id, label, navigationGroup]) => ({ id, label, body: `${label} body`, glyph: "◇", navigationGroup }));

test("B12: the StreamWeaver manifest files all 21 pages under the 8 homes, in MT's order", () => {
  const manifest = productSurfaceManifest({ appId: "streamweaver", sceneUrl: "/scene.webp", sections: SECTIONS, homeGroup: "Dashboard" });
  assert.equal(manifest.pages.length, 21, "20 sections + the home page");
  assert.deepEqual([...new Set(manifest.pages.map((page) => page.group))], HOMES);
  const home = manifest.pages.find((page) => page.id === "home");
  assert.equal(home.group, "Dashboard", "the descriptor home page is filed under Dashboard");
  const avatar = manifest.pages.find((page) => page.id === "avatar-studio");
  assert.equal(avatar.label, "Avatar Studio");
  assert.equal(avatar.group, "Library", "Avatar Studio's first manifest entry is under Library");
  for (const page of manifest.pages) {
    assert.ok(!["Home", "Go Live", "Assistant", "On Screen", "Connect"].includes(page.group), `old group ${page.group} is gone`);
  }
});

test("B12: apps that do not pass a home group keep the Home default", () => {
  const manifest = productSurfaceManifest({ appId: "example", sceneUrl: "/scene.webp", sections: SECTIONS });
  assert.equal(manifest.pages.find((page) => page.id === "home").group, "Home");
  const ungrouped = productSurfaceManifest({ appId: "example", sceneUrl: "/scene.webp", sections: [{ id: "one", label: "One" }] });
  assert.equal(ungrouped.pages.find((page) => page.id === "home").group, undefined);
});

test("B12: the standalone page's Home tab joins its descriptor's home group", () => {
  const base = { appId: "streamweaver", name: "StreamWeaver", kicker: "K", tagline: "T", description: "D", sceneUrl: "/scene.webp", sections: SECTIONS.map(({ id, label, navigationGroup }) => ({ id, label, title: label, body: "B", navigationGroup })) };
  const grouped = renderProductAppWebPage({ ...base, homeNavigationGroup: "Dashboard" });
  assert.match(grouped, /data-nav-group="Dashboard"/);
  assert.doesNotMatch(grouped, /data-nav-group="Home"/);
  assert.match(grouped, /data-nav-group="Setup &amp; Use"/);
  const fallback = renderProductAppWebPage(base);
  assert.match(fallback, /data-nav-group="Home"/);
});

// B20: Nebula's surfaces carried up to three names for one view. The kept
// names are the ones the live pages' own navigation and headings already
// used; the document titles and the arcade page now agree with them.
test("B20: Nebula control page titles name the page its heading names", () => {
  assert.match(renderNebulaControlPage("art"), /<title>Nebula Arcade · Quackverse Art Studio<\/title>/);
  assert.match(renderNebulaControlPage("game", "bingo"), /<title>Nebula Arcade · Stream Bingo<\/title>/);
  assert.match(renderNebulaControlPage("game", "quackverse"), /<title>Nebula Arcade · Quackverse<\/title>/);
  assert.match(renderNebulaControlPage("stats"), /<title>Nebula Arcade · Scores<\/title>/);
  assert.match(renderNebulaControlPage("controls"), /<title>Nebula Arcade · Arcade Controls<\/title>/);
  assert.match(renderNebulaControlPage("mosaic"), /<title>Nebula Arcade · Mosaic Library<\/title>/);
});

test("B20: the arcade page calls the stats view Scores everywhere", () => {
  const options = { nonce: "n", tenantId: "t", channelId: "c", shellSurface: false };
  const stats = renderNebulaArcadePage({ ...options, view: "stats" });
  assert.match(stats, /<title>Nebula Arcade · Scores<\/title>/);
  assert.match(stats, /<span>SCORES<\/span>/);
  const home = renderNebulaArcadePage({ ...options, view: "home" });
  assert.match(home, /id="leaderboard-panel"[^>]*>Scores<\/a>/);
  assert.doesNotMatch(home + stats, /Arcade Stats|ARCADE STATS/);
});
