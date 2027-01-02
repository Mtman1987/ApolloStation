import assert from "node:assert/strict";
import test from "node:test";
import { SubActionExecutor } from "../apps/streamweaver/dist/automation/SubActionExecutor.js";
import { KickHandlers } from "../apps/streamweaver/dist/automation/subactions/PlatformHandlers.js";
import { SubActionRegistry } from "../apps/streamweaver/dist/automation/subactions/SubActionRegistry.js";
import { SubActionType } from "../apps/streamweaver/dist/automation/types.js";

// The Kick send, timeout, and ban handlers existed in the donor and in
// Apollo, failing plainly as not connected, but they had no
// SubActionType, no executor route, and no registry entry in either
// tree, so no automation could ever reach them. The donor assigned no
// Kick ids, so they take the free platform sub-block 6501-6503,
// between YouTube 6001-6011 and Voice 7001. Donor field shapes are
// preserved: send reads message, timeout reads userName and duration
// with a 600 second default, and ban reads userName.
const family = [
  [6501, "KICK_SEND_MESSAGE", "handleKickSendMessage", ["message"]],
  [6502, "KICK_TIMEOUT_USER", "handleKickTimeoutUser", ["userName", "duration"]],
  [6503, "KICK_BAN_USER", "handleKickBanUser", ["userName"]],
];

test("registry and types agree on the Kick family ids", () => {
  for (const [id, typeName, handler, fieldNames] of family) {
    assert.equal(SubActionType[typeName], id);
    const definition = SubActionRegistry.getDefinition(id);
    assert.ok(definition, `registry definition for ${id}`);
    assert.equal(definition.handler, handler);
    assert.deepEqual(definition.fields.map((field) => field.name), fieldNames);
  }
});

test("executor routes each Kick family id to its handler", async () => {
  const executor = new SubActionExecutor();
  const ctx = { tenantId: "tenant-a", userName: "chatter", variables: {}, args: {} };
  const originals = new Map();
  const called = [];
  try {
    for (const [, , handler] of family) {
      originals.set(handler, KickHandlers[handler]);
      KickHandlers[handler] = async () => {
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
      KickHandlers[handler] = original;
    }
  }
  assert.deepEqual(called, family.map(([, , handler]) => handler));
});

test("unbound Kick handlers fail plainly as not connected", async () => {
  const ctx = { tenantId: "tenant-a", userName: "chatter", variables: {}, args: {} };
  KickHandlers.setKickService(undefined);
  const send = await KickHandlers.handleKickSendMessage(
    { id: "a", type: 6501, enabled: true, message: "hello" },
    ctx,
  );
  assert.equal(send.success, false);
  assert.match(send.error, /Kick send message is not connected/);
  const timeout = await KickHandlers.handleKickTimeoutUser(
    { id: "b", type: 6502, enabled: true, userName: "chatter" },
    ctx,
  );
  assert.equal(timeout.success, false);
  assert.match(timeout.error, /Kick timeout user is not connected/);
  const ban = await KickHandlers.handleKickBanUser(
    { id: "c", type: 6503, enabled: true, userName: "chatter" },
    ctx,
  );
  assert.equal(ban.success, false);
  assert.match(ban.error, /Kick ban user is not connected/);
});

test("missing or invalid Kick fields fail plainly before any service", async () => {
  const ctx = { tenantId: "tenant-a", userName: "chatter", variables: {}, args: {} };
  const send = await KickHandlers.handleKickSendMessage(
    { id: "a", type: 6501, enabled: true, message: "  " },
    ctx,
  );
  assert.equal(send.success, false);
  assert.match(send.error, /message is required/);
  const timeout = await KickHandlers.handleKickTimeoutUser(
    { id: "b", type: 6502, enabled: true, userName: "chatter", duration: "not-a-number" },
    ctx,
  );
  assert.equal(timeout.success, false);
  assert.match(timeout.error, /duration must be a positive number/);
  const ban = await KickHandlers.handleKickBanUser(
    { id: "c", type: 6503, enabled: true },
    ctx,
  );
  assert.equal(ban.success, false);
  assert.match(ban.error, /userName is required/);
});
