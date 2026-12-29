import assert from "node:assert/strict";
import test from "node:test";
import { SubActionExecutor } from "../apps/streamweaver/dist/automation/SubActionExecutor.js";
import { SubActionRegistry } from "../apps/streamweaver/dist/automation/subactions/SubActionRegistry.js";
import { SubActionType } from "../apps/streamweaver/dist/automation/types.js";

// GET_COMMANDS (1013), OBS_SET_MEDIA_SOURCE (322), and
// VOICE_REPLY_PROMPT (9101) already had a SubActionType and an executor
// route to a real handler, but no registry entry, so no automation
// could be built with them. They are now registered with the fields
// their handlers read.
const family = [
  [1013, "GET_COMMANDS", "handleGetCommands", ["variableName"]],
  [322, "OBS_SET_MEDIA_SOURCE", "handleOBSSetMediaSource", ["sourceName", "fileName", "connectionId"]],
  [9101, "VOICE_REPLY_PROMPT", "handleVoiceReplyPrompt", ["readbackTemplate", "voice", "waitMs", "recordMs", "autoSend", "useBot"]],
];

test("registry and types agree on the previously unregistered ids", () => {
  for (const [id, typeName, handler, fieldNames] of family) {
    assert.equal(SubActionType[typeName], id);
    const definition = SubActionRegistry.getDefinition(id);
    assert.ok(definition, `registry definition for ${id}`);
    assert.equal(definition.handler, handler);
    assert.deepEqual(definition.fields.map((field) => field.name), fieldNames);
  }
});

test("executor routes 322 and 9101 to handlers that fail plainly unbound", async () => {
  const executor = new SubActionExecutor();
  const ctx = { tenantId: "tenant-a", userName: "chatter", variables: {}, args: {} };
  // No OBS connection is registered in Apollo, and no broadcast road is
  // bound in this test, so both must report failure, never fake success.
  assert.equal(
    await executor.executeSubAction(
      { id: "obs", type: 322, enabled: true, sourceName: "Intro", fileName: "intro.mp4" },
      ctx,
    ),
    false,
  );
  assert.equal(
    await executor.executeSubAction({ id: "voice", type: 9101, enabled: true }, ctx),
    false,
  );
});
