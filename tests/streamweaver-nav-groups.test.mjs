import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const read = (path) => readFile(new URL(`../${path}`, import.meta.url), "utf8");

test("StreamWeaver descriptor: 20 pages preserved in 7 contiguous groups", async () => {
  const source = await read("apps/streamweaver/src/web-server.ts");
  const sections = source.split("\n")
    .filter((line) => line.includes("appOwnedData") && /id:\s*"/.test(line) && /label:\s*"/.test(line))
    .map((line) => ({
      id: line.match(/id:\s*"([^"]+)"/)[1],
      label: line.match(/label:\s*"([^"]+)"/)[1],
      glyph: line.match(/glyph:\s*"([^"]*)"/)?.[1],
      group: line.match(/navigationGroup:\s*"([^"]*)"/)?.[1],
    }));
  assert.equal(sections.length, 19, "19 sections + Home = 20 pages");
  assert.deepEqual(sections.map((section) => section.id), [
    "setup", "chatdesk", "streamops", "media", "activity",
    "commands", "builder", "community",
    "voice", "persona", "assistant", "research",
    "overlays", "generation", "assets",
    "integrations", "devices",
    "economy", "games",
  ]);
  assert.deepEqual([...new Set(sections.map((section) => section.group))],
    ["Home", "Go Live", "Commands", "Assistant", "On Screen", "Connect", "Community"]);
  // Contiguous: each group appears in exactly one run.
  const runs = sections.filter((section, index) => section.group !== sections[index - 1]?.group);
  assert.equal(runs.length, 7);
  assert.equal(new Set(sections.map((section) => section.glyph)).size, 19, "glyphs are unique");
  assert.equal(sections.find((section) => section.id === "integrations").group, "Connect",
    "Accounts & Chat lives under Connect for bot OAuth");
});

test("surface contract and manifest carry the navigation group through", async () => {
  const contract = await read("packages/contracts/src/surface.ts");
  assert.match(contract, /group\?: string/);
  assert.match(contract, /text\(page\.group, "page\.group", 40\)/);
  const client = await read("packages/app-foundation/src/surface-client.ts");
  assert.match(client, /navigationGroup \? \{ group: section\.navigationGroup \}/);
  assert.match(client, /group: "Home"/);
  assert.match(client, /spmt-subnav/);
  assert.match(client, /metaKey\|\|event\.ctrlKey/);
  assert.match(client, /avatar-studio/);
});

test("standalone tabs and shell dock render collapsible groups by name", async () => {
  const productWeb = await read("packages/app-foundation/src/product-web.ts");
  assert.match(productWeb, /data-nav-group=/);
  assert.match(productWeb, /seenGroups/);
  assert.doesNotMatch(productWeb, /while \(app\.sections\[end\]\?\.navigationGroup === group\)/);
  const shell = await read("apps/spacemountain/src/shell-ui.ts");
  assert.match(shell, /data-spmt-dock-group=/);
  assert.match(shell, /aria-label="\$\{escapeHtml\(page\.description/);
  assert.match(shell, /font-size:13px!important/);
  assert.match(shell, /min-height:44px!important/);
});
