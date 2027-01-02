import assert from "node:assert/strict";
import test from "node:test";
import { AutomationEngine } from "../apps/streamweaver/dist/automation/AutomationEngine.js";
import { SubActionExecutor } from "../apps/streamweaver/dist/automation/SubActionExecutor.js";
import { bindAutomationHostServices } from "../apps/streamweaver/dist/automation/automation-host.js";
import { GrantType, SubActionType, TriggerType } from "../apps/streamweaver/dist/automation/types.js";

// Registry id 7001 (Process Voice Command) matches a transcription
// against the tenant's real enabled commands (the same list
// GET_COMMANDS reads), names an active chatter mentioned in the
// remainder, and executes the matched command through the tenant
// engine's existing command road by command id.
const dispatched = [];
function bindHost() {
  bindAutomationHostServices({
    commandsList: () => [
      { id: "cmd-shoutout", command: "!shoutout", enabled: true },
      { id: "cmd-shout", command: "!shout", enabled: true },
      { id: "cmd-noaction", command: "!noaction", enabled: true },
      { id: "cmd-old", command: "!old", enabled: false },
    ],
    executeCommand: async (tenantId, request) => {
      dispatched.push({ tenantId, ...request });
      if (request.commandId === "cmd-noaction") {
        return {
          executed: false,
          actionCount: 0,
          reason: "Process Voice Command: !noaction has no enabled action, so nothing was executed.",
        };
      }
      return { executed: true, actionCount: request.commandId === "cmd-shoutout" ? 2 : 1 };
    },
  });
}
bindHost();

test("voice command matches longest enabled command, names the chatter, and executes it", async () => {
  dispatched.length = 0;
  const executor = new SubActionExecutor();
  const ctx = {
    tenantId: "tenant-voice-a",
    userName: "Commander",
    variables: { activeChatters: ["Misty", "Brock"] },
    args: {},
  };
  assert.equal(
    await executor.executeSubAction(
      { id: "voice", type: 7001, enabled: true, transcription: "Shoutout @Misty please!" },
      ctx,
    ),
    true,
  );
  assert.equal(ctx.variables.voiceMatched, true);
  assert.equal(ctx.variables.voiceCommand, "!shoutout");
  assert.equal(ctx.variables.voiceCommandId, "cmd-shoutout");
  assert.equal(ctx.variables.voiceCommandName, "shoutout");
  assert.equal(ctx.variables.voiceRawInput, "@misty please");
  assert.equal(ctx.variables.voiceTargetUser, "Misty");
  assert.equal(ctx.variables.voiceExecuted, true);
  assert.equal(ctx.variables.voiceActionCount, 2);
  // Argument casing survives dispatch, and the tenant, speaker, and
  // internal voice platform travel with the execution request.
  assert.deepEqual(dispatched, [{
    tenantId: "tenant-voice-a",
    commandId: "cmd-shoutout",
    user: "Commander",
    message: "!shoutout @Misty please",
    platform: "voice",
    actionStack: [],
  }]);

  // %transcription% resolves from the execution variables.
  const byVar = {
    tenantId: "tenant-voice-a",
    userName: "Commander",
    variables: { transcription: "shout hello" },
    args: {},
  };
  assert.equal(
    await executor.executeSubAction(
      { id: "voice", type: 7001, enabled: true, transcription: "%transcription%" },
      byVar,
    ),
    true,
  );
  assert.equal(byVar.variables.voiceCommand, "!shout");
  assert.equal(byVar.variables.voiceExecuted, true);
  assert.equal(byVar.variables.voiceTargetUser, "");
  assert.equal(dispatched[1].message, "!shout hello");
});

