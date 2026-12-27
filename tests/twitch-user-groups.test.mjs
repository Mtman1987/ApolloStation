import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { StreamWeaverAutomationStore } from "../apps/streamweaver/dist/automation/automation-store.js";
import {
  bindAutomationVariablesStore,
  listGlobalVariables,
  listUserGroups,
  setGlobalVariable,
} from "../apps/streamweaver/dist/automation/automation-variables-store.js";
import { SubActionRegistry } from "../apps/streamweaver/dist/automation/subactions/SubActionRegistry.js";
import { TwitchHandlers } from "../apps/streamweaver/dist/automation/subactions/TwitchHandlers.js";
import { SubActionType } from "../apps/streamweaver/dist/automation/types.js";

const TENANT = "tenant-groups";

function withStore(fn) {
  const dir = mkdtempSync(join(tmpdir(), "twitch-groups-"));
  const store = new StreamWeaverAutomationStore(join(dir, "automation.db"));
  bindAutomationVariablesStore(store);
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      bindAutomationVariablesStore(undefined);
      store.close();
      rmSync(dir, { recursive: true, force: true });
    });
}

test("add, check, and remove a user group member through the handlers", async () => {
  await withStore(async () => {
    const context = { tenantId: TENANT, userName: "TriggerUser" };
    const add = await TwitchHandlers.handleTwitchAddUserToGroup(
      { userName: "@ViewerOne", groupName: "Regulars" },
      context,
    );
    assert.equal(add.success, true);
    // Adding again, in different case, does not duplicate the member.
    await TwitchHandlers.handleTwitchAddUserToGroup(
      { userName: "viewerone", groupName: "regulars" },
      context,
    );
    assert.deepEqual(await listUserGroups(TENANT), { Regulars: ["viewerone"] });

    const inside = await TwitchHandlers.handleTwitchUserInGroup(
      { userName: "VIEWERONE", groupName: "REGULARS" },
      context,
    );
    assert.deepEqual(inside, { success: true, variables: { userInGroup: true } });

    const outside = await TwitchHandlers.handleTwitchUserInGroup(
      { groupName: "Regulars" },
      context,
    );
    assert.equal(outside.variables.userInGroup, false);

    const remove = await TwitchHandlers.handleTwitchRemoveUserFromGroup(
      { userName: "viewerone", groupName: "Regulars" },
      context,
    );
    assert.equal(remove.success, true);
    assert.deepEqual(await listUserGroups(TENANT), {});
  });
});

test("group writes do not erase global variables, and missing names fail plainly", async () => {
  await withStore(async () => {
    await setGlobalVariable("lastGreeter", "viewer1", TENANT);
    const context = { tenantId: TENANT, userName: "viewer1" };
    await TwitchHandlers.handleTwitchAddUserToGroup({ groupName: "Mods" }, context);
    assert.equal((await listGlobalVariables(TENANT)).lastGreeter, "viewer1");
    assert.deepEqual(await listUserGroups(TENANT), { Mods: ["viewer1"] });
    // A later global-variable write keeps the groups.
    await setGlobalVariable("lastGreeter", "viewer2", TENANT);
    assert.deepEqual(await listUserGroups(TENANT), { Mods: ["viewer1"] });

    const missing = await TwitchHandlers.handleTwitchAddUserToGroup(
      { userName: "viewer1", groupName: "  " },
      context,
    );
    assert.equal(missing.success, false);
    assert.match(missing.error, /group name/);
  });
});

test("group sub-action types are registered for the editor", () => {
  SubActionRegistry.initialize();
  for (const [type, handler] of [
    [SubActionType.TWITCH_ADD_USER_TO_GROUP, "handleTwitchAddUserToGroup"],
    [SubActionType.TWITCH_REMOVE_USER_FROM_GROUP, "handleTwitchRemoveUserFromGroup"],
    [SubActionType.TWITCH_USER_IN_GROUP, "handleTwitchUserInGroup"],
  ]) {
    const definition = SubActionRegistry.getDefinition(type);
    assert.ok(definition, `missing registry definition for ${type}`);
    assert.equal(definition.handler, handler);
  }
});
