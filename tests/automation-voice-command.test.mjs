import assert from "node:assert/strict";
import test from "node:test";
import { SubActionExecutor } from "../apps/streamweaver/dist/automation/SubActionExecutor.js";
import { bindAutomationHostServices } from "../apps/streamweaver/dist/automation/automation-host.js";

// Registry id 7001 (Process Voice Command) was advertised with a
// required transcription field, but had no SubActionType, no
// handler, and no executor route, so automations using it did
// nothing. It now matches the transcription against the tenant's
// real enabled commands (the same list GET_COMMANDS reads) and
// names an active chatter mentioned in the remainder.
bindAutomationHostServices({
  commandsList: () => [
    { command: "!shoutout", enabled: true },
    { command: "!shout", enabled: true },
    { command: "!old", enabled: false },
  ],
});

test("voice command matches longest enabled command and active chatter", async () => {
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
  assert.equal(ctx.variables.voiceCommandName, "shoutout");
  assert.equal(ctx.variables.voiceRawInput, "@misty please");
  assert.equal(ctx.variables.voiceTargetUser, "Misty");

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
  assert.equal(byVar.variables.voiceTargetUser, "");
});

test("voice command fails plainly with no match or no transcription", async () => {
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
});
