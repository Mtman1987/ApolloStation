import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { STREAMWEAVER_WEB_DESCRIPTOR } from "../apps/streamweaver/dist/web-server.js";
import { productSurfaceManifest, appSurfaceBrowserJs } from "../packages/app-foundation/dist/surface-client.js";
import { renderProductAppWebPage } from "../packages/app-foundation/dist/product-web.js";
import { assertAppSurfaceManifestV1 } from "../packages/contracts/dist/surface.js";

const read = (path) => readFile(new URL(`../${path}`, import.meta.url), "utf8");

// Slice 16 (condensation): like sections are stacked as scrolling sections
// of one page instead of separate destinations. MT's named grouping — bot
// voice, bot avatar, bot persona and bot image gen as ONE Bot & Persona
// page — plus the donor's own groupings for the live desk (Stream
// Operations + Media & Mixer) and connections (Accounts & Chat + Devices
// & OBS). 21 manifest pages become 15; all 20 sections and their live
// slots survive, and every old section id resolves to its condensed page.

const EXPECTED_PAGES = [
  ["home", "Home", "Dashboard", null],
  ["chatdesk", "Chat Desk", "Dashboard", null],
  ["streamops", "Stream Operations", "Dashboard", ["streamops", "media"]],
  ["integrations", "Accounts & Chat", "Connections", ["integrations", "devices"]],
  ["economy", "Points", "Community", null],
  ["games", "Games", "Community", null],
  ["assets", "Media Files", "Library", null],
  ["overlays", "Overlays", "Library", null],
  ["assistant", "Speech & Notes", "Library", null],
  ["commands", "My Commands", "Commands", null],
  ["builder", "Flow Builder", "Actions", null],
  ["community", "Community Flows", "Flows", null],
  ["activity", "Activity", "Flows", null],
  ["setup", "Setup Guide", "Setup & Use", null],
  ["persona", "Bot & Persona", "Setup & Use", ["persona", "research", "generation", "voice", "avatar-studio"]],
];

function buildManifest() {
  return productSurfaceManifest({
    appId: STREAMWEAVER_WEB_DESCRIPTOR.appId,
    sceneUrl: STREAMWEAVER_WEB_DESCRIPTOR.sceneUrl,
    sections: STREAMWEAVER_WEB_DESCRIPTOR.sections,
    homeGroup: STREAMWEAVER_WEB_DESCRIPTOR.homeNavigationGroup,
    pages: (STREAMWEAVER_WEB_DESCRIPTOR.pages ?? []).map((page) => ({
      id: page.id, label: page.label,
      ...(page.glyph ? { glyph: page.glyph } : {}),
      ...(page.navigationGroup ? { group: page.navigationGroup } : {}),
      sectionIds: page.sectionIds,
    })),
    shortcuts: [
      { id: "setup", label: "Continue Setup", pageId: "setup" },
      { id: "builder", label: "Build a Flow With AI", pageId: "builder" },
      { id: "voice", label: "Open Voice Commander", pageId: "persona", sectionId: "voice" },
      { id: "community", label: "Browse Community Flows", pageId: "community" },
    ],
  });
}

test("condensed manifest: 15 pages, member sections carried on their page", () => {
  const manifest = buildManifest();
  assert.equal(manifest.pages.length, 15, "21 pages condense to 15");
  assert.deepEqual(
    manifest.pages.map((page) => [page.id, page.label, page.group, page.sections ?? null]),
    EXPECTED_PAGES,
  );
  // The contract validator keeps the new fields (it rebuilds page objects).
  const validated = assertAppSurfaceManifestV1(JSON.parse(JSON.stringify(manifest)));
  assert.deepEqual(validated.pages.find((page) => page.id === "persona").sections,
    ["persona", "research", "generation", "voice", "avatar-studio"]);
  // The Voice Commander shortcut lands on the voice section of its page.
  assert.deepEqual(manifest.shortcuts.find((shortcut) => shortcut.id === "voice"),
    { id: "voice", label: "Open Voice Commander", pageId: "persona", sectionId: "voice" });
  assert.equal(manifest.shortcuts.length, 4, "all four Slice 5 shortcuts survive");
});

