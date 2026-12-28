import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

// YouTube delete chat message reported not-connected even though the
// tenant's SPMT YouTube provider-chat grant (the one send chat
// message now rides) can delete live chat messages. It now rides
// that same grant: DELETE liveChat/messages?id=<messageId>.
const read = (p) => readFile(new URL(`../${p}`, import.meta.url), "utf8");
const handlers = await read("apps/streamweaver/src/automation/subactions/PlatformHandlers.ts");
const host = await read("apps/streamweaver/src/automation/automation-host.ts");
const consumer = await read("apps/streamweaver/src/automation/automation-consumer.ts");
const runtime = await read("apps/streamweaver/src/provider-runtime.ts");

test("handler passes the tenant to the host road", () => {
  assert.match(handlers, /deleteYouTubeMessage\(messageId, context\.tenantId\)/);
  assert.match(host, /youtubeDelete\?: \(tenantId: string, messageId: string\)/);
  assert.match(host, /services\.youtubeDelete\(requireTenant\(tenantId\), messageId\)/);
  assert.match(consumer, /options\.youtubeDelete/);
  // No fake not-connected fallback remains for delete chat message.
  assert.doesNotMatch(handlers, /notConnected\('YouTube', 'delete chat message'\)/);
});

test("runtime binds youtubeDelete through the provider-chat grant", () => {
  assert.match(runtime, /\.\.\.\(youtubeDelete \? \{ youtubeDelete \} : \{\}\)/);
  assert.match(runtime, /const youtubeDelete = options\.providerGrants && options\.allowProviderWrites === true/);
  assert.match(runtime, /liveChat\/messages\?id=\$\{encodeURIComponent\(messageId\.trim\(\)\)\}/);
  assert.match(runtime, /method: "DELETE"/);
});

test("invalid deletes fail plainly, never fake success", () => {
  // The message id is checked before any grant, a missing desired
  // connection throws, and a non-ok YouTube reply throws with its
  // status.
  assert.match(runtime, /YouTube messageId must be a live chat message id/);
  assert.match(runtime, /YouTube message delete failed with status/);
  assert.match(handlers, /messageId is required for delete chat message/);
  assert.match(host, /YouTube delete chat message is not connected/);
});
