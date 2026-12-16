import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const startNode = readFileSync(new URL("../scripts/hostless/start-node.mjs", import.meta.url), "utf8");

test("HearMeOut starts by default on Node 2 (parity bring-over)", () => {
  assert.match(startNode, /HEARMEOUT_ENABLED !== "0"/);
  assert.match(startNode, /\/tmp\/apollo-hearmeout-rooms\.db/);
  assert.match(startNode, /https:\/\/apollo-node-1\.hostless\.app/);
  assert.match(startNode, /apps\/hearmeout\/dist\/web-server\.js/);
});

test("explicit HearMeOut env still wins over defaults", () => {
  assert.match(startNode, /process\.env\.HEARMEOUT_ROOM_DATABASE_PATH\?\.trim\(\) \|\|/);
  assert.match(startNode, /process\.env\.SPMT_ORIGIN\?\.trim\(\) \|\|/);
});
