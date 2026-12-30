import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const base = readFileSync(new URL("../apps/spacemountain/src/shell-ui-base.ts", import.meta.url), "utf8");

// Hermes claimed piece (2026-12-29): Stellar Core display-honesty. The Live
// now tray showed a fake zero when the app pool could not be read. Presence
// derives from the events source, so a non-ready events source must render
// "unavailable", never a zero count.
test("live presence reads its honesty gate from the events source state", () => {
  assert.match(base, /const liveSource = this\.snapshot\.sources\.events;/);
  assert.match(base, /const liveReadable = liveSource\.state === "ready";/);
});

test("live tray says unavailable instead of zero when the pool is unreadable", () => {
  assert.match(base, /data-live-state="\$\{liveSource\.state\}"/);
  assert.match(base, /liveReadable \? `\$\{live\.length\} creator/);
  assert.match(base, /: "unavailable"\}<\/span>/);
  assert.match(base, /Live presence is unavailable right now\. The installed app pool could not be read, so this is not a count of zero creators live\./);
  // The honest empty-pool sentence only renders on the readable branch.
  const tray = base.slice(base.indexOf("const liveTray = `<section"), base.indexOf("const liveTray = `<section") + 2400);
  assert.ok(tray.indexOf("liveReadable ?") < tray.indexOf("No creators are live"), "empty-pool copy is gated behind liveReadable");
});

test("per-app live counts and the header badge do not fabricate zero", () => {
  assert.match(base, /liveReadable \? `\$\{active\} active now` : "live count unavailable"/);
  assert.match(base, /\$\{liveReadable \? active : "—"\}<small>live<\/small>/);
  assert.match(base, /\$\{liveReadable && live\.length \? `<i>/);
});

// Hermes claimed piece (2026-12-29): Stellar pool-read repair. watchEvents
// polls listEvents and calls updateEvents only on success, but updateEvents
// never marked the events source ready again, so a tray that started
// unreadable stayed "unavailable" forever after the feed recovered.
test("a successful pool poll restores the events source to ready", () => {
  assert.match(base, /const recovered = this\.snapshot\.sources\.events\.state !== "ready";/);
  assert.match(base, /sources: \{ \.\.\.this\.snapshot\.sources, events: \{ state: "ready" \} \}/);
  // Recovery renders even when the recovered list equals the failed read's
  // empty list: the unchanged-data early return is gated on !recovered.
  assert.match(base, /if \(!recovered && JSON\.stringify\(events\) === JSON\.stringify\(this\.snapshot\.events\)\) return;/);
});

test("the shell wrapper keeps its snapshot source state in step", () => {
  const wrapper = readFileSync(new URL("../apps/spacemountain/src/shell-ui.ts", import.meta.url), "utf8");
  assert.match(wrapper, /updateEvents\(events: Array<Record<string, unknown>>\) \{ this\.snapshot = \{ \.\.\.this\.snapshot, events, sources: \{ \.\.\.this\.snapshot\.sources, events: \{ state: "ready" \} \} \}; this\.base\.updateEvents\(events\); \}/);
});
