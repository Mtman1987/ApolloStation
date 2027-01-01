import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

// Pokemon sub-actions 8001-8005 failed with a bare { success: false },
// so an automation flow (and Mt in the UI) saw a failure with no reason,
// unlike the Points family. Every Pokemon failure now names what was
// missing or what could not be read, and invents no card, pack, or trade.
const executor = await readFile(new URL("../apps/streamweaver/src/automation/SubActionExecutor.ts", import.meta.url), "utf8");
const block = executor.slice(executor.indexOf("handlePokemonShowCard"), executor.indexOf("pointsUsername"));

test("no Pokemon handler returns a bare failure", () => {
  assert.doesNotMatch(block, /\{ success: false \}/);
});

test("each Pokemon failure names the action and what did not happen", () => {
  for (const name of ["Show Pokemon Card", "Initiate Pokemon Trade", "Open Pokemon Pack", "Show Pokemon Collection", "List Pokemon Cards"]) {
    assert.match(block, new RegExp(name));
  }
  assert.match(block, /no trade was started/);
  assert.match(block, /no pack was opened/);
});

test("host errors surface instead of being swallowed", () => {
  assert.match(block, /error instanceof Error \? error\.message/);
});
