import assert from "node:assert/strict";
import test from "node:test";
import { SpaceMountainShellController } from "../apps/spacemountain/dist/index.js";
import { SpaceMountainShellUi } from "../apps/spacemountain/dist/shell-ui-base.js";

const JOBS = [
  { id: "job-1", capabilityId: "stellar.chat", state: "queued", executionTarget: "hosted", updatedAt: "2027-01-02T00:00:00.000Z" },
  { id: "job-2", capabilityId: "stellar.chat", state: "running", executionTarget: "hosted", progress: { percent: 40, message: "Thinking" }, updatedAt: "2027-01-02T00:01:00.000Z" },
  { id: "job-3", capabilityId: "media.render", state: "succeeded", executionTarget: "companion", updatedAt: "2027-01-02T00:02:00.000Z" },
  { id: "job-4", capabilityId: "media.render", state: "failed", executionTarget: "hosted", error: { message: "Provider timed out" }, updatedAt: "2027-01-02T00:03:00.000Z" },
];

function fakeClient(overrides = {}) {
  const base = {
    getSession: async () => ({ actorType: "user", actorId: "user-1", tenantIds: ["tenant-a"], scopes: [] }),
    listProviderLinks: async () => [],
    getWorkspaceProfile: async () => ({ tenantId: "tenant-a", revision: 1, appearance: {}, dockSlots: [null, null, null] }),
    getTenantOverlayOutputs: async () => ({}),
    getXpBalance: async () => ({ tenantId: "tenant-a", userId: "user-1", balance: 0 }),
    listApps: async () => [],
    listInstalls: async () => [],
    listEntitlements: async () => [],
    getPersonalUsage: async () => ({ schemaVersion: 1, userId: "user-1", period: "2027-01", plan: { planId: "free", name: "Free", monthlyPriceUsd: 0, companionLocalProcessing: "fair-use" }, resources: [] }),
    listEvents: async () => [],
    listConversations: async () => [],
    listMessages: async () => [],
    listNotifications: async () => [],
    listStellarContext: async () => [{ id: "ctx-1", kind: "preference", sourceAppId: "streamweaver", text: "Prefers concise summaries", tags: ["style"], updatedAt: "2027-01-02T00:00:00.000Z" }],
    listStellarCapabilities: async () => [
      { id: "spmt.community-assistant", title: "Community Assistant", description: "Chat", availability: "available", requiredScopes: ["assistants:invoke"] },
      { id: "voice", title: "Voice", description: "Speech", availability: "unavailable", unavailableReason: "runtime not connected" },
    ],
    listExecutionJobs: async () => JOBS,
    request: async () => ({ options: [] }),
  };
  return { ...base, ...overrides };
}

function renderPanel(snapshot) {
  return SpaceMountainShellUi.prototype.stellar.call({ snapshot });
}

test("panel snapshot carries context, capabilities, and billed-user jobs; panel renders every state truthfully", async () => {
  let jobArgs;
  const controller = new SpaceMountainShellController(fakeClient({
    listExecutionJobs: async (tenantId, options) => { jobArgs = [tenantId, options]; return JOBS; },
  }));
  const snapshot = await controller.load({ tenantId: "tenant-a", userId: "user-1" });
  assert.deepEqual(jobArgs, ["tenant-a", { billedUserId: "user-1", limit: 20 }]);
  assert.equal(snapshot.stellar.context[0].text, "Prefers concise summaries");
  assert.equal(snapshot.stellar.jobs.length, 4);
  assert.equal(snapshot.sources.stellar.state, "ready");

  const html = renderPanel(snapshot);
  assert.match(html, /Prefers concise summaries/);
  assert.match(html, /AVAILABLE/);
  assert.match(html, /UNAVAILABLE/);
  assert.match(html, /runtime not connected/);
  for (const state of ["QUEUED", "RUNNING", "SUCCEEDED", "FAILED"]) assert.match(html, new RegExp(state));
  assert.match(html, /Thinking/);
  assert.match(html, /Provider timed out/);
});

test("job read failure degrades only the stellar source; older clients without the road read empty", async () => {
  const failing = new SpaceMountainShellController(fakeClient({
    listExecutionJobs: async () => { throw new Error("jobs unavailable"); },
  }));
  const degraded = await failing.load({ tenantId: "tenant-a", userId: "user-1" });
  assert.equal(degraded.sources.stellar.state, "degraded");
  assert.deepEqual(degraded.stellar.jobs, []);
  assert.equal(degraded.stellar.capabilities.length, 2);
  assert.match(renderPanel(degraded), /No execution jobs billed to you yet/);

  const legacy = fakeClient();
  delete legacy.listExecutionJobs;
  const snapshot = await new SpaceMountainShellController(legacy).load({ tenantId: "tenant-a", userId: "user-1" });
  assert.deepEqual(snapshot.stellar.jobs, []);
  assert.equal(snapshot.sources.stellar.state, "ready");
});

test("unknown job state is shown as itself, never as success", async () => {
  const snapshot = await new SpaceMountainShellController(fakeClient({
    listExecutionJobs: async () => [{ id: "job-x", capabilityId: "stellar.chat", state: "mystery", executionTarget: "hosted" }],
  })).load({ tenantId: "tenant-a", userId: "user-1" });
  const html = renderPanel(snapshot);
  assert.match(html, /data-job-state="mystery">MYSTERY/);
  assert.doesNotMatch(html, /data-job-state="mystery"[^>]*class="[^"]*available/);
});
