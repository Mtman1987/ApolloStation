import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

// Donor mounted workers keep firing after a bad cycle; Apollo lanes must too.
test("calendar/media/live lanes catch per-cycle failures", async () => {
  const live = await readFile(new URL("../apps/discord-stream-hub/src/live-worker.ts", import.meta.url), "utf8");
  for (const step of ["onboarding?.flush", "partnerSchedules.flush", "calendarDelivery.flush", "applicationDecisions.flush", "runtime.flushGuests", "processRaidPileHandoffs", "processProviderPoints"]) {
    assert.ok(live.includes(step) && live.slice(live.indexOf(step), live.indexOf(step) + 120).includes(".catch("), step);
  }
  assert.match(live, /runOnce\(true\)\.catch/);
  const media = await readFile(new URL("../apps/discord-stream-hub/src/nebula-media-worker.ts", import.meta.url), "utf8");
  assert.match(media, /while\(!signal\.aborted\)\{try\{await this\.client\.reportExecutionWorker/);
  const start = await readFile(new URL("../apps/discord-stream-hub/src/live-worker-start.ts", import.meta.url), "utf8");
  assert.match(start, /lane\.catch\(\(error\)/);
});