test("voice command fails plainly with no match, no transcription, or no execution", async () => {
  const executor = new SubActionExecutor();

  // Disabled commands never match, and no command is invented.
  const disabled = { tenantId: "tenant-voice-b", userName: "Commander", variables: {}, args: {} };
  assert.equal(
    await executor.executeSubAction(
      { id: "voice", type: 7001, enabled: true, transcription: "old thing" },
      disabled,
    ),
    false,
  );
  assert.equal(disabled.variables.voiceMatched, false);
  assert.equal(disabled.variables.voiceCommand, undefined);

  const empty = { tenantId: "tenant-voice-b", userName: "Commander", variables: {}, args: {} };
  assert.equal(
    await executor.executeSubAction({ id: "voice", type: 7001, enabled: true }, empty),
    false,
  );

  // A match whose command cannot execute is a plain failure, never a
  // match reported as an execution.
  const noAction = { tenantId: "tenant-voice-b", userName: "Commander", variables: {}, args: {} };
  assert.equal(
    await executor.executeSubAction(
      { id: "voice", type: 7001, enabled: true, transcription: "noaction now" },
      noAction,
    ),
    false,
  );
  assert.equal(noAction.variables.voiceMatched, true);
  assert.equal(noAction.variables.voiceExecuted, false);
  assert.equal(noAction.variables.voiceActionCount, 0);

  // An unbound execution road fails plainly the same way.
  bindAutomationHostServices({ executeCommand: undefined });
  try {
    const unbound = { tenantId: "tenant-voice-b", userName: "Commander", variables: {}, args: {} };
    assert.equal(
      await executor.executeSubAction(
        { id: "voice", type: 7001, enabled: true, transcription: "shout hello" },
        unbound,
      ),
      false,
    );
    assert.equal(unbound.variables.voiceMatched, true);
    assert.equal(unbound.variables.voiceExecuted, false);
  } finally {
    bindHost();
  }
});

test("engine executes a matched command by id with grant, cooldown, and recursion guards", async () => {
  const engine = new AutomationEngine();
  const seed = (config) => {
    const command = engine.getCommandManager().createCommand(config);
    engine.getActionManager().createAction({
      name: `${config.name} action`,
      triggers: [{ id: `trigger-${command.id}`, type: TriggerType.COMMAND, enabled: true, commandId: command.id }],
      subActions: [{ id: `sub-${command.id}`, type: SubActionType.COMMENT, enabled: true, index: 0, text: "ran" }],
    });
    return command;
  };
  const hello = seed({ name: "Hello", command: "!hello", globalCooldown: 60 });
  const locked = seed({
    name: "Locked",
    command: "!locked",
    grantType: GrantType.SPECIFIC_USERS_GROUPS,
    permittedUsers: [],
    permittedGroups: [],
  });
  const orphan = engine.getCommandManager().createCommand({ name: "Orphan", command: "!orphan" });
  const event = (message, extra = {}) => ({
    type: "command", platform: "voice", user: "Commander", message, tenantId: "tenant-voice-c", ...extra,
  });

  assert.deepEqual(
    await engine.executeCommandById(hello.id, event("!hello there")),
    { executed: true, actionCount: 1 },
  );
  // The chat road's cooldown applies to voice dispatch too.
  const cooled = await engine.executeCommandById(hello.id, event("!hello again"));
  assert.equal(cooled.executed, false);
  assert.match(cooled.reason, /on cooldown/);
  // Grant rules and the no-enabled-action case fail plainly.
  const denied = await engine.executeCommandById(locked.id, event("!locked"));
  assert.equal(denied.executed, false);
  assert.match(denied.reason, /not permitted/);
  const noAction = await engine.executeCommandById(orphan.id, event("!orphan"));
  assert.equal(noAction.executed, false);
  assert.match(noAction.reason, /no enabled action/);
  // A voice dispatch already on the stack cannot recurse into itself.
  const recursive = await engine.executeCommandById(
    locked.id,
    event("!locked", { actionStack: [`voice-command:${locked.id}`] }),
  );
  assert.equal(recursive.executed, false);
  assert.match(recursive.reason, /recursive voice dispatch/);
});
