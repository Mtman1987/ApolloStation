import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

// Pack open charged the points first, then gated the chat result and GIF
// delivery on global.broadcast, which nothing in Apollo assigns, so the
// user paid and heard nothing. A failed open (null result) also kept the
// charge silently. The chat/GIF path now runs without the overlay road,
// only the overlay broadcasts stay gated, and a failed open refunds.
const handlers = await readFile(
  new URL(
    "../apps/streamweaver/src/automation/subactions/PokemonHandlers.ts",
    import.meta.url,
  ),
  "utf8",
);

test("failed pack open refunds the exact cost and says so", () => {
  assert.match(handlers, /if \(!result\) \{/);
  assert.match(handlers, /await addPoints\(username, cost\);/);
  assert.match(handlers, /points were refunded/);
});

test("chat result and GIF are not gated on the overlay broadcast", () => {
  assert.doesNotMatch(
    handlers,
    /if \(result && typeof \(global as any\)\.broadcast === 'function'\)/,
  );
  assert.match(
    handlers,
    /if \(typeof \(global as any\)\.broadcast === 'function'\) \{\s+for \(const tenantId of aliases\)/,
  );
  assert.match(handlers, /opened \$\{result\.setName\}/);
});
