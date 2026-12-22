import assert from "node:assert/strict";
import test from "node:test";
import { StellarCommunityAssistantRuntime } from "../apps/stellar-core/dist/index.js";
import { SpmtAssistantApi } from "../apps/spmt-service/dist/assistant-api.js";

test("Stellar community readiness and default job routing follow the configured hosted target", () => {
  const calls = { ready: [], created: [] };
  const jobs = {
    hasReadyWorker(input) { calls.ready.push(input); return input.executionTarget === "hosted"; },
    findIdempotent() { return undefined; },
    create(input) { calls.created.push(input); return { job: { id: "hosted-chat-job" }, duplicate: false }; },
  };
  const runtime = new StellarCommunityAssistantRuntime(jobs, { enabled: true, executionTarget: "hosted" });
  assert.deepEqual(runtime.status(), { availability: "available" });
  const accepted = runtime.accept({
    tenantId: "tenant-a", requestedByType: "user", requestedById: "user-a", userId: "user-a",
    message: "Use the hosted worker", callerAppId: "streamweaver", surface: "app",
    idempotencyKey: "hosted-chat-1", routingPreference: "automatic",
  });
  assert.equal(accepted.executionTarget, "hosted");
  assert.equal(calls.ready[0].executionTarget, "hosted");
  assert.equal(calls.created[0].executionTarget, "hosted");
});

test("speech status and accepted speech jobs use the configured hosted target", async () => {
  const readyChecks = [], created = [];
  const jobs = {
    hasReadyWorker(input) { readyChecks.push(input); return input.capabilityId === "stellar.speech.synthesize.v1" && input.executionTarget === "hosted"; },
    findIdempotent() { return undefined; },
    create(input) { created.push(input); return { job: { id: "hosted-speech-job" }, duplicate: false }; },
  };
  const api = new SpmtAssistantApi({
    store: { preferences: () => ({ voice: "kokoro:af_heart" }) },
    auth: { authorize: () => ({ actorType: "user", actorId: "user-a" }) },
    control: { getTenant: () => ({ status: "active" }), listInstalls: () => [{ appId: "streamweaver", enabled: true }] },
    jobs, assets: {}, enabled: true, executionTarget: "hosted", accessToken: () => "test-token",
  });
  const invoke = async (method, path, headers, body) => {
    let result;
    const request = {
      method, headers,
      async *[Symbol.asyncIterator]() { if (body !== undefined) yield Buffer.from(JSON.stringify(body)); },
    };
    const response = { writeHead(status, responseHeaders) { result = { status, headers: responseHeaders }; }, end(text) { result.body = JSON.parse(text); } };
    await api.handle(request, response, new URL("http://spmt.test" + path));
    return result;
  };
  const status = await invoke("GET", "/v1/assistant/speech/status", { "x-spmt-tenant": "tenant-a" });
  assert.equal(status.status, 200);
  assert.deepEqual(status.body, { synthesis: true, transcription: false });
  assert.ok(readyChecks.every(check => check.executionTarget === "hosted"));
  const accepted = await invoke("POST", "/v1/assistant/speech/synthesize", {
    "x-spmt-tenant": "tenant-a", "x-spmt-app": "streamweaver", "idempotency-key": "hosted-speech-1",
  }, { text: "Speak locally" });
  assert.equal(accepted.status, 202);
  assert.equal(created[0].executionTarget, "hosted");
  assert.equal(created[0].input.voice, "kokoro:af_heart");
});

test("worker token provider re-exchanges after invalidate (Node 1 restart 403)", async () => {
  const { createStellarWorkerTokenProvider } = await import("../apps/stellar-core/dist/worker.js");
  let exchanges = 0;
  const fetchImpl = async () => {
    exchanges += 1;
    return new Response(JSON.stringify({
      accessToken: `token-${exchanges}`,
      accessExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const provider = createStellarWorkerTokenProvider({
    spmtOrigin: "https://apollo-node-1.hostless.app", credential: "x".repeat(40), fetchImpl,
  });
  assert.equal(await provider(), "token-1");
  assert.equal(await provider(), "token-1", "cached while fresh");
  provider.invalidate();
  assert.equal(await provider(), "token-2", "re-exchanged after invalidate");
  assert.equal(exchanges, 2);
});

test("chat worker run survives a 403 claim and invalidates the token", async () => {
  const { StellarChatWorker } = await import("../apps/stellar-core/dist/worker.js");
  const { SpmtApiError } = await import("../packages/sdk/dist/index.js");
  let claims = 0, invalidations = 0;
  const client = {
    async claimAnyExecutionJob() {
      claims += 1;
      if (claims === 1) throw new SpmtApiError(403, JSON.stringify({ error: "unauthorized", message: "Access token is invalid or expired" }));
      return undefined;
    },
  };
  const worker = new StellarChatWorker(client, { async healthy() { return true; } }, {
    workerId: "stellar-test", executionTarget: "hosted",
    onAuthError: () => { invalidations += 1; },
  });
  const controller = new AbortController();
  const running = worker.run(controller.signal, 10);
  await new Promise((resolve) => setTimeout(resolve, 5_300));
  controller.abort();
  await running;
  assert.equal(invalidations, 1);
  assert.ok(claims >= 2, "polling continued after the 403 instead of crashing");
});
