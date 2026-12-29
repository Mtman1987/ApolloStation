import test from "node:test";
import assert from "node:assert/strict";
import { SpmtApiError, SpmtClient } from "../packages/sdk/dist/index.js";

test("SDK preserves the API reason for a request conflict without exposing an HTML response", async () => {
  const body = JSON.stringify({ error: "conflict", message: "Free hosted-worker-minutes allowance reached" });
  const client = new SpmtClient({ baseUrl: "https://spmt.test", appId: "hearmeout", fetchImpl: async () => new Response(body, { status: 409 }) });
  await assert.rejects(() => client.request("/v1/jobs"), error => error instanceof SpmtApiError && error.status === 409 && error.message === "SPMT API request failed with status 409: Free hosted-worker-minutes allowance reached" && error.responseBody === body);
  for (const response of ["<html>Proxy failed</html>", "null", "{}", '{"message":{}}']) assert.equal(new SpmtApiError(502, response).message, "SPMT API request failed with status 502");
});

test("SDK refreshes an expired service token when the API returns plain-text auth errors", async () => {
  const seen = [];
  let tokenCalls = 0;
  const client = new SpmtClient({
    baseUrl: "https://spmt.test",
    appId: "chat-gateway",
    getAccessToken: (forceRefresh = false) => {
      tokenCalls += 1;
      return forceRefresh ? "fresh-service-token" : "cached-service-token";
    },
    fetchImpl: async (_url, init) => {
      const authorization = new Headers(init.headers).get("authorization");
      seen.push(authorization);
      if (authorization === "Bearer cached-service-token") {
        return new Response("Access token is invalid or expired", { status: 403 });
      }
      return Response.json({ ok: true });
    },
  });
  assert.deepEqual(await client.request("/v1/execution/workers"), { ok: true });
  assert.deepEqual(seen, ["Bearer cached-service-token", "Bearer fresh-service-token"]);
  assert.equal(tokenCalls, 2);
});

test("SDK default transport keeps the browser fetch receiver for room and workspace requests", async (t) => {
  const seen = [];
  // Native browser fetch rejects a client instance as its receiver; Node fetch
  // and arrow-function test doubles do not enforce that browser requirement.
  t.mock.method(globalThis, "fetch", async function (url, init) {
    if (this !== globalThis) throw new TypeError("Failed to execute 'fetch' on 'Window': Illegal invocation");
    seen.push({ url, init });
    const path = new URL(url).pathname;
    if (path === "/v1/session") return Response.json({ tenantIds: ["tenant-1"] });
    if (path === "/v1/workspace/profile") return Response.json({ revision: 1, dockSlots: [null, null, null] });
    if (init.method === "DELETE") return Response.json({ roomId: "builder", deleted: true });
    return Response.json([{ roomId: "builder" }]);
  });
  const client = new SpmtClient({ baseUrl: "https://apollo.test", appId: "spacemountain" });
  assert.deepEqual((await client.getSession()).tenantIds, ["tenant-1"]);
  assert.equal((await client.listSimulationRooms("tenant-1"))[0].roomId, "builder");
  assert.equal((await client.listSimulationRoomEvents("tenant-1", { roomId: "builder" }))[0].roomId, "builder");
  const workspace = await client.getWorkspaceProfile("tenant-1");
  await client.updateWorkspaceProfile("tenant-1", workspace.revision, { dockSlots: ["/simulation-rooms?roomId=builder", null, null] });
  assert.equal((await client.deleteSimulationRoom("tenant-1", "builder", "delete-1")).deleted, true);
  assert.equal(seen.length, 6);
  for (const { init } of seen.slice(1)) assert.equal(new Headers(init.headers).get("x-spmt-tenant"), "tenant-1");
  assert.equal(new Headers(seen.at(-1).init.headers).get("idempotency-key"), "delete-1");
});

