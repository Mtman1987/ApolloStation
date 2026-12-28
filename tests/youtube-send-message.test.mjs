import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

// YouTube send chat message reported not-connected even though Chat
// Gateway already sends through the tenant's SPMT YouTube
// provider-chat grant. It now rides that same grant: resolve the
// active live chat (grant metadata first, then the channel's active
// broadcast, mirroring the Chat Gateway driver) and POST a
// textMessageEvent to liveChat/messages.
const read = (p) => readFile(new URL(`../${p}`, import.meta.url), "utf8");
const handlers = await read("apps/streamweaver/src/automation/subactions/PlatformHandlers.ts");
const host = await read("apps/streamweaver/src/automation/automation-host.ts");
const consumer = await read("apps/streamweaver/src/automation/automation-consumer.ts");
const runtime = await read("apps/streamweaver/src/provider-runtime.ts");

test("handler passes the tenant to the host road", () => {
  assert.match(handlers, /sendYouTubeMessage\(message, context\.tenantId\)/);
  assert.match(host, /youtubeSend\?: \(tenantId: string, message: string\)/);
  assert.match(host, /services\.youtubeSend\(requireTenant\(tenantId\), message\)/);
  assert.match(consumer, /options\.youtubeSend/);
  // No fake not-connected fallback remains for send chat message.
  assert.doesNotMatch(handlers, /notConnected\('YouTube', 'send chat message'\)/);
});

test("runtime binds youtubeSend through the provider-chat grant", () => {
  assert.match(runtime, /\.\.\.\(youtubeSend \? \{ youtubeSend \} : \{\}\)/);
  assert.match(runtime, /const youtubeSend = options\.providerGrants && options\.allowProviderWrites === true/);
  assert.match(runtime, /issueProviderGrant\(tenantId, "youtube", connection\.providerAccountId \?\? connection\.channelId, "provider-chat", \["https:\/\/www\.googleapis\.com\/auth\/youtube\.force-ssl"\], 300\)/);
  assert.match(runtime, /liveChat\/messages\?part=snippet/);
  assert.match(runtime, /type: "textMessageEvent", textMessageDetails: \{ messageText: message \}/);
  // Live chat id: grant metadata first, active broadcast fallback.
  assert.match(runtime, /grant\.credential\.metadata\.liveChatId/);
  assert.match(runtime, /liveBroadcasts\?part=snippet&broadcastStatus=active/);
});

test("invalid sends fail plainly, never fake success", () => {
  // The 200-character live chat cap is checked before any grant,
  // a missing desired connection or active live chat throws, and a
  // non-ok YouTube reply throws with its status.
  assert.match(runtime, /YouTube message must be 1-200 characters/);
  assert.match(runtime, /No desired YouTube connection is configured for this tenant/);
  assert.match(runtime, /No active YouTube live chat was found for this channel/);
  assert.match(runtime, /YouTube message send failed with status/);
  assert.match(handlers, /message is required for send chat message/);
});