test("rendered page: condensed wrappers stack every section, all 20 live slots present once", () => {
  const html = renderProductAppWebPage(STREAMWEAVER_WEB_DESCRIPTOR);
  const pageIds = [...html.matchAll(/data-page="([^"]+)"/g)].map((match) => match[1]);
  assert.deepEqual(pageIds, ["home", ...EXPECTED_PAGES.slice(1).map((page) => page[0])],
    "one wrapper per manifest page, in order");
  const sectionIds = [...html.matchAll(/ data-section="([a-z][a-z0-9-]*)"/g)].map((match) => match[1]);
  assert.deepEqual(sectionIds, ["streamops", "media", "integrations", "devices",
    "persona", "research", "generation", "voice", "avatar-studio"],
    "condensed pages carry their member sections in declared order");
  const slots = [...html.matchAll(/ data-spmt-live-slot="([a-z][a-z0-9-]*)"/g)].map((match) => match[1]);
  assert.equal(slots.length, 20, "every section's live slot survives exactly once");
  assert.deepEqual([...slots].sort(), STREAMWEAVER_WEB_DESCRIPTOR.sections.map((section) => section.id).sort());
  // The Bot & Persona wrapper holds all five member sections.
  const persona = html.slice(html.indexOf('data-page="persona"'), html.indexOf('data-page="persona"') + 20000);
  for (const member of ["persona", "research", "generation", "voice", "avatar-studio"]) {
    assert.ok(persona.includes(`data-section="${member}"`), `persona page contains the ${member} section`);
    assert.ok(persona.includes(`data-spmt-live-slot="${member}"`), `persona page contains the ${member} live slot`);
  }
  // Standalone tabs are built from pages, not sections.
  const tabs = [...html.matchAll(/data-nav="([^"]+)"/g)].map((match) => match[1]);
  assert.deepEqual(tabs, EXPECTED_PAGES.map((page) => page[0]));
  assert.ok(!tabs.includes("media") && !tabs.includes("voice") && !tabs.includes("avatar-studio"),
    "absorbed sections no longer render as separate tabs");
});

test("old section addresses resolve to their page in every navigation road", async () => {
  const manifest = buildManifest();
  const surfaceJs = appSurfaceBrowserJs(manifest);
  assert.match(surfaceJs, /sectionPage\[pageId\]/, "surface client resolves section ids to pages");
  assert.match(surfaceJs, /scrollIntoView/, "surface client scrolls to the resolved section");
  assert.match(surfaceJs, /shortcut\.sectionId\|\|shortcut\.pageId/, "shortcuts land on their section");
  assert.match(surfaceJs, /data-section-label/, "page search indexes member sections by name");
  assert.match(surfaceJs, /openSection/, "page search opens the section inside its page");
  const html = renderProductAppWebPage(STREAMWEAVER_WEB_DESCRIPTOR);
  assert.match(html, /pageOf\[sectionId\]=group\.id/, "standalone page script resolves section ids");
  const client = await read("apps/streamweaver/src/web-client.ts");
  assert.match(client, /data-section/, "feature-client navigate() falls back to the section's page");
});

test("manifest builder and descriptor validation reject broken condensed pages", () => {
  const base = {
    appId: "fixture", sceneUrl: "https://example.invalid/scene",
    sections: [
      { id: "a", label: "A", navigationGroup: "G" },
      { id: "b", label: "B", navigationGroup: "G" },
    ],
  };
  assert.throws(() => productSurfaceManifest({ ...base, pages: [{ id: "p", label: "P", sectionIds: ["nope"] }] }), /unknown section/);
  assert.throws(() => productSurfaceManifest({ ...base, pages: [{ id: "a", label: "P", sectionIds: ["b"] }] }), /collides/);
  assert.throws(() => productSurfaceManifest({ ...base, pages: [
    { id: "p", label: "P", sectionIds: ["a"] }, { id: "q", label: "Q", sectionIds: ["a"] },
  ] }), /two pages/);
  const descriptor = {
    appId: "fixture", name: "Fixture", kicker: "K", tagline: "T", description: "D",
    sceneUrl: "https://example.invalid/scene",
    sections: [
      { id: "a", label: "A", title: "A", body: "a" },
      { id: "b", label: "B", title: "B", body: "b" },
    ],
    pages: [{ id: "p", label: "P", sectionIds: ["a", "missing"] }],
  };
  assert.throws(() => renderProductAppWebPage(descriptor), /Product app page section descriptor is invalid/);
  // A descriptor without pages renders exactly as before (one page per section).
  const { pages: _pages, ...plain } = { ...descriptor, pages: undefined };
  const html = renderProductAppWebPage(plain);
  assert.equal([...html.matchAll(/data-page="([^"]+)"/g)].length, 3, "home + one page per section");
  assert.ok(!html.includes('class="app-subsection"'), "no section blocks without condensed pages");
});
