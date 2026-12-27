import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const read = (path) => readFile(new URL(`../${path}`, import.meta.url), "utf8");

// Slice 5 consolidation: the descriptor's sections are filed under MT's
// eight homes, in his order. This test previously pinned the pre-consolidation
// groups (Home, Go Live, Commands, Assistant, On Screen, Connect, Community)
// and 19 sections; it now pins the consolidated state — 20 sections (Avatar
// Studio gained its descriptor entry) in 8 contiguous homes.
test("StreamWeaver descriptor: 21 pages preserved in 8 contiguous consolidated homes", async () => {
  const source = await read("apps/streamweaver/src/web-server.ts");
  const sections = source.split("\n")
    .filter((line) => line.includes("appOwnedData") && /id:\s*"/.test(line) && /label:\s*"/.test(line))
    .map((line) => ({
      id: line.match(/id:\s*"([^"]+)"/)[1],
      label: line.match(/label:\s*"([^"]+)"/)[1],
      glyph: line.match(/glyph:\s*"([^"]*)"/)?.[1],
      group: line.match(/navigationGroup:\s*"([^"]*)"/)?.[1],
    }));
  assert.equal(sections.length, 20, "20 sections + Home = 21 pages");
  assert.deepEqual(sections.map((section) => section.id), [
    "chatdesk", "streamops", "media",
    "integrations", "devices",
    "economy", "games",
    "assets", "generation", "avatar-studio", "overlays", "research", "assistant",
    "commands", "voice",
    "builder",
    "community", "activity",
    "setup", "persona",
  ]);
  assert.deepEqual([...new Set(sections.map((section) => section.group))],
    ["Dashboard", "Connections", "Community", "Library", "Commands", "Actions", "Flows", "Setup & Use"]);
  // Contiguous: each home appears in exactly one run.
  const runs = sections.filter((section, index) => section.group !== sections[index - 1]?.group);
  assert.equal(runs.length, 8);
  assert.equal(new Set(sections.map((section) => section.glyph)).size, 20, "glyphs are unique");
  assert.equal(sections.find((section) => section.id === "integrations").group, "Connections",
    "Accounts & Chat lives under Connections for bot OAuth");
  assert.equal(sections.find((section) => section.id === "avatar-studio").group, "Library",
    "Avatar Studio is filed under Library");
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
