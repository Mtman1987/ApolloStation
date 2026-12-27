import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const read = (path) => readFile(new URL(`../${path}`, import.meta.url), "utf8");

// Slice 5 consolidation filed the descriptor's sections under MT's eight
// homes, in his order. Slice 16 (condensation) then stacked like sections
// as scrolling sections of one page: the array now keeps each condensed
// page's members contiguous in that page's home run, and the sections the
// Bot & Persona page absorbs (research, generation, voice, avatar-studio)
// are declared under Setup & Use, the home that page renders in. All 20
// sections remain; the manifest carries 15 pages (see
// streamweaver-condensation.test.mjs).
test("StreamWeaver descriptor: 20 sections in 8 contiguous homes, condensed blocks contiguous", async () => {
  const source = await read("apps/streamweaver/src/web-server.ts");
  const sections = source.split("\n")
    .filter((line) => line.includes("appOwnedData") && /id:\s*"/.test(line) && /label:\s*"/.test(line))
    .map((line) => ({
      id: line.match(/id:\s*"([^"]+)"/)[1],
      label: line.match(/label:\s*"([^"]+)"/)[1],
      glyph: line.match(/glyph:\s*"([^"]*)"/)?.[1],
      group: line.match(/navigationGroup:\s*"([^"]*)"/)?.[1],
    }));
  assert.equal(sections.length, 20, "20 sections, condensed into 15 manifest pages");
  assert.deepEqual(sections.map((section) => section.id), [
    "chatdesk", "streamops", "media",
    "integrations", "devices",
    "economy", "games",
    "assets", "overlays", "assistant",
    "commands",
    "builder",
    "community", "activity",
    "setup", "persona", "research", "generation", "voice", "avatar-studio",
  ]);
  assert.deepEqual([...new Set(sections.map((section) => section.group))],
    ["Dashboard", "Connections", "Community", "Library", "Commands", "Actions", "Flows", "Setup & Use"]);
  // Contiguous: each home appears in exactly one run.
  const runs = sections.filter((section, index) => section.group !== sections[index - 1]?.group);
  assert.equal(runs.length, 8);
  assert.equal(new Set(sections.map((section) => section.glyph)).size, 20, "glyphs are unique");
  assert.equal(sections.find((section) => section.id === "integrations").group, "Connections",
    "Accounts & Chat lives under Connections for bot OAuth");
  // Slice 16: Avatar Studio is a section of the Bot & Persona page, which
  // renders under Setup & Use (Slice 5 filed it under Library as its own
  // page; the condensation is MT's named bot-pages grouping).
  assert.equal(sections.find((section) => section.id === "avatar-studio").group, "Setup & Use",
    "Avatar Studio renders inside the Bot & Persona page under Setup & Use");
  assert.equal(sections.find((section) => section.id === "avatar-studio").label, "Avatar Studio");
  assert.equal(sections.find((section) => section.id === "builder").group, "Actions",
    "Flow Builder is the Actions home");
  assert.match(source, /homeNavigationGroup: "Dashboard"/,
    "the descriptor's home page is filed under Dashboard");
});

test("surface contract and manifest carry the navigation group through", async () => {
  const contract = await read("packages/contracts/src/surface.ts");
  assert.match(contract, /group\?: string/);
  assert.match(contract, /text\(page\.group, "page\.group", 40\)/);
  const client = await read("packages/app-foundation/src/surface-client.ts");
  assert.match(client, /navigationGroup \? \{ group: section\.navigationGroup \}/);
  // The synthesized home page's group comes from the manifest's homeGroup
  // input, defaulting to "Home" for apps that do not consolidate their home.
  assert.match(client, /homeGroup \?\? "Home"/);
  assert.match(client, /spmt-page-search/);
  assert.match(client, /metaKey\|\|event\.ctrlKey/);
  // Avatar Studio no longer needs the former grouped subnav's hard-coded link: it
  // is a real manifest page now (see the descriptor test above).
  assert.doesNotMatch(client, /group==='On Screen'/);
});

test("standalone tabs and shell dock render collapsible groups by name", async () => {
  const productWeb = await read("packages/app-foundation/src/product-web.ts");
  assert.match(productWeb, /data-nav-group=/);
  assert.match(productWeb, /seenGroups/);
  assert.match(productWeb, /homeNavigationGroup \?\? "Home"/);
  assert.doesNotMatch(productWeb, /while \(app\.sections\[end\]\?\.navigationGroup === group\)/);
  const shell = await read("apps/spacemountain/src/shell-ui.ts");
  assert.match(shell, /data-spmt-dock-group=/);
  assert.match(shell, /aria-label="\$\{escapeHtml\(page\.description/);
  assert.match(shell, /font-size:13px!important/);
  assert.match(shell, /min-height:44px!important/);
});
