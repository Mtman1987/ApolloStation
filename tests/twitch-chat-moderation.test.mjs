import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

// The Twitch delete-message and clear-chat sub-actions only ran through
// an injected Twitch service that no Apollo host ever sets, so they
// always failed as not connected. They now fall back to the SPMT
// chat-messages:manage provider grant, registered in twitch-grants
// with moderator:manage:chat_messages. Broadcaster authorization
// derives its scopes and allowed capabilities from that same map, so
// registering the capability is the whole SPMT-side wiring; existing
// authorizations need one reauthorization for the new scope.
const read = (p) => readFile(new URL(`../${p}`, import.meta.url), "utf8");
const handlers = await read("apps/streamweaver/src/automation/subactions/TwitchHandlers.ts");
const host = await read("apps/streamweaver/src/automation/automation-host.ts");
const consumer = await read("apps/streamweaver/src/automation/automation-consumer.ts");
const runtime = await read("apps/streamweaver/src/provider-runtime.ts");
const grants = await read("apps/streamweaver/src/twitch-grants.ts");

test("handlers fall back to the host chat-moderation road, not not-connected", () => {
  assert.doesNotMatch(handlers, /notConnected\('delete message'\)/);
  assert.doesNotMatch(handlers, /notConnected\('clear chat'\)/);
  assert.match(handlers, /deleteTwitchChatMessage\(messageId, context\.tenantId\)/);
  assert.match(handlers, /clearTwitchChat\(context\.tenantId\)/);
  // A rejected delete/clear fails plainly; it never reports success.
  assert.match(handlers, /delete message was rejected or Twitch chat moderation access is not connected/);
  assert.match(handlers, /clear chat was rejected or Twitch chat moderation access is not connected/);
});

test("a delete with no message id can never degrade into a clear", () => {
  // Helix DELETE /moderation/chat without message_id deletes every
  // message, so the handler refuses an empty id before the host road...
  assert.match(handlers, /delete message needs a message id, so nothing was done/);
  // ...and the runtime refuses a present-but-unusable id instead of
  // dropping it and clearing the chat.
  assert.match(runtime, /request\.messageId !== undefined && !\/\^\[A-Za-z0-9_-\]\{1,128\}\$\//);
});

test("host, consumer, and runtime bind the chat-messages:manage grant road", () => {
  assert.match(host, /twitchChatModeration\?: \(/);
  assert.match(consumer, /options\.twitchChatModeration/);
  assert.match(runtime, /helix\/moderation\/chat\?broadcaster_id=/);
  assert.match(runtime, /\.\.\.\(twitchChatModeration \? \{ twitchChatModeration \} : \{\}\)/);
  // The capability is registered with its real Helix scope and sits
  // behind the same allowWrites gate as the other live changes.
  assert.match(grants, /"chat-messages:manage":\["moderator:manage:chat_messages"\]/);
  // chat-messages sits before ads:manage, which stays last in the
  // write-gate list (the commercial test pattern pins ads last).
  assert.match(grants, /"chat-messages:manage","ads:manage"\]/);
  assert.match(runtime, /capability: "chat-messages:manage"/);
});
