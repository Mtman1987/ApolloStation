import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { SubActionHandlers } from "../apps/streamweaver/dist/automation/subactions/SubActionHandlers.js";
import { bindAutomationHostServices } from "../apps/streamweaver/dist/automation/automation-host.js";

// GET_COMMANDS (1013) was the one sub-action type the executor never
// routed: it fell into the legacy default, logged "Unknown sub-action
// type", and reported success with no variables set. It now reads the
// tenant engine's CommandManager through the host road the consumer
// already binds, and fails plainly when that road is unbound instead
// of inventing an empty command list.
test("executor routes GET_COMMANDS to the core handler", async () => {
  const executor = await readFile(
    new URL("../apps/streamweaver/src/automation/SubActionExecutor.ts", import.meta.url),
    "utf8",
  );
  assert.match(executor, /SubActionType\.GET_COMMANDS/);
  assert.match(executor, /handleGetCommands\(subAction, context\)/);
});

test("get commands fails plainly unbound, then returns the tenant list", async () => {
  const ctx = { tenantId: "tenant-a", userName: "chatter" };
  const unbound = await SubActionHandlers.Core.handleGetCommands({}, ctx);
  assert.equal(unbound.success, false);
  assert.match(unbound.error, /not connected to the Apollo automation host/);

  const calls = [];
  bindAutomationHostServices({
    commandsList: (tenantId) => {
      calls.push(tenantId);
      return [
        { command: "!points", enabled: true },
        { command: "!old", enabled: false },
      ];
    },
  });
  try {
    const result = await SubActionHandlers.Core.handleGetCommands({}, ctx);
    assert.equal(result.success, true);
    assert.deepEqual(result.variables.commands, [
      { command: "!points", enabled: true },
      { command: "!old", enabled: false },
    ]);
    assert.equal(result.variables.commandCount, 2);
    assert.equal(result.variables.enabledCommandCount, 1);

    const named = await SubActionHandlers.Core.handleGetCommands(
      { variableName: "myCommands" },
      ctx,
    );
    assert.equal(named.success, true);
    assert.equal(named.variables.myCommands.length, 2);
    assert.deepEqual(calls, ["tenant-a", "tenant-a"]);
  } finally {
    bindAutomationHostServices({ commandsList: undefined });
  }
});
