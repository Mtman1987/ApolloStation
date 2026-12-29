import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

// Discord update presence reported not-connected, and it cannot ride
// the provider-chat grant like the rest of the Discord family:
// presence is gateway-only (opcode 3, no REST road). Chat Gateway
// owns the Discord socket in the same composition that builds the
// StreamWeaver runtime, so provider-runtime validates the donor's
// status/activity words and forwards to the gateway driver, which
// sends opcode 3 on the live socket and re-sends it after
// READY/RESUMED so a reconnect does not silently drop presence.
const read = (p) => readFile(new URL(`../${p}`, import.meta.url), "utf8");
const handlers = await read("apps/streamweaver/src/automation/subactions/PlatformHandlers.ts");
const host = await read("apps/streamweaver/src/automation/automation-host.ts");
const consumer = await read("apps/streamweaver/src/automation/automation-consumer.ts");
const runtime = await read("apps/streamweaver/src/provider-runtime.ts");
const drivers = await read("apps/chat-gateway/src/provider-drivers.ts");
const service = await read("apps/chat-gateway/src/service.ts");

test("handler passes the tenant to the host road", () => {
  assert.match(handlers, /updateDiscordPresence\(status, activity, activityType, context\.tenantId\)/);
  assert.match(host, /discordPresence\?: \(tenantId: string, status: string, activity: string, activityType: string\)/);
  assert.match(host, /services\.discordPresence\(requireTenant\(tenantId\), status, activity, activityType\)/);
  assert.match(consumer, /options\.discordPresence/);
  // No fake not-connected fallback remains for update presence; the
  // only notConnected roads left are the three Kick handlers.
  assert.doesNotMatch(handlers, /notConnected\('Discord', 'update presence'\)/);
  assert.equal((handlers.match(/return notConnected\(/g) ?? []).length, 3);
});

test("presence forwards to the gateway socket, gated like the family", () => {
  assert.match(runtime, /const discordPresence = options\.discordPresence && options\.allowProviderWrites === true/);
  assert.match(runtime, /\.\.\.\(discordPresence \? \{ discordPresence \} : \{\}\)/);
  assert.match(runtime, /connectionId: connection\.connectionId/);
  // Wired only in provider egress mode, never in shadow/simulation.
  assert.match(service, /egressMode==="provider"\?\{killSwitchListener:\{channels:killSwitchListenerChannels\},discordPresence:/);
  assert.match(service, /adapters\.discord\.updateDiscordPresence\(input\)/);
  // Opcode 3 on the live socket, remembered and re-sent on reconnect.
  assert.match(drivers, /JSON\.stringify\(\{ op: 3, d: \{ since:/);
  assert.match(drivers, /presenceByKey\.set\(key, payload\)/);
  assert.equal((drivers.match(/presenceByKey\.get\(key\)/g) ?? []).length, 2);
});

test("invalid or unavailable presence fails plainly, never fake success", () => {
  assert.match(runtime, /Discord presence status must be online, idle, dnd, or invisible/);
  assert.match(runtime, /Discord streaming presence needs a stream URL/);
  assert.match(runtime, /No desired Discord connection is configured for this tenant/);
  assert.match(drivers, /Discord gateway connection is unavailable, so presence was not updated/);
  assert.match(drivers, /rate limited to 5 per 20 seconds/);
  assert.match(host, /Discord update presence is not connected/);
});
