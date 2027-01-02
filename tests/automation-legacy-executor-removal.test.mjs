import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { SubActionExecutor } from "../apps/streamweaver/dist/automation/SubActionExecutor.js";

// The legacy executor switch duplicated eight types that are already
// routed earlier in executeSubAction to real handlers (send message,
// wait, set argument, set/get global variable, HTTP request, write to
// file, get user info), so its private methods were unreachable dead
// code. Two of them were fake-success placeholders: executeSendMessage
// only logged, and executeGetUserInfo invented mock user data with an
// example.com avatar. They are removed; unknown types still fail
// plainly and routed types keep their real handlers.
const source = readFileSync(
  new URL(
    "../apps/streamweaver/src/automation/SubActionExecutor.ts",
    import.meta.url,
  ),
  "utf8",
);

test("dead legacy executor methods are gone", () => {
  for (const name of [
    "executeLegacySubAction",
    "executeSendMessage",
    "executeWait",
    "executeSetArgument",
    "executeSetGlobalVar",
    "executeGetGlobalVar",
    "executeHttpRequest",
    "executeWriteToFile",
    "executeGetUserInfo",
    "example.com/avatar",
  ]) {
    assert.equal(source.includes(name), false, `${name} should be removed`);
  }
});

test("unknown type still fails plainly, routed comment still succeeds", async () => {
  const executor = new SubActionExecutor();
  const ctx = { tenantId: "tenant-a", userName: "chatter", variables: {}, args: {} };
  assert.equal(
    await executor.executeSubAction({ id: "a", type: 999999, enabled: true }, ctx),
    false,
  );
  assert.equal(
    await executor.executeSubAction(
      { id: "b", type: 1009, enabled: true, comment: "note" },
      ctx,
    ),
    true,
  );
});
