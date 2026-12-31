import assert from "node:assert/strict";
import test from "node:test";
import { SubActionExecutor } from "../apps/streamweaver/dist/automation/SubActionExecutor.js";

// The legacy default used to log "Unknown sub-action type" and return
// success, so registry-advertised ids with no handler yet (7001-9002:
// voice command, AI memory, for loop, arrays, pokemon list/show/trade,
// welcome wagon) and any other unrouted type silently did nothing while
// the automation reported it ran. Unrouted must fail plainly; routed and
// disabled sub-actions keep their existing behavior.
test("unknown sub-action type fails plainly instead of fake success", async () => {
  const executor = new SubActionExecutor();
  const ctx = { tenantId: "tenant-a", userName: "chatter", variables: {}, args: {} };

  // 7001 (Process Voice Command) is routed but unbound here, so it
  // fails plainly; 999999 is not a known type at all.
  assert.equal(
    await executor.executeSubAction({ id: "a", type: 7001, enabled: true }, ctx),
    false,
  );
  assert.equal(
    await executor.executeSubAction({ id: "b", type: 999999, enabled: true }, ctx),
    false,
  );
});

test("routed and disabled sub-actions are unchanged", async () => {
  const executor = new SubActionExecutor();
  const ctx = { tenantId: "tenant-a", userName: "chatter", variables: {}, args: {} };

  // COMMENT (1009) is routed and succeeds.
  assert.equal(
    await executor.executeSubAction(
      { id: "c", type: 1009, enabled: true, comment: "note" },
      ctx,
    ),
    true,
  );
  // A disabled sub-action is skipped, whatever its type.
  assert.equal(
    await executor.executeSubAction({ id: "d", type: 7001, enabled: false }, ctx),
    true,
  );
});
