import assert from "node:assert/strict";
import test from "node:test";
import { SubActionExecutor } from "../apps/streamweaver/dist/automation/SubActionExecutor.js";

// Registry id 7020 (For Loop) was advertised in SubActionRegistry
// with handler name handleForLoop but had no SubActionType and no
// executor route, so an automation using it did nothing. Nested
// steps already exist for IF/ELSE blocks; the loop reuses that
// shape: subActions run `iterations` times with the index variable
// (default loopIndex, 0-based) set before each pass.
test("for loop runs nested steps with a readable index", async () => {
  const executor = new SubActionExecutor();
  const ctx = { tenantId: "tenant-a", userName: "chatter", variables: { seen: "start" }, args: {} };

  assert.equal(
    await executor.executeSubAction(
      {
        id: "loop",
        type: 7020,
        enabled: true,
        iterations: 3,
        subActions: [
          { id: "mark", type: 123, enabled: true, index: 0, variableName: "seen", value: "%seen%-%loopIndex%" },
        ],
      },
      ctx,
    ),
    true,
  );
  assert.equal(ctx.variables.seen, "start-0-1-2");
  assert.equal(ctx.variables.loopIndex, 2);

  // Iteration count may come from a variable; custom index name works.
  ctx.variables.count = 2;
  assert.equal(
    await executor.executeSubAction(
      {
        id: "loop2",
        type: 7020,
        enabled: true,
        iterations: "%count%",
        indexVariable: "i",
        subActions: [
          { id: "mark2", type: 123, enabled: true, index: 0, variableName: "seen", value: "%seen%+%i%" },
        ],
      },
      ctx,
    ),
    true,
  );
  assert.equal(ctx.variables.seen, "start-0-1-2+0+1");
  assert.equal(ctx.variables.i, 1);
});

test("for loop fails plainly and honors BREAK", async () => {
  const executor = new SubActionExecutor();
  const ctx = { tenantId: "tenant-a", userName: "chatter", variables: {}, args: {} };
  const child = { id: "c", type: 1009, enabled: true, index: 0 };

  // No nested steps, and counts outside the registry 1..1000 range,
  // are configuration errors, not silent no-ops.
  assert.equal(
    await executor.executeSubAction({ id: "a", type: 7020, enabled: true, iterations: 3 }, ctx),
    false,
  );
  for (const iterations of [0, 1001, "many"]) {
    assert.equal(
      await executor.executeSubAction(
        { id: "b", type: 7020, enabled: true, iterations, subActions: [child] },
        ctx,
      ),
      false,
    );
  }

  // BREAK (124) inside the loop stops further passes and propagates.
  const breakCtx = { tenantId: "tenant-a", variables: { seen: "s" }, args: {} };
  assert.equal(
    await executor.executeSubAction(
      {
        id: "loop",
        type: 7020,
        enabled: true,
        iterations: 5,
        subActions: [
          { id: "mark", type: 123, enabled: true, index: 0, variableName: "seen", value: "%seen%-%loopIndex%" },
          { id: "stop", type: 124, enabled: true, index: 1 },
        ],
      },
      breakCtx,
    ),
    true,
  );
  assert.equal(breakCtx.variables.seen, "s-0");
  assert.equal(breakCtx.breakRequested, true);
});
