import assert from "node:assert/strict";
import test from "node:test";
import { SubActionExecutor } from "../apps/streamweaver/dist/automation/SubActionExecutor.js";
import {
  bindAutomationHostServices,
  runWithAutomationContext,
} from "../apps/streamweaver/dist/automation/automation-host.js";

// Registry ids 7010 (AI Conversation with Memory) and 7011 (Clear
// User Memory) were advertised with username/message/personality
// fields, but had no SubActionType, no handler, and no executor
// route, so automations using them did nothing. 7010 now runs one
// turn through the SPMT community assistant with remember=true on a
// stable per-user conversation id; 7011 rotates that conversation's
// generation in the user's persisted variables so the next turn
// starts fresh (no server-side delete road exists, so the old
// conversation is orphaned, never read again).

test("ai memory conversation fails plainly unbound, then replies with memory", async () => {
  const executor = new SubActionExecutor();
  const ctx = {
    tenantId: "tenant-ai-a",
    user: "Misty",
    message: "hello again",
    variables: {},
    args: {},
  };
  const turn = {
    id: "ai",
    type: 7010,
    enabled: true,
    username: "%user%",
    message: "%message%",
  };
  // Unbound host: no AI road, no invented reply.
  assert.equal(
    await runWithAutomationContext(
      { tenantId: "tenant-ai-a", username: "Misty", userId: "user-misty" },
      () => executor.executeSubAction(turn, ctx),
    ),
    false,
  );
  assert.equal(ctx.variables.aiResponse, undefined);

  const seen = [];
  bindAutomationHostServices({
    aiMemoryConversation: async (tenantId, request) => {
      seen.push({ tenantId, ...request });
      return { text: "Welcome back, Misty.", jobId: "job-1" };
    },
  });

  assert.equal(
    await runWithAutomationContext(
      { tenantId: "tenant-ai-a", username: "Misty", userId: "user-misty" },
      () => executor.executeSubAction(turn, ctx),
    ),
    true,
  );
  assert.equal(ctx.variables.aiResponse, "Welcome back, Misty.");
  assert.equal(
    ctx.variables.aiConversationId,
    "streamweaver:automation-memory:misty:0",
  );
  assert.equal(seen[0].userId, "user-misty");
  assert.equal(seen[0].message, "hello again");

  // Another username has no identity road and fails plainly.
  assert.equal(
    await runWithAutomationContext(
      { tenantId: "tenant-ai-a", username: "Misty", userId: "user-misty" },
      () =>
        executor.executeSubAction(
          { ...turn, username: "Brock" },
          { ...ctx, variables: {} },
        ),
    ),
    false,
  );
  assert.equal(seen.length, 1);
});

test("clear user memory rotates the conversation generation", async () => {
  const executor = new SubActionExecutor();
  const ctx = {
    tenantId: "tenant-ai-b",
    user: "Misty",
    message: "remember this",
    variables: {},
    args: {},
  };
  const seen = [];
  bindAutomationHostServices({
    aiMemoryConversation: async (tenantId, request) => {
      seen.push(request.conversationId);
      return { text: "ok", jobId: "job-2" };
    },
  });
  const run = (subAction) =>
    runWithAutomationContext(
      { tenantId: "tenant-ai-b", username: "Misty", userId: "user-misty" },
      () => executor.executeSubAction(subAction, ctx),
    );

  assert.equal(
    await run({ id: "ai", type: 7010, enabled: true, username: "Misty", message: "hi" }),
    true,
  );
  assert.equal(seen[0], "streamweaver:automation-memory:misty:0");

  assert.equal(
    await run({ id: "clear", type: 7011, enabled: true, username: "Misty" }),
    true,
  );
  assert.equal(ctx.variables.aiMemoryGeneration, 1);

  assert.equal(
    await run({ id: "ai", type: 7010, enabled: true, username: "Misty", message: "hi again" }),
    true,
  );
  assert.equal(seen[1], "streamweaver:automation-memory:misty:1");
});
