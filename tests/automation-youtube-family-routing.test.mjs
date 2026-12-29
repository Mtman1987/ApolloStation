import assert from "node:assert/strict";
import test from "node:test";
import { SubActionExecutor } from "../apps/streamweaver/dist/automation/SubActionExecutor.js";
import { YouTubeHandlers } from "../apps/streamweaver/dist/automation/subactions/PlatformHandlers.js";
import { SubActionRegistry } from "../apps/streamweaver/dist/automation/subactions/SubActionRegistry.js";
import { SubActionType } from "../apps/streamweaver/dist/automation/types.js";

// The YouTube delete/timeout/ban/unban/mod/unmod/title/description/
// viewer-count/stream-info handlers and their host/provider grant roads
// were bound, but they had no SubActionType, no executor route, and no
// registry entry, so no automation could ever reach them. They now
// continue the YouTube id block (6001) at 6002-6011.
const family = [
  [6002, "YOUTUBE_DELETE_MESSAGE", "handleYouTubeDeleteMessage"],
  [6003, "YOUTUBE_TIMEOUT_USER", "handleYouTubeTimeoutUser"],
  [6004, "YOUTUBE_BAN_USER", "handleYouTubeBanUser"],
  [6005, "YOUTUBE_UNBAN_USER", "handleYouTubeUnbanUser"],
  [6006, "YOUTUBE_MOD_USER", "handleYouTubeModUser"],
  [6007, "YOUTUBE_UNMOD_USER", "handleYouTubeUnmodUser"],
  [6008, "YOUTUBE_SET_BROADCAST_TITLE", "handleYouTubeSetBroadcastTitle"],
  [6009, "YOUTUBE_SET_BROADCAST_DESCRIPTION", "handleYouTubeSetBroadcastDescription"],
  [6010, "YOUTUBE_GET_VIEWER_COUNT", "handleYouTubeGetViewerCount"],
  [6011, "YOUTUBE_GET_STREAM_INFO", "handleYouTubeGetStreamInfo"],
];

test("registry and types agree on the YouTube family ids", () => {
  for (const [id, typeName, handler] of family) {
    assert.equal(SubActionType[typeName], id);
    const definition = SubActionRegistry.getDefinition(id);
    assert.ok(definition, `registry definition for ${id}`);
    assert.equal(definition.handler, handler);
  }
});

test("executor routes each YouTube family id to its handler", async () => {
  const executor = new SubActionExecutor();
  const ctx = { tenantId: "tenant-a", userName: "chatter", variables: {}, args: {} };
  const originals = new Map();
  const called = [];
  try {
    for (const [, , handler] of family) {
      originals.set(handler, YouTubeHandlers[handler]);
      YouTubeHandlers[handler] = async () => {
        called.push(handler);
        return { success: true };
      };
    }
    for (const [id] of family) {
      assert.equal(
        await executor.executeSubAction({ id: `s${id}`, type: id, enabled: true }, ctx),
        true,
      );
    }
  } finally {
    for (const [handler, original] of originals) {
      YouTubeHandlers[handler] = original;
    }
  }
  assert.deepEqual(called, family.map(([, , handler]) => handler));
});

test("missing or invalid YouTube fields fail plainly before any host road", async () => {
  const ctx = { tenantId: "tenant-a", userName: "chatter", variables: {}, args: {} };
  const del = await YouTubeHandlers.handleYouTubeDeleteMessage(
    { id: "a", type: 6002, enabled: true },
    ctx,
  );
  assert.equal(del.success, false);
  assert.match(del.error, /messageId is required/);

  const timeout = await YouTubeHandlers.handleYouTubeTimeoutUser(
    { id: "b", type: 6003, enabled: true, userId: "u1", duration: "not-a-number" },
    ctx,
  );
  assert.equal(timeout.success, false);
  assert.match(timeout.error, /duration must be a positive number/);

  const title = await YouTubeHandlers.handleYouTubeSetBroadcastTitle(
    { id: "c", type: 6008, enabled: true, title: "" },
    ctx,
  );
  assert.equal(title.success, false);
  assert.match(title.error, /between 1 and 100 characters/);
});
