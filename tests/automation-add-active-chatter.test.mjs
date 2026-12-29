import assert from "node:assert/strict";
import test from "node:test";
import { SubActionExecutor } from "../apps/streamweaver/dist/automation/SubActionExecutor.js";

// Registry id 7002 (Add Active Chatter) was advertised in
// SubActionRegistry with handler name handleAddActiveChatter but had
// no SubActionType and no executor route, so an automation using it
// did nothing. The list is kept in the tenant `activeChatters`
// global variable (comma-joined) for voice matching.
test("add active chatter builds a deduped, most-recent-last list", async () => {
  const executor = new SubActionExecutor();
  const ctx = { tenantId: "tenant-chatter-a", userName: "TriggerUser", variables: {}, args: {} };
  const add = (username) =>
    executor.executeSubAction({ id: "add", type: 7002, enabled: true, username }, ctx);

  assert.equal(await add("@Alice"), true);
  assert.deepEqual(ctx.variables.activeChatters, ["Alice"]);
  assert.equal(ctx.variables.activeChatterCount, 1);
  assert.equal(ctx.variables.activeChatter, "Alice");

  assert.equal(await add("bob"), true);
  // Repeat chatter, different case: no duplicate, moves to the end.
  assert.equal(await add("ALICE"), true);
  assert.deepEqual(ctx.variables.activeChatters, ["bob", "ALICE"]);

  // The registry placeholder %user% resolves to the triggering chatter.
  assert.equal(await add("%user%"), true);
  assert.deepEqual(ctx.variables.activeChatters, ["bob", "ALICE", "TriggerUser"]);

  // The list is readable back as the activeChatters global variable,
  // which is what a later automation (voice matching) consumes.
  const readCtx = { tenantId: "tenant-chatter-a", variables: {}, args: {} };
  assert.equal(
    await executor.executeSubAction(
      { id: "get", type: 121, enabled: true, variableName: "activeChatters", destinationVariable: "seen" },
      readCtx,
    ),
    true,
  );
  assert.equal(readCtx.variables.seen, "bob,ALICE,TriggerUser");
});

test("add active chatter fails plainly with no username and caps the list", async () => {
  const executor = new SubActionExecutor();
  const ctx = { tenantId: "tenant-chatter-b", variables: {}, args: {} };

  // No username and no triggering user: plain failure, nothing stored.
  assert.equal(
    await executor.executeSubAction({ id: "add", type: 7002, enabled: true, username: "" }, ctx),
    false,
  );
  assert.equal(
    await executor.executeSubAction({ id: "add", type: 7002, enabled: true, username: "%missing%" }, ctx),
    false,
  );

  // Seed 100 names through the global variable, then one more add
  // keeps only the 100 most recent.
  const seed = Array.from({ length: 100 }, (_, i) => `user${i}`).join(",");
  assert.equal(
    await executor.executeSubAction(
      { id: "seed", type: 122, enabled: true, variableName: "activeChatters", value: seed },
      ctx,
    ),
    true,
  );
  assert.equal(
    await executor.executeSubAction({ id: "add", type: 7002, enabled: true, username: "newcomer" }, ctx),
    true,
  );
  assert.equal(ctx.variables.activeChatterCount, 100);
  assert.equal(ctx.variables.activeChatters[0], "user1");
  assert.equal(ctx.variables.activeChatters[99], "newcomer");
});
