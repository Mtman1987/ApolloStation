import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

// The Twitch create-marker sub-action only ran through an injected Twitch
// service that no Apollo host ever sets, so it always failed as not
// connected. It now falls back to the SPMT channel:manage provider grant:
// that capability already carries channel:manage:broadcast, one of the
// two scopes Helix accepts for POST /streams/markers, so no new
// capability registration or reauthorization is needed.
const read = (p) => readFile(new URL(`../${p}`, import.meta.url), "utf8");
const handlers = await read("apps/streamweaver/src/automation/subactions/TwitchHandlers.ts");
const host = await read("apps/streamweaver/src/automation/automation-host.ts");
const consumer = await read("apps/streamweaver/src/automation/automation-consumer.ts");
const runtime = await read("apps/streamweaver/src/provider-runtime.ts");
const grants = await read("apps/streamweaver/src/twitch-grants.ts");

test("handler falls back to the host marker road, not not-connected", () => {
  assert.doesNotMatch(handlers, /notConnected\('create marker'\)/);
  assert.match(handlers, /createTwitchMarker\(description, context\.tenantId\)/);
});

test("host, consumer, and runtime bind the channel:manage grant road", () => {
  assert.match(host, /twitchMarker\?: \(/);
  assert.match(consumer, /options\.twitchMarker/);
  assert.match(runtime, /helix\/streams\/markers/);
  assert.match(runtime, /\.\.\.\(twitchMarker \? \{ twitchMarker \} : \{\}\)/);
  // The marker rides the existing channel:manage capability...
  assert.match(grants, /"channel:manage":\["channel:manage:broadcast"\]/);
  // ...and Helix's 140-character description cap is enforced host-side.
  assert.match(runtime, /description\.length > 140/);
  assert.match(runtime, /user_id: grant\.broadcasterId/);
});
