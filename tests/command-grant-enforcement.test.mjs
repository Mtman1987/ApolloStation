import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AutomationEngine } from "../apps/streamweaver/dist/automation/AutomationEngine.js";
import { StreamWeaverAutomationStore } from "../apps/streamweaver/dist/automation/automation-store.js";
import {
  addUserToGroup,
  bindAutomationVariablesStore,
  listGlobalVariables,
} from "../apps/streamweaver/dist/automation/automation-variables-store.js";
import { GrantType, SubActionType, TriggerType } from "../apps/streamweaver/dist/automation/types.js";

const TENANT = "tenant-grants";

function seedCommand(engine, config, variableName) {
  const command = engine.getCommandManager().createCommand(config);
  engine.getActionManager().createAction({
    name: `${config.name} action`,
    triggers: [{ id: `trigger-${variableName}`, type: TriggerType.COMMAND, enabled: true, commandId: command.id }],
    subActions: [
      { id: `sub-${variableName}`, type: SubActionType.SET_GLOBAL_VAR, enabled: true, index: 0, variableName, value: "%userName%" },
    ],
  });
  return command;
}

async function run(engine, user, message) {
  await engine.processEvent({ type: "command", platform: "twitch", user, message, tenantId: TENANT });
}

test("specific-users/groups commands run only for permitted users and group members", async () => {
  const dir = mkdtempSync(join(tmpdir(), "command-grants-"));
  const store = new StreamWeaverAutomationStore(join(dir, "automation.db"));
  bindAutomationVariablesStore(store);
  try {
    await addUserToGroup("GroupMember", "Regulars", TENANT);
    const engine = new AutomationEngine();
    seedCommand(engine, { name: "Open", command: "!open" }, "openRanBy");
    seedCommand(engine, {
      name: "Vip",
      command: "!vip",
      grantType: GrantType.SPECIFIC_USERS_GROUPS,
      permittedUsers: ["@NamedUser"],
      permittedGroups: ["regulars"],
    }, "vipRanBy");
    seedCommand(engine, {
      name: "Locked",
      command: "!locked",
      grantType: GrantType.SPECIFIC_USERS_GROUPS,
      permittedUsers: [],
      permittedGroups: [],
    }, "lockedRanBy");

    // EVERYONE (the default) is unchanged.
    await run(engine, "anyone", "!open");
    assert.equal((await listGlobalVariables(TENANT)).openRanBy, "anyone");

    // An outsider cannot run the specific command, and no variable is set.
    await run(engine, "outsider", "!vip");
    assert.equal((await listGlobalVariables(TENANT)).vipRanBy, undefined);

    // A permitted user (case/@-insensitive) and a group member can.
    await run(engine, "nameduser", "!vip");
    assert.equal((await listGlobalVariables(TENANT)).vipRanBy, "nameduser");
    await run(engine, "GROUPMEMBER", "!vip");
    assert.equal((await listGlobalVariables(TENANT)).vipRanBy, "GROUPMEMBER");

    // A specific command with nobody listed runs for nobody, not everyone.
    await run(engine, "nameduser", "!locked");
    assert.equal((await listGlobalVariables(TENANT)).lockedRanBy, undefined);
  } finally {
    bindAutomationVariablesStore(undefined);
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
