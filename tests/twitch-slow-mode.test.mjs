import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

// The Twitch slow-mode sub-action only ran through an injected Twitch
// service that no Apollo host ever sets, so it always failed as not
// connected. It now falls back to the SPMT chat-settings:manage
// provider grant, registered in twitch-grants with
// moderator:manage:chat_settings. Broadcaster authorization derives
// its scopes and allowed capabilities from that same map, so
// registering the capability is the whole SPMT-side wiring; existing
// authorizations need one reauthorization for the new scope.
const read = (p) => readFile(new URL(`../${p}`, import.meta.url), "utf8");
const handlers = await read("apps/streamweaver/src/automation/subactions/TwitchHandlers.ts");
const host = await read("apps/streamweaver/src/automation/automation-host.ts");
const consumer = await read("apps/streamweaver/src/automation/automation-consumer.ts");
const runtime = await read("apps/streamweaver/src/provider-runtime.ts");
const grants = await read("apps/streamweaver/src/twitch-grants.ts");

test("handler falls back to the host slow-mode road, not not-connected", () => {
  assert.doesNotMatch(handlers, /notConnected\('slow mode'\)/);
  assert.match(handlers, /setTwitchSlowMode\(enabled, duration, context\.tenantId\)/);
  // A rejected slow-mode change fails plainly; it never reports success.
  assert.match(handlers, /slow mode was rejected or Twitch chat settings access is not connected/);
});

test("an out-of-range wait fails plainly instead of being clamped", () => {
  // Helix slow_mode_wait_time accepts 3-120 seconds.
  assert.match(runtime, /request\.waitSeconds < 3 \|\| request\.waitSeconds > 120/);
  assert.match(runtime, /slow_mode_wait_time: request\.waitSeconds/);
  assert.match(runtime, /\{ slow_mode: false \}/);
});

test("host, consumer, and runtime bind the chat-settings:manage grant road", () => {
  assert.match(host, /twitchSlowMode\?: \(/);
  assert.match(consumer, /options\.twitchSlowMode/);
  assert.match(runtime, /helix\/chat\/settings\?broadcaster_id=/);
  assert.match(runtime, /\.\.\.\(twitchSlowMode \? \{ twitchSlowMode \} : \{\}\)/);
  // The capability is registered with its real Helix scope and sits
  // behind the same allowWrites gate as the other live changes.
  assert.match(grants, /"chat-settings:manage":\["moderator:manage:chat_settings"\]/);
  // chat-settings sits before chat-messages, and ads:manage stays
  // last in the write-gate list (the commercial and chat-moderation
  // test patterns pin that order).
  assert.match(grants, /"chat-settings:manage","chat-messages:manage","ads:manage"\]/);
  assert.match(runtime, /capability: "chat-settings:manage"/);
});
