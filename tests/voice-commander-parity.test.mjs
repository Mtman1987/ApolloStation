import assert from "node:assert/strict";
import test from "node:test";
import { detectSpmtSuiteActionCommand } from "../packages/sdk/dist/suite-actions.js";
import { SPMT_SUITE_ACTION_CATALOG } from "../packages/contracts/dist/index.js";

// Voice Commander parity (PARITY_LEDGER VERIFY row): every real catalog action
// must be reachable by an explicit voice intent, and no intent may invent one.
test("guest shoutout removal is voice-reachable by exact target id only", () => {
  assert.deepEqual(detectSpmtSuiteActionCommand("remove guest shoutout guest-abc123"), { action: "dsh.shoutouts.guest.remove", args: { targetId: "guest-abc123" }, detection: "explicit" });
  // A login is not a target id; never guess one.
  assert.deepEqual(detectSpmtSuiteActionCommand("remove the guest shoutout for creator"), { action: "dsh.shoutouts.guest.remove", args: { targetId: "" }, detection: "explicit" });
});

test("channel cleanup preview parses mode and channel without executing", () => {
  assert.deepEqual(detectSpmtSuiteActionCommand("preview channel cleanup of bot messages in #general"), { action: "dsh.moderation.preview", args: { channel: "general", channelId: "", mode: "bot", untilMessageId: "" }, detection: "explicit" });
  assert.deepEqual(detectSpmtSuiteActionCommand("run a cleanup preview for all messages in channel 123456789012345678"), { action: "dsh.moderation.preview", args: { channel: "", channelId: "123456789012345678", mode: "all", untilMessageId: "" }, detection: "explicit" });
  assert.deepEqual(detectSpmtSuiteActionCommand("preview cleanup in #general until message 987654321098765432"), { action: "dsh.moderation.preview", args: { channel: "general", channelId: "", mode: "until", untilMessageId: "987654321098765432" }, detection: "explicit" });
});

test("cleanup execution requires the exact previewed plan id", () => {
  assert.deepEqual(detectSpmtSuiteActionCommand("execute cleanup plan plan-xyz789"), { action: "dsh.moderation.execute", args: { planId: "plan-xyz789" }, detection: "explicit" });
  assert.equal(detectSpmtSuiteActionCommand("execute the cleanup"), undefined);
  assert.equal(detectSpmtSuiteActionCommand("clean up the channel"), undefined);
});

test("every catalog action is reachable and unknown intents invent nothing", () => {
  const phrases = {
    "dsh.shoutouts.active.read": "show active shoutouts",
    "dsh.shoutouts.live.read": "who is live",
    "dsh.shoutouts.post": "post a shoutout for @creator in #shoutouts",
    "dsh.message.delete": "delete discord message 123456789012345678 in channel 987654321098765432",
    "dsh.moderation.preview": "preview channel cleanup of bot messages in #general",
    "dsh.moderation.execute": "execute cleanup plan plan-xyz789",
    "dsh.shoutouts.guest.remove": "remove guest shoutout guest-abc123",
    "dsh.calendar.raid.read": "show the raid train schedule",
    "dsh.calendar.raid.reserve": "reserve a raid train slot",
    "dsh.calendar.raid.cancel": "cancel my raid train slot",
    "dsh.calendar.read": "show the admin calendar",
    "dsh.calendar.captain.read": "show the captain's log",
    "dsh.calendar.captain.create": "sign up for captain's log today",
    "dsh.calendar.event.create": 'add an event to the admin calendar titled "raid night"',
    "dsh.calendar.deploy": "deploy the admin calendar to #storage",
    "dsh.calendar.refresh": "refresh the admin calendar",
    "dsh.applications.read": "show pending applications",
    "dsh.applications.deploy": "deploy the moderator applications to #apply",
    "dsh.applications.decide": "approve Jordan's moderator application",
    "hmo.rooms.read": "list my hearmeout rooms",
    "hmo.media.state.read": "what is playing in hearmeout",
    "hmo.media.request": "play the song Blue Suede Shoes",
    "hmo.media.control": "skip this song in hearmeout",
    "hmo.bot.control": "tell Moonbeam to join my Hear Me Out chat",
    "hmo.voice.bridge.state": "is the discord voice bridge connected",
    "hmo.voice.bridge.control": "bridge HearMeOut to Discord VC General",
    "sw.image.generate": "generate an image of a rocket",
  };
  assert.deepEqual(Object.keys(phrases).sort(), SPMT_SUITE_ACTION_CATALOG.map((a) => a.id).sort());
  for (const [action, phrase] of Object.entries(phrases)) assert.equal(detectSpmtSuiteActionCommand(phrase)?.action, action, phrase);
  assert.equal(detectSpmtSuiteActionCommand("do something amazing with the stream"), undefined);
});
