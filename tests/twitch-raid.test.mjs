import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

// The Twitch raid start/cancel sub-actions only ran through an
// injected Twitch service that no Apollo host ever sets, so they
// always failed as not connected. They now fall back to the SPMT
// raids:manage provider grant, registered in twitch-grants with
// channel:manage:raids. Broadcaster authorization derives its
// scopes and allowed capabilities from that same map, so registering
// the capability is the whole SPMT-side wiring; existing
// authorizations need one reauthorization for the new scope.
const read = (p) => readFile(new URL(`../${p}`, import.meta.url), "utf8");
const handlers = await read("apps/streamweaver/src/automation/subactions/TwitchHandlers.ts");
const host = await read("apps/streamweaver/src/automation/automation-host.ts");
const consumer = await read("apps/streamweaver/src/automation/automation-consumer.ts");
const runtime = await read("apps/streamweaver/src/provider-runtime.ts");
const grants = await read("apps/streamweaver/src/twitch-grants.ts");

test("handlers fall back to the host raid road, not not-connected", () => {
  assert.doesNotMatch(handlers, /notConnected\('(start|cancel) raid'\)/);
  assert.match(handlers, /startTwitchRaid\(userName, context\.tenantId\)/);
  assert.match(handlers, /cancelTwitchRaid\(context\.tenantId\)/);
  // A rejected raid fails plainly; it never reports success.
  assert.match(handlers, /start raid was rejected or Twitch raid access is not connected/);
  assert.match(handlers, /cancel raid was rejected or Twitch raid access is not connected/);
});

test("start resolves the target login and never raids the broadcaster themself", () => {
  assert.match(runtime, /helix\/users\?login=/);
  assert.match(runtime, /targetId === grant\.broadcasterId/);
  assert.match(runtime, /helix\/raids\?from_broadcaster_id=/);
  assert.match(runtime, /helix\/raids\?broadcaster_id=/);
  assert.match(runtime, /method: "DELETE"/);
});

test("host, consumer, and runtime bind the raids:manage grant road", () => {
  assert.match(host, /twitchRaid\?: \(/);
  assert.match(consumer, /options\.twitchRaid/);
  assert.match(runtime, /\.\.\.\(twitchRaid \? \{ twitchRaid \} : \{\}\)/);
  // The capability is registered with its real Helix scope and sits
  // behind the same allowWrites gate as the other live changes,
  // before chat-settings so the pinned slow-mode order still holds.
  assert.match(grants, /"raids:manage":\["channel:manage:raids"\]/);
  assert.match(grants, /"raids:manage","chat-settings:manage","chat-messages:manage","ads:manage"\]/);
  assert.match(runtime, /capability: "raids:manage"/);
});