test("SDK uses documented app/tenant/correlation headers and bearer auth", async () => {
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push({ url, init });
    return new Response(JSON.stringify({ eventId: "evt-1" }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const client = new SpmtClient({
    baseUrl: "https://green.spmt.test/",
    appId: "reference-app",
    fetchImpl,
    getAccessToken: () => "test-token",
  });

  const result = await client.publishEvent("tenant-1", "reference.ready", { ready: true }, "idem-1");
  assert.equal(result.eventId, "evt-1");
  assert.equal(seen.length, 1);
  const call = seen[0];
  assert.equal(call.url, "https://green.spmt.test/v1/events");
  const headers = new Headers(call.init.headers);
  assert.equal(headers.get("x-spmt-app"), "reference-app");
  assert.equal(headers.get("x-spmt-tenant"), "tenant-1");
  assert.equal(headers.get("authorization"), "Bearer test-token");
  assert.equal(headers.get("idempotency-key"), "idem-1");
});

test("SDK event reads use the documented scoped query contract", async () => {
  const seen = [];
  const client = new SpmtClient({
    baseUrl: "https://green.spmt.test",
    appId: "space-mountain",
    getAccessToken: () => "test-token",
    fetchImpl: async (url, init) => { seen.push({ url, init }); return new Response("[]", { status: 200, headers: { "content-type": "application/json" } }); },
  });
  await client.listEvents("tenant-1", { type: "app.ready", sourceAppId: "streamweaver", limit: 25 });
  const call = seen[0];
  const url = new URL(call.url);
  assert.equal(url.pathname, "/v1/events");
  assert.equal(url.searchParams.get("type"), "app.ready");
  assert.equal(url.searchParams.get("sourceAppId"), "streamweaver");
  assert.equal(url.searchParams.get("limit"), "25");
  const headers = new Headers(call.init.headers);
  assert.equal(headers.get("x-spmt-tenant"), "tenant-1");
});

test("SDK publishes and reads tenant-scoped Simulation Room events through the shared event API", async () => {
  const seen=[];
  const client=new SpmtClient({baseUrl:"https://green.spmt.test",appId:"overlay-bay",getAccessToken:()=>"test-token",fetchImpl:async(url,init={})=>{
    seen.push({url,init});
    if((init.method??"GET")==="POST")return Response.json({id:"event-1",tenantId:"tenant-1",sourceAppId:"overlay-bay",payload:JSON.parse(init.body).payload});
    return Response.json([
      {id:"event-1",tenantId:"tenant-1",sourceAppId:"overlay-bay",payload:{schemaVersion:1,roomId:"builder",lane:"overlay",direction:"preview",title:"Scene",body:"Rendered",occurredAt:"2026-09-05T00:00:00.000Z"}},
    ]);
  }});
  await client.publishSimulationRoomEvent("tenant-1",{roomId:"builder",lane:"overlay",direction:"preview",title:"Scene",body:"Rendered",data:{sceneId:"scene-1"},occurredAt:"2026-09-05T00:00:00.000Z"},"simulation-1");
  const published=JSON.parse(seen[0].init.body);
  assert.equal(published.roomId,"builder");
  assert.equal(new Headers(seen[0].init.headers).get("x-spmt-tenant"),"tenant-1");
  assert.equal(new URL(seen[0].url).pathname,"/v1/simulation-rooms/events");
  const listed=await client.listSimulationRoomEvents("tenant-1",{roomId:"builder",lane:"overlay"});
  assert.deepEqual(listed.map((event)=>event.id),["event-1"]);
  assert.equal(new URL(seen[1].url).pathname,"/v1/simulation-rooms/events");
  assert.equal(new URL(seen[1].url).searchParams.get("roomId"),"builder");
  assert.equal(new URL(seen[1].url).searchParams.get("lane"),"overlay");
  assert.throws(()=>client.publishSimulationRoomEvent("tenant-1",{roomId:"builder",lane:"app",direction:"preview",title:"Unsafe",body:"No",data:{access_token:"must-not-leak"}},"simulation-unsafe"),/credentials or secrets/);
});

test("deprecated Athena SDK names remain transition aliases for Stellar Core", async () => {
  const seen = [];
  const client = new SpmtClient({
    baseUrl: "https://green.spmt.test",
    appId: "legacy-reference-app",
    getAccessToken: () => "legacy-token",
    fetchImpl: async (url, init) => { seen.push({ url, init }); return new Response("[]", { status: 200, headers: { "content-type": "application/json" } }); },
  });
  await client.listAthenaContext("tenant-1", "user-1");
  await client.upsertAthenaContext("tenant-1", { text: "legacy context" });
  await client.listAthenaCommands();
  await client.upsertAthenaCommand({ id: "legacy.command" });
  assert.deepEqual(seen.map((call) => new URL(call.url).pathname), [
    "/v1/athena/context",
    "/v1/athena/context",
    "/v1/athena/commands",
    "/v1/athena/commands",
  ]);
  assert.deepEqual(seen.map((call) => call.init.method ?? "GET"), ["GET", "PUT", "GET", "PUT"]);
});

test("SDK request aborts a transport that never answers, at the client timeout", async () => {
  // The 2026-12-29 Chat Gateway failure shape: a half-open connection whose
  // fetch neither resolves nor rejects parked the reconcile loop forever.
  const client = new SpmtClient({
    baseUrl: "https://spmt.test",
    appId: "chat-gateway",
    requestTimeoutMs: 100,
    fetchImpl: (_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(init.signal.reason));
    }),
  });
  const started = Date.now();
  await assert.rejects(() => client.request("/v1/chat/twitch-bot-connections"), error => error?.name === "TimeoutError");
  assert.ok(Date.now() - started < 5_000, "the request must settle at the timeout, not hang");
});

test("SDK request honors a caller-provided signal over the client timeout", async () => {
  const caller = new AbortController();
  let seenSignal;
  const client = new SpmtClient({
    baseUrl: "https://spmt.test",
    appId: "chat-gateway",
    requestTimeoutMs: 100,
    fetchImpl: async (_url, init) => {
      seenSignal = init.signal;
      return Response.json({ ok: true });
    },
  });
  assert.deepEqual(await client.request("/v1/session", { signal: caller.signal }), { ok: true });
  assert.equal(seenSignal, caller.signal);
});

test("SDK request still succeeds for a slow-but-finite transport under the default timeout", async () => {
  const client = new SpmtClient({
    baseUrl: "https://spmt.test",
    appId: "chat-gateway",
    fetchImpl: async () => {
      await new Promise(resolve => setTimeout(resolve, 150));
      return Response.json({ ok: true });
    },
  });
  assert.deepEqual(await client.request("/v1/session"), { ok: true });
});
