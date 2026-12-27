import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

// The Twitch get-user-info sub-action only ran through an injected Twitch
// service that no Apollo host ever sets, so it always failed as not
// connected. It now falls back to the SPMT users:read provider grant:
// that capability is already registered with no scopes and Helix
// GET /users needs no user scope, so no new capability registration or
// reauthorization is needed.
const read = (p) => readFile(new URL(`../${p}`, import.meta.url), "utf8");
const handlers = await read("apps/streamweaver/src/automation/subactions/TwitchHandlers.ts");
const host = await read("apps/streamweaver/src/automation/automation-host.ts");
const consumer = await read("apps/streamweaver/src/automation/automation-consumer.ts");
const runtime = await read("apps/streamweaver/src/provider-runtime.ts");
const grants = await read("apps/streamweaver/src/twitch-grants.ts");

test("handler falls back to the host user-info road, not not-connected", () => {
  assert.doesNotMatch(handlers, /notConnected\('get user info'\)/);
  assert.match(handlers, /getTwitchUserInfo\(userName, context\.tenantId\)/);
  // A failed lookup fails plainly; it never invents empty variables.
  assert.match(handlers, /user info was rejected or Twitch user access is not connected/);
});

test("host, consumer, and runtime bind the users:read grant road", () => {
  assert.match(host, /twitchUserInfo\?: \(/);
  assert.match(consumer, /options\.twitchUserInfo/);
  assert.match(runtime, /helix\/users\?login=/);
  assert.match(runtime, /\.\.\.\(twitchUserInfo \? \{ twitchUserInfo \} : \{\}\)/);
  // The lookup rides the existing users:read capability...
  assert.match(grants, /"users:read":\[\]/);
  assert.match(runtime, /capability: "users:read"/);
  // ...and only the donor variable fields cross, never email.
  assert.doesNotMatch(runtime, /"email"/);
});
