import assert from "node:assert/strict";
import test from "node:test";
import {
  DiscordHandlers,
  KickHandlers,
  YouTubeHandlers,
} from "../apps/streamweaver/dist/automation/subactions/PlatformHandlers.js";

// The platform service setters are never called by the Apollo host, so these
// handlers must fail plainly instead of reporting success for a ban, role
// change, DM, or message that never happened.
test("unbound Discord/YouTube/Kick handlers fail plainly, never fake success", async () => {
  const ctx = { tenantId: "tenant-a", userName: "chatter" };
  const cases = [
    // Send-DM has a host road now; unbound it fails plainly through it.
    [DiscordHandlers.handleDiscordSendDM({ userId: "123456789012345678", message: "hi" }, ctx), /Discord DM sending is not connected/],
    // Add/remove role have host roads now; unbound they fail plainly.
    [DiscordHandlers.handleDiscordAddRole({ guildId: "123456789012345678", userId: "123456789012345679", roleId: "123456789012345680" }, ctx), /Discord add role is not connected/],
    [DiscordHandlers.handleDiscordRemoveRole({ guildId: "123456789012345678", userId: "123456789012345679", roleId: "123456789012345680" }, ctx), /Discord remove role is not connected/],
    // Create/delete channel have host roads now; unbound they fail plainly.
    [DiscordHandlers.handleDiscordCreateChannel({ guildId: "123456789012345678", channelName: "announcements" }, ctx), /Discord create channel is not connected/],
    [DiscordHandlers.handleDiscordDeleteChannel({ channelId: "123456789012345678" }, ctx), /Discord delete channel is not connected/],
    // Add reaction has a host road now; unbound it fails plainly.
    [DiscordHandlers.handleDiscordReactToMessage({ channelId: "123456789012345678", messageId: "123456789012345679", emoji: "\u{1F525}" }, ctx), /Discord add reaction is not connected/],
    // Update presence has a host road now; unbound it fails plainly.
    [DiscordHandlers.handleDiscordUpdatePresence({ status: "dnd", activity: "SpaceMountain", activityType: "PLAYING" }, ctx), /Discord update presence is not connected/],
    // Send chat message has a host road now; unbound it fails plainly.
    [YouTubeHandlers.handleYouTubeSendMessage({ message: "hi" }, ctx), /YouTube send chat message is not connected/],
    // Delete chat message has a host road now; unbound it fails plainly.
    [YouTubeHandlers.handleYouTubeDeleteMessage({ messageId: "Lcc.test-message_1" }, ctx), /YouTube delete chat message is not connected/],
    // Timeout user has a host road now; unbound it fails plainly.
    [YouTubeHandlers.handleYouTubeTimeoutUser({ userId: "UC1234567890123456789012", duration: 300 }, ctx), /YouTube timeout user is not connected/],
    // Ban user has a host road now; unbound it fails plainly.
    [YouTubeHandlers.handleYouTubeBanUser({ userId: "UC1234567890123456789012" }, ctx), /YouTube ban user is not connected/],
    // Unban user has a host road now; unbound it fails plainly.
    [YouTubeHandlers.handleYouTubeUnbanUser({ userId: "UC1234567890123456789012" }, ctx), /YouTube unban user is not connected/],
    // Mod user has a host road now; unbound it fails plainly.
    [YouTubeHandlers.handleYouTubeModUser({ userId: "UC1234567890123456789012" }, ctx), /YouTube mod user is not connected/],
    // Unmod user has a host road now; unbound it fails plainly.
    [YouTubeHandlers.handleYouTubeUnmodUser({ userId: "UC1234567890123456789012" }, ctx), /YouTube unmod user is not connected/],
    // Get viewer count has a host road now; unbound it fails plainly.
    [YouTubeHandlers.handleYouTubeGetViewerCount({}, ctx), /YouTube get viewer count is not connected/],
    // Set broadcast title has a host road now; unbound it fails plainly.
    [YouTubeHandlers.handleYouTubeSetBroadcastTitle({ title: "New title" }, ctx), /YouTube set broadcast title is not connected/],
    // Set broadcast description has a host road now; unbound it fails plainly.
    [YouTubeHandlers.handleYouTubeSetBroadcastDescription({ description: "New description" }, ctx), /YouTube set broadcast description is not connected/],
    // Get stream info has a host road now; unbound it fails plainly.
    [YouTubeHandlers.handleYouTubeGetStreamInfo({}, ctx), /YouTube get stream info is not connected/],
    [KickHandlers.handleKickSendMessage({ message: "hi" }, ctx), /Kick send message is not connected/],
    [KickHandlers.handleKickBanUser({ userName: "someone" }, ctx), /Kick ban user is not connected/],
  ];
  for (const [pending, pattern] of cases) {
    const result = await pending;
    assert.equal(result.success, false);
    assert.match(result.error, pattern);
  }
});

test("a bound service still runs and reports real success", async () => {
  const calls = [];
  DiscordHandlers.setDiscordService({
    sendDirectMessage: async (userId, message) => calls.push([userId, message]),
  });
  try {
    const result = await DiscordHandlers.handleDiscordSendDM(
      { userId: "42", message: "hello" },
      { tenantId: "tenant-a", userName: "chatter" },
    );
    assert.equal(result.success, true);
    assert.deepEqual(calls, [["42", "hello"]]);
  } finally {
    DiscordHandlers.setDiscordService(undefined);
  }
});
