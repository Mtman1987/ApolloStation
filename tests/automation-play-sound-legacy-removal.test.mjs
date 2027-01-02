import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const executor = readFileSync(
  new URL("../apps/streamweaver/src/automation/SubActionExecutor.ts", import.meta.url),
  "utf8",
);

// Play Sound (registry id 1) routes to SubActionHandlers.Media.handlePlaySound,
// which queues on the overlay road and fails plainly for local or non-HTTPS
// paths. The legacy executePlaySound path logged "Playing sound", waited a
// placeholder second, and returned success without playing anything; it was
// unreachable for PLAY_SOUND (routed earlier) and must not come back.
test("legacy placeholder Play Sound path is gone", () => {
  assert.equal(executor.includes("executePlaySound"), false);
  assert.equal(executor.includes("Placeholder"), false);
});

test("Play Sound still routes to the media handler", () => {
  assert.match(
    executor,
    /subAction\.type === SubActionType\.PLAY_SOUND\) \{\s+result = await SubActionHandlers\.Media\.handlePlaySound/,
  );
});
