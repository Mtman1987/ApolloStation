import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

// The Twitch create/end poll sub-actions only ran through an injected
// Twitch service that no Apollo host ever sets, so they always failed
// as not connected. They now fall back to the SPMT polls:manage
// provider grant, registered in twitch-grants with
// channel:manage:polls. Broadcaster authorization derives its scopes
// and allowed capabilities from that same map, so registering the
// capability is the whole SPMT-side wiring; existing authorizations
// need one reauthorization for the new scope.
const read = (p) => readFile(new URL(`../${p}`, import.meta.url), "utf8");
const handlers = await read("apps/streamweaver/src/automation/subactions/TwitchHandlers.ts");
const host = await read("apps/streamweaver/src/automation/automation-host.ts");
const consumer = await read("apps/streamweaver/src/automation/automation-consumer.ts");
const runtime = await read("apps/streamweaver/src/provider-runtime.ts");
const grants = await read("apps/streamweaver/src/twitch-grants.ts");

test("handlers fall back to the host poll road, not not-connected", () => {
  assert.doesNotMatch(handlers, /notConnected\(/);
  assert.match(handlers, /createTwitchPoll\(title, choices, duration, context\.tenantId\)/);
  assert.match(handlers, /endTwitchPoll\(pollId, status, context\.tenantId\)/);
  // A rejected poll fails plainly; it never reports success.
  assert.match(handlers, /create poll was rejected or Twitch poll access is not connected/);
  assert.match(handlers, /end poll was rejected or Twitch poll access is not connected/);
});

test("create posts Helix choices and end patches, resolving the active poll when no id is stored", () => {
  assert.match(runtime, /helix\/polls/);
  assert.match(runtime, /choices: choices\.map\(\(choice\) => \(\{ title: choice \}\)\)/);
  assert.match(runtime, /poll\.status === "ACTIVE"/);
  assert.match(runtime, /method: "PATCH"/);
  // Helix caps fail plainly instead of being trimmed or clamped.
  assert.match(runtime, /choices\.length < 2 \|\| choices\.length > 5/);
  assert.match(runtime, /status !== "TERMINATED" && status !== "ARCHIVED"/);
});

test("host, consumer, and runtime bind the polls:manage grant road", () => {
  assert.match(host, /twitchPoll\?: \(/);
  assert.match(consumer, /options\.twitchPoll/);
  assert.match(runtime, /\.\.\.\(twitchPoll \? \{ twitchPoll \} : \{\}\)/);
  // The capability is registered with its real Helix scope and sits
  // behind the same allowWrites gate as the other live changes,
  // before raids so the pinned raid/slow-mode order still holds.
  assert.match(grants, /"polls:manage":\["channel:manage:polls"\]/);
  assert.match(grants, /"polls:manage","raids:manage","chat-settings:manage","chat-messages:manage","ads:manage"\]/);
  assert.match(runtime, /capability: "polls:manage"/);
});
