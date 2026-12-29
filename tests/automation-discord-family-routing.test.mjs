import assert from "node:assert/strict";
import test from "node:test";
import { SubActionExecutor } from "../apps/streamweaver/dist/automation/SubActionExecutor.js";
import { DiscordHandlers } from "../apps/streamweaver/dist/automation/subactions/PlatformHandlers.js";
import { SubActionRegistry } from "../apps/streamweaver/dist/automation/subactions/SubActionRegistry.js";
import { SubActionType } from "../apps/streamweaver/dist/automation/types.js";

// The Discord DM/role/channel/reaction/presence handlers and their
// host/provider roads were bound, but they had no SubActionType, no
// executor route, and no registry entry, so no automation could ever
// reach them. They now continue the Discord id block (5001) at 5002-5008.
const family = [
  [5002, "DISCORD_SEND_DM", "handleDiscordSendDM"],
  [5003, "DISCORD_ADD_ROLE", "handleDiscordAddRole"],
  [5004, "DISCORD_REMOVE_ROLE", "handleDiscordRemoveRole"],
  [5005, "DISCORD_CREATE_CHANNEL", "handleDiscordCreateChannel"],
  [5006, "DISCORD_DELETE_CHANNEL", "handleDiscordDeleteChannel"],
  [5007, "DISCORD_REACT_TO_MESSAGE", "handleDiscordReactToMessage"],
  [5008, "DISCORD_UPDATE_PRESENCE", "handleDiscordUpdatePresence"],
];

test("registry and types agree on the Discord family ids", () => {
  for (const [id, typeName, handler] of family) {
    assert.equal(SubActionType[typeName], id);
    const definition = SubActionRegistry.getDefinition(id);
    assert.ok(definition, `registry definition for ${id}`);
    assert.equal(definition.handler, handler);
  }
});

test("executor routes each Discord family id to its handler", async () => {
  const executor = new SubActionExecutor();
  const ctx = { tenantId: "tenant-a", userName: "chatter", variables: {}, args: {} };
  const originals = new Map();
  const called = [];
  try {
    for (const [, , handler] of family) {
      originals.set(handler, DiscordHandlers[handler]);
      DiscordHandlers[handler] = async () => {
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
      DiscordHandlers[handler] = original;
    }
  }
  assert.deepEqual(called, family.map(([, , handler]) => handler));
});

test("missing Discord fields fail plainly before any host road", async () => {
  const ctx = { tenantId: "tenant-a", userName: "chatter", variables: {}, args: {} };
  const dm = await DiscordHandlers.handleDiscordSendDM(
    { id: "a", type: 5002, enabled: true, message: "hi" },
    ctx,
  );
  assert.equal(dm.success, false);
  assert.match(dm.error, /userId is required/);

  const role = await DiscordHandlers.handleDiscordAddRole(
    { id: "b", type: 5003, enabled: true, guildId: "g1", userId: "u1" },
    ctx,
  );
  assert.equal(role.success, false);
  assert.match(role.error, /roleId.*required|required for add role/);

  const react = await DiscordHandlers.handleDiscordReactToMessage(
    { id: "c", type: 5007, enabled: true, channelId: "c1", messageId: "m1" },
    ctx,
  );
  assert.equal(react.success, false);
  assert.match(react.error, /emoji.*required|required for add reaction/);
});
