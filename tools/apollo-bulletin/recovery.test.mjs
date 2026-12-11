import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { rm } from "node:fs/promises";
import { createBulletinServer } from "./server.mjs";

test("restart converts persisted dispatching tasks to uncertain and never auto-resends", async () => {
  const previousCron = process.env.APOLLO_BULLETIN_USE_HOSTLESS_CRON;
  const previousBrowser = process.env.APOLLO_BULLETIN_ENABLE_BROWSER;
  const previousRequireTurso = process.env.APOLLO_BULLETIN_REQUIRE_TURSO;
  process.env.APOLLO_BULLETIN_USE_HOSTLESS_CRON = "1";
  delete process.env.APOLLO_BULLETIN_ENABLE_BROWSER;
  delete process.env.APOLLO_BULLETIN_REQUIRE_TURSO;
  let persisted = {
    tasks: [{
      id: "crash-window-task", name: "Crash-window task", prompt: "Never resend this",
      destination: "chatgpt", status: "dispatching", nextRunAt: null, lastDispatchAt: Date.now(),
      schedule: { type: "manual" },
    }],
    activity: [],
  };
  let dispatchCalls = 0;
  const store = {
    async loadQueue() { return structuredClone(persisted); },
    async saveQueue(value) { persisted = structuredClone(value); },
    async loadBrowserState() { return null; },
    async saveBrowserState() {},
  };
  const app = createBulletinServer({ port: 0, store, dispatch: async () => { dispatchCalls++; return { submitted: true, receipt: { reply: "sent" } }; } });
  try {
    const address = await app.listen(), origin = "http://127.0.0.1:" + address.port;
    const data = await (await fetch(origin + "/api/tasks")).json();
    assert.equal(data.tasks[0].status, "dispatch-uncertain");
    assert.equal(data.tasks[0].nextRunAt, null);
    assert.match(data.tasks[0].lastEvent, /outcome is unknown/);
    assert.ok(data.activity.some(item => item.event === "dispatch-interrupted-restart-no-retry" && item.taskId === "crash-window-task"));
    assert.equal(persisted.tasks[0].status, "dispatch-uncertain");
    const run = await fetch(origin + "/api/tasks/crash-window-task/run", { method: "POST" });
    assert.equal(run.status, 409);
    await run.text();
    await new Promise(resolve => setTimeout(resolve, 1100));
    assert.equal(dispatchCalls, 0);
  } finally {
    await app.close();
    if (previousCron === undefined) delete process.env.APOLLO_BULLETIN_USE_HOSTLESS_CRON; else process.env.APOLLO_BULLETIN_USE_HOSTLESS_CRON = previousCron;
    if (previousBrowser === undefined) delete process.env.APOLLO_BULLETIN_ENABLE_BROWSER; else process.env.APOLLO_BULLETIN_ENABLE_BROWSER = previousBrowser;
    if (previousRequireTurso === undefined) delete process.env.APOLLO_BULLETIN_REQUIRE_TURSO; else process.env.APOLLO_BULLETIN_REQUIRE_TURSO = previousRequireTurso;
  }
});

test("concurrent local queue writes do not collide on a shared temporary filename", async () => {
  const directory=await (await import("node:fs/promises")).mkdtemp(join((await import("node:os")).tmpdir(),"apollo-bulletin-save-race-"));
  const statePath=join(directory,"state.json");
  const app=createBulletinServer({statePath,port:0});
  try {
    const address=await app.listen(),origin="http://127.0.0.1:"+address.port;
    const make=label=>fetch(origin+"/api/tasks",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({name:label,prompt:"prompt",destination:"test-simulator",scheduleType:"manual"})});
    const responses=await Promise.all([make("Concurrent A"),make("Concurrent B")]);
    assert.deepEqual(responses.map(r=>r.status),[201,201]);
    const saved=JSON.parse(await (await import("node:fs/promises")).readFile(statePath,"utf8"));
    assert.equal(saved.tasks.length,2);
    assert.deepEqual(saved.tasks.map(t=>t.name).sort(),["Concurrent A","Concurrent B"]);
  } finally { await app.close(); await rm(directory,{recursive:true,force:true}); }
});

test("failed dispatch-intent persistence pauses before any external send", async () => {
  const priorCron=process.env.APOLLO_BULLETIN_USE_HOSTLESS_CRON;
  process.env.APOLLO_BULLETIN_USE_HOSTLESS_CRON="1";
  let persisted=null,failClaim=false,dispatchCalls=0;
  const store={
    async loadQueue(){return persisted;},
    async saveQueue(value){if(failClaim&&value.tasks.some(t=>t.status==="dispatching")){failClaim=false;throw new Error("Turso write unavailable");}persisted=structuredClone(value);},
    async loadBrowserState(){return null;},async saveBrowserState(){}
  };
  const app=createBulletinServer({port:0,store,dispatch:async()=>{dispatchCalls++;return{submitted:true,receipt:{reply:"sent"}};}});
  try {
    const address=await app.listen(),origin="http://127.0.0.1:"+address.port;
    const created=await fetch(origin+"/api/tasks",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({name:"Claim failure",prompt:"prompt",destination:"test-simulator",scheduleType:"manual"})});
    const {task}=await created.json();failClaim=true;
    const run=await fetch(origin+"/api/tasks/"+task.id+"/run",{method:"POST"});assert.equal(run.status,200);await run.text();
    for(let i=0;i<30;i++){await new Promise(resolve=>setTimeout(resolve,50));if(persisted?.tasks[0]?.status==="paused")break;}
    assert.equal(persisted.tasks[0].status,"paused");
    assert.match(persisted.tasks[0].lastEvent,/intent claim could not be persisted/);
    assert.ok(persisted.activity.some(item=>item.event==="dispatch-claim-persistence-failed"));
    assert.equal(dispatchCalls,0);
  } finally { await app.close(); if(priorCron===undefined)delete process.env.APOLLO_BULLETIN_USE_HOSTLESS_CRON;else process.env.APOLLO_BULLETIN_USE_HOSTLESS_CRON=priorCron; }
});


test("reviewed tasks resume with a continuation instead of replaying the original prompt", async () => {
  const priorCron=process.env.APOLLO_BULLETIN_USE_HOSTLESS_CRON,priorBrowser=process.env.APOLLO_BULLETIN_ENABLE_BROWSER,priorRequireTurso=process.env.APOLLO_BULLETIN_REQUIRE_TURSO;
  process.env.APOLLO_BULLETIN_USE_HOSTLESS_CRON="1";delete process.env.APOLLO_BULLETIN_ENABLE_BROWSER;delete process.env.APOLLO_BULLETIN_REQUIRE_TURSO;
  let persisted=null;const sentPrompts=[];
  const store={async loadQueue(){return persisted;},async saveQueue(value){persisted=structuredClone(value);},async loadBrowserState(){return null;},async saveBrowserState(){}};
  const app=createBulletinServer({port:0,store,dispatch:async task=>{sentPrompts.push(task.prompt);return{submitted:true,receipt:{reply:sentPrompts.length===1?task.reviewMarker:task.completionMarker}};}});
  try {
    const address=await app.listen(),origin="http://127.0.0.1:"+address.port;
    const created=await fetch(origin+"/api/tasks",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({name:"Reviewed continuation",prompt:"Inspect and repair the service",destination:"chatgpt",conversationUrl:"https://chatgpt.com/c/review-resume",scheduleType:"manual",maxCycles:1})});
    assert.equal(created.status,201);const {task}=await created.json();
    const first=await fetch(origin+"/api/tasks/"+task.id+"/run",{method:"POST"});assert.equal(first.status,200);await first.text();
    for(let i=0;i<50&&persisted?.tasks[0]?.status!=="awaiting_review";i++)await new Promise(resolve=>setTimeout(resolve,20));
    assert.equal(persisted.tasks[0].status,"awaiting_review");assert.match(persisted.tasks[0].prompt,/Continue the existing task in this exact conversation/);
    const resumed=await fetch(origin+"/api/tasks/"+task.id+"/resume",{method:"POST"});assert.equal(resumed.status,200);await resumed.text();
    for(let i=0;i<50&&persisted?.tasks[0]?.status!=="completed";i++)await new Promise(resolve=>setTimeout(resolve,20));
    assert.equal(persisted.tasks[0].status,"completed");assert.equal(sentPrompts.length,2);
    assert.match(sentPrompts[1],/^Continue the existing task in this exact conversation/);assert.equal(persisted.tasks[0].totalCycles,2);
  } finally {
    await app.close();
    if(priorCron===undefined)delete process.env.APOLLO_BULLETIN_USE_HOSTLESS_CRON;else process.env.APOLLO_BULLETIN_USE_HOSTLESS_CRON=priorCron;
    if(priorBrowser===undefined)delete process.env.APOLLO_BULLETIN_ENABLE_BROWSER;else process.env.APOLLO_BULLETIN_ENABLE_BROWSER=priorBrowser;
    if(priorRequireTurso===undefined)delete process.env.APOLLO_BULLETIN_REQUIRE_TURSO;else process.env.APOLLO_BULLETIN_REQUIRE_TURSO=priorRequireTurso;
  }
});

test("malformed task JSON returns HTTP 400", async () => {
  const store={async loadQueue(){return {tasks:[],activity:[]};},async saveQueue(){},async loadBrowserState(){return null;},async saveBrowserState(){}};
  const app=createBulletinServer({port:0,store});
  try {
    const address=await app.listen();
    const response=await fetch("http://127.0.0.1:"+address.port+"/api/tasks",{method:"POST",headers:{"content-type":"application/json"},body:"{"});
    assert.equal(response.status,400);assert.deepEqual(await response.json(),{error:"Request body must be valid JSON"});
  } finally { await app.close(); }
});

test("Hostless cron readiness requires a persisted completed tick, not only a configured token", async () => {
  const keys = ["APOLLO_BULLETIN_REQUIRE_TURSO","APOLLO_BULLETIN_USE_HOSTLESS_CRON","APOLLO_BULLETIN_CRON_TOKEN","APOLLO_BULLETIN_ENABLE_BROWSER","APOLLO_BULLETIN_OWNER_ACTOR_ID"];
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  process.env.APOLLO_BULLETIN_REQUIRE_TURSO = "1";
  process.env.APOLLO_BULLETIN_USE_HOSTLESS_CRON = "1";
  process.env.APOLLO_BULLETIN_CRON_TOKEN = "cron-health-test-token";
  process.env.APOLLO_BULLETIN_ENABLE_BROWSER = "0";
  delete process.env.APOLLO_BULLETIN_OWNER_ACTOR_ID;
  let persisted = { tasks: [], activity: [] };
  const leases = new Map();
  const store = {
    async loadQueue() { return structuredClone(persisted); },
    async saveQueue(value) { persisted = structuredClone(value); },
    async loadBrowserState() { return null; },
    async saveBrowserState() {},
    async ping() { return true; },
    async checkSignalPersistence() { return true; },
    async checkDispatcherLease() { return true; },
    async acquireLease(key, ownerId, at, ttlMs) {
      const current = leases.get(key);
      if (current && current.expiresAt > at && current.ownerId !== ownerId) return false;
      leases.set(key, { ownerId, expiresAt: at + ttlMs });
      return true;
    },
    async releaseLease(key, ownerId) {
      const current = leases.get(key);
      if (!current || current.ownerId !== ownerId) return false;
      leases.set(key, { ...current, expiresAt: 0 });
      return true;
    },
  };
  const app = createBulletinServer({ port: 0, store });
  try {
    const address = await app.listen();
    const origin = "http://127.0.0.1:" + address.port;
    const before = await fetch(origin + "/health/ready");
    assert.equal(before.status, 503);
    assert.equal((await before.json()).cron.lastTickStatus, "never");
    const denied = await fetch(origin + "/api/cron/tick", { method: "POST" });
    assert.equal(denied.status, 401);
    const wake = await fetch(origin + "/api/cron/tick", { method: "POST", headers: { authorization: "Bearer cron-health-test-token" } });
    assert.equal(wake.status, 202);
    assert.deepEqual(await wake.json(), { accepted: true });
    for (let attempt = 0; attempt < 50 && persisted.cron?.status !== "completed"; attempt++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(persisted.cron.status, "completed");
    const after = await fetch(origin + "/health/ready");
    assert.equal(after.status, 200);
    const proof = await after.json();
    assert.equal(proof.ready, true);
    assert.equal(proof.cronExecutionConfirmed, true);
    assert.equal(proof.cron.lastTickStatus, "completed");
    assert.equal(proof.cron.completedTicks, 1);
    assert.equal(proof.cron.lastTickProcessed, 0);
    assert.equal(proof.browserSessionReady, false, "browser sign-in remains a separate owner action");
    assert.equal("tasks" in proof, false, "public health must not expose queue contents");
  } finally {
    await app.close();
    for (const key of keys) { if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key]; }
  }
});

test("Bulletin widgets render scheduled times in the selected timezone and expose accessible status", async () => {
  const directory = await (await import("node:fs/promises")).mkdtemp(join((await import("node:os")).tmpdir(), "apollo-bulletin-widget-a11y-"));
  const store = { async loadQueue() { return { tasks: [], activity: [] }; }, async saveQueue() {}, async loadBrowserState() { return null; }, async saveBrowserState() {} };
  const app = createBulletinServer({ statePath: join(directory, "state.json"), port: 0, store });
  try {
    const address = await app.listen();
    const response = await fetch("http://127.0.0.1:" + address.port + "/widgets/scheduler");
    assert.equal(response.status, 200);
    const html = await response.text();
    assert.match(html, /function nextRun\(t\)/);
    assert.match(html, /timeZoneName:"short"/);
    assert.match(html, /aria-live="polite"/);
    assert.match(html, /min-height:44px/);
  } finally {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  }
});
test("submitted dispatch without a verified reply receipt is uncertain and never continued", async () => {
  const priorCron = process.env.APOLLO_BULLETIN_USE_HOSTLESS_CRON;
  const priorBrowser = process.env.APOLLO_BULLETIN_ENABLE_BROWSER;
  const priorRequireTurso = process.env.APOLLO_BULLETIN_REQUIRE_TURSO;
  process.env.APOLLO_BULLETIN_USE_HOSTLESS_CRON = "1";
  delete process.env.APOLLO_BULLETIN_ENABLE_BROWSER;
  delete process.env.APOLLO_BULLETIN_REQUIRE_TURSO;
  let persisted = null;
  let dispatchCalls = 0;
  const store = {
    async loadQueue() { return persisted; },
    async saveQueue(value) { persisted = structuredClone(value); },
    async loadBrowserState() { return null; },
    async saveBrowserState() {},
  };
  const app = createBulletinServer({ port: 0, store, dispatch: async () => { dispatchCalls += 1; return { submitted: true, reason: "missing receipt" }; } });
  try {
    const address = await app.listen();
    const origin = "http://127.0.0.1:" + address.port;
    const created = await fetch(origin + "/api/tasks", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "Missing receipt", prompt: "Do not duplicate this work", destination: "chatgpt", conversationUrl: "https://chatgpt.com/c/missing-receipt", scheduleType: "manual" }) });
    assert.equal(created.status, 201);
    const { task } = await created.json();
    const run = await fetch(origin + "/api/tasks/" + task.id + "/run", { method: "POST" });
    assert.equal(run.status, 200);
    await run.text();
    for (let attempt = 0; attempt < 50 && persisted?.tasks?.[0]?.status !== "dispatch-uncertain"; attempt++) await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(persisted.tasks[0].status, "dispatch-uncertain");
    assert.equal(persisted.tasks[0].nextRunAt, null);
    assert.ok(persisted.activity.some(item => item.event === "dispatch-receipt-missing-no-retry"));
    const retry = await fetch(origin + "/api/tasks/" + task.id + "/run", { method: "POST" });
    assert.equal(retry.status, 409);
    assert.equal(dispatchCalls, 1);
  } finally {
    await app.close();
    if (priorCron === undefined) delete process.env.APOLLO_BULLETIN_USE_HOSTLESS_CRON; else process.env.APOLLO_BULLETIN_USE_HOSTLESS_CRON = priorCron;
    if (priorBrowser === undefined) delete process.env.APOLLO_BULLETIN_ENABLE_BROWSER; else process.env.APOLLO_BULLETIN_ENABLE_BROWSER = priorBrowser;
    if (priorRequireTurso === undefined) delete process.env.APOLLO_BULLETIN_REQUIRE_TURSO; else process.env.APOLLO_BULLETIN_REQUIRE_TURSO = priorRequireTurso;
  }
});

test("an in-flight cron tick is not execution proof until its result is persisted", async () => {
  const keys = ["APOLLO_BULLETIN_REQUIRE_TURSO", "APOLLO_BULLETIN_USE_HOSTLESS_CRON", "APOLLO_BULLETIN_CRON_TOKEN", "APOLLO_BULLETIN_ENABLE_BROWSER"];
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  process.env.APOLLO_BULLETIN_REQUIRE_TURSO = "1";
  process.env.APOLLO_BULLETIN_USE_HOSTLESS_CRON = "1";
  process.env.APOLLO_BULLETIN_CRON_TOKEN = "cron-inflight-proof-token";
  delete process.env.APOLLO_BULLETIN_ENABLE_BROWSER;
  let persisted = {
    tasks: [{ id: "inflight-proof", name: "In-flight proof", prompt: "Run once", destination: "test-simulator", status: "scheduled", nextRunAt: Date.now() - 1_000, schedule: { type: "manual" } }],
    activity: [],
  };
  const leases = new Map();
  const store = {
    async loadQueue() { return structuredClone(persisted); },
    async saveQueue(value) { persisted = structuredClone(value); },
    async loadBrowserState() { return null; },
    async saveBrowserState() {},
    async ping() { return true; },
    async checkSignalPersistence() { return true; },
    async checkDispatcherLease() { return true; },
    async acquireLease(key, ownerId, at, ttlMs) {
      const current = leases.get(key);
      if (current && current.expiresAt > at && current.ownerId !== ownerId) return false;
      leases.set(key, { ownerId, expiresAt: at + ttlMs });
      return true;
    },
    async releaseLease(key, ownerId) {
      const current = leases.get(key);
      if (!current || current.ownerId !== ownerId) return false;
      leases.set(key, { ...current, expiresAt: 0 });
      return true;
    },
  };
  let releaseDispatch;
  let dispatchEntered = false;
  const dispatchGate = new Promise(resolve => { releaseDispatch = resolve; });
  const app = createBulletinServer({ port: 0, store, dispatch: async () => {
    dispatchEntered = true;
    await dispatchGate;
    return { submitted: true, receipt: { reply: "simulated receipt" } };
  } });
  try {
    const address = await app.listen();
    const origin = "http://127.0.0.1:" + address.port;
    const wake = await fetch(origin + "/api/cron/tick", { method: "POST", headers: { authorization: "Bearer cron-inflight-proof-token" } });
    assert.equal(wake.status, 202);
    for (let attempt = 0; attempt < 50 && !dispatchEntered; attempt++) await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(dispatchEntered, true, "the test tick must reach the delivery path");
    assert.equal(persisted.cron.status, "running");
    assert.equal(persisted.cron.inFlight, true);
    const inFlight = await fetch(origin + "/health/ready");
    assert.equal(inFlight.status, 503);
    const inFlightProof = await inFlight.json();
    assert.equal(inFlightProof.cronExecutionConfirmed, false);
    assert.equal(inFlightProof.cron.lastTickStatus, "running");
    releaseDispatch();
    for (let attempt = 0; attempt < 50 && persisted.cron?.status !== "completed"; attempt++) await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(persisted.cron.status, "completed");
    const completed = await fetch(origin + "/health/ready");
    assert.equal(completed.status, 200);
    const completedProof = await completed.json();
    assert.equal(completedProof.cronExecutionConfirmed, true);
    assert.equal(completedProof.cron.lastTickStatus, "completed");
  } finally {
    releaseDispatch();
    await app.close();
    for (const key of keys) { if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key]; }
  }
});

test("unknown task destinations are rejected instead of silently targeting live ChatGPT", async () => {
  const keys = ["APOLLO_BULLETIN_ENABLE_BROWSER", "APOLLO_BULLETIN_USE_HOSTLESS_CRON", "APOLLO_BULLETIN_REQUIRE_TURSO"];
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  delete process.env.APOLLO_BULLETIN_ENABLE_BROWSER;
  delete process.env.APOLLO_BULLETIN_USE_HOSTLESS_CRON;
  delete process.env.APOLLO_BULLETIN_REQUIRE_TURSO;
  const directory = await (await import("node:fs/promises")).mkdtemp(join((await import("node:os")).tmpdir(), "apollo-bulletin-destination-"));
  let persisted = { tasks: [], activity: [] };
  const store = {
    async loadQueue() { return structuredClone(persisted); },
    async saveQueue(value) { persisted = structuredClone(value); },
    async loadBrowserState() { return null; },
    async saveBrowserState() {},
  };
  const app = createBulletinServer({ statePath: join(directory, "state.json"), port: 0, store });
  try {
    const address = await app.listen();
    const response = await fetch("http://127.0.0.1:" + address.port + "/api/tasks", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Typo target", prompt: "Must not be sent to a live service", destination: "chatgpt-simualtor", scheduleType: "manual" }),
    });
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, /Destination must be chatgpt or test-simulator/);
    assert.equal(persisted.tasks.length, 0);
  } finally {
    await app.close();
    await rm(directory, { recursive: true, force: true });
    for (const key of keys) { if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key]; }
  }
});

test("server completes a ChatGPT task when the browser observed a marker beyond the stored reply limit", async () => {
  const keys = ["APOLLO_BULLETIN_USE_HOSTLESS_CRON", "APOLLO_BULLETIN_CRON_TOKEN", "APOLLO_BULLETIN_ENABLE_BROWSER", "APOLLO_BULLETIN_REQUIRE_TURSO"];
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  process.env.APOLLO_BULLETIN_USE_HOSTLESS_CRON = "1";
  delete process.env.APOLLO_BULLETIN_CRON_TOKEN;
  delete process.env.APOLLO_BULLETIN_ENABLE_BROWSER;
  delete process.env.APOLLO_BULLETIN_REQUIRE_TURSO;

  let persisted = { tasks: [], activity: [] };
  const store = {
    async loadQueue() { return structuredClone(persisted); },
    async saveQueue(value) { persisted = structuredClone(value); },
  };
  const app = createBulletinServer({
    port: 0,
    store,
    dispatch: async () => ({
      submitted: true,
      receipt: { reply: "x".repeat(12000), completionMarkerObserved: true },
    }),
  });
  try {
    const address = await app.listen();
    const origin = "http://127.0.0.1:" + address.port;
    const created = await fetch(origin + "/api/tasks", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "Long response completion",
        prompt: "Finish the task and report completion",
        destination: "chatgpt",
        conversationUrl: "https://chatgpt.com/c/long-response-completion",
        scheduleType: "manual",
      }),
    });
    assert.equal(created.status, 201);
    const { task } = await created.json();
    const run = await fetch(origin + "/api/tasks/" + task.id + "/run", { method: "POST" });
    assert.equal(run.status, 200);
    await run.text();
    for (let attempt = 0; attempt < 100 && persisted.tasks[0].status !== "completed"; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(persisted.tasks[0].status, "completed");
    assert.equal(persisted.tasks[0].totalCycles, 1);
    assert.ok(persisted.activity.some(item => item.event === "task-completion-marker-observed"));
  } finally {
    await app.close();
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
});

test("readiness fails when the durable queue row disappears despite a recent in-memory cron success", async () => {
  const keys = ["APOLLO_BULLETIN_REQUIRE_TURSO","APOLLO_BULLETIN_USE_HOSTLESS_CRON","APOLLO_BULLETIN_CRON_TOKEN","APOLLO_BULLETIN_ENABLE_BROWSER"];
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  process.env.APOLLO_BULLETIN_REQUIRE_TURSO = "1";
  process.env.APOLLO_BULLETIN_USE_HOSTLESS_CRON = "1";
  process.env.APOLLO_BULLETIN_CRON_TOKEN = "cron-missing-row-test-token";
  process.env.APOLLO_BULLETIN_ENABLE_BROWSER = "0";
  let persisted = { tasks:[], activity:[], cron:{ status:"completed", lastTickCompletedAt:Date.now()-1000, completedTicks:1, failedTicks:0, inFlight:false } };
  const leases = new Map();
  const store = {
    async loadQueue() { return persisted ? structuredClone(persisted) : null; },
    async saveQueue(value) { persisted = structuredClone(value); },
    async loadBrowserState() { return null; },
    async saveBrowserState() {},
    async ping() { return true; },
    async checkSignalPersistence() { return true; },
    async checkDispatcherLease() { return true; },
    async acquireLease(key, ownerId, at, ttlMs) {
      const current = leases.get(key);
      if (current && current.expiresAt > at && current.ownerId !== ownerId) return false;
      leases.set(key, { ownerId, expiresAt:at+ttlMs });
      return true;
    },
    async releaseLease(key, ownerId) {
      const current = leases.get(key);
      if (!current || current.ownerId !== ownerId) return false;
      leases.set(key, { ...current, expiresAt:0 });
      return true;
    },
  };
  const app = createBulletinServer({ port:0, store });
  try {
    const address = await app.listen();
    persisted = null;
    const response = await fetch("http://127.0.0.1:"+address.port+"/health/ready");
    assert.equal(response.status,503);
    const proof = await response.json();
    assert.equal(proof.persistenceReachable,false);
    assert.equal(proof.ready,false);
  } finally {
    await app.close();
    for (const key of keys) { if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key]; }
  }
});

test("readiness fails when dispatcher lease methods exist but live lease acquisition is refused", async () => {
  const keys = ["APOLLO_BULLETIN_REQUIRE_TURSO","APOLLO_BULLETIN_USE_HOSTLESS_CRON","APOLLO_BULLETIN_CRON_TOKEN","APOLLO_BULLETIN_ENABLE_BROWSER"];
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  process.env.APOLLO_BULLETIN_REQUIRE_TURSO = "1";
  process.env.APOLLO_BULLETIN_USE_HOSTLESS_CRON = "1";
  process.env.APOLLO_BULLETIN_CRON_TOKEN = "cron-lease-probe-test-token";
  process.env.APOLLO_BULLETIN_ENABLE_BROWSER = "0";
  let persisted = { tasks:[], activity:[], cron:{ status:"completed", lastTickCompletedAt:Date.now()-1000, completedTicks:1, failedTicks:0, inFlight:false } };
  const store = {
    async loadQueue() { return structuredClone(persisted); },
    async saveQueue(value) { persisted = structuredClone(value); },
    async loadBrowserState() { return null; },
    async saveBrowserState() {},
    async ping() { return true; },
    async checkSignalPersistence() { return true; },
    async checkDispatcherLease() { return true; },
    async acquireLease() { return true; },
    async releaseLease() { return true; },
    async checkDispatcherLease() { return false; },
  };
  const app = createBulletinServer({ port:0, store });
  try {
    const address = await app.listen();
    const response = await fetch("http://127.0.0.1:"+address.port+"/health/ready");
    assert.equal(response.status,503);
    const proof = await response.json();
    assert.equal(proof.dispatcherLeaseConfigured,true);
    assert.equal(proof.dispatcherLeaseAvailable,false);
    assert.equal(proof.ready,false);
  } finally {
    await app.close();
    for (const key of keys) { if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key]; }
  }
});


test("cron recovery refuses to overwrite a previously populated queue when its durable row disappears", async () => {
  const keys=["APOLLO_BULLETIN_USE_HOSTLESS_CRON","APOLLO_BULLETIN_CRON_TOKEN","APOLLO_BULLETIN_ENABLE_BROWSER","APOLLO_BULLETIN_REQUIRE_TURSO"];
  const previous=Object.fromEntries(keys.map(key=>[key,process.env[key]]));
  process.env.APOLLO_BULLETIN_USE_HOSTLESS_CRON="1";
  process.env.APOLLO_BULLETIN_CRON_TOKEN="cron-queue-loss-test";
  process.env.APOLLO_BULLETIN_ENABLE_BROWSER="0";
  process.env.APOLLO_BULLETIN_REQUIRE_TURSO="1";
  let persisted={tasks:[{id:"preserve-this-task",name:"Preserve this task",prompt:"Do not lose me",destination:"test-simulator",status:"scheduled",nextRunAt:Date.now()-1000,schedule:{type:"manual"}}],activity:[],cron:{status:"never",completedTicks:0,failedTicks:0,inFlight:false}};
  const leases=new Map();let dispatchCalls=0;
  const store={
    async loadQueue(){return persisted?structuredClone(persisted):null;},
    async saveQueue(value){persisted=structuredClone(value);},
    async loadBrowserState(){return null;},async saveBrowserState(){},
    async acquireLease(key,ownerId,at,ttlMs){const current=leases.get(key);if(current&&current.expiresAt>at&&current.ownerId!==ownerId)return false;leases.set(key,{ownerId,expiresAt:at+ttlMs});return true;},
    async releaseLease(key,ownerId){const current=leases.get(key);if(!current||current.ownerId!==ownerId)return false;leases.set(key,{...current,expiresAt:0});return true;}
  };
  const app=createBulletinServer({port:0,store,dispatch:async()=>{dispatchCalls++;return{submitted:true,receipt:{reply:"simulated"}};}});
  try{
    const address=await app.listen(),origin="http://127.0.0.1:"+address.port;
    persisted=null;
    const wake=await fetch(origin+"/api/cron/tick",{method:"POST",headers:{authorization:"Bearer cron-queue-loss-test"}});
    assert.equal(wake.status,202);
    for(let i=0;i<100&&persisted?.cron?.status!=="failed";i++)await new Promise(resolve=>setTimeout(resolve,20));
    assert.equal(persisted.cron.status,"failed");
    assert.equal(persisted.tasks.length,1);
    assert.equal(persisted.tasks[0].id,"preserve-this-task");
    assert.equal(persisted.tasks[0].status,"scheduled");
    assert.equal(dispatchCalls,0);
  }finally{
    await app.close();
    for(const key of keys){if(previous[key]===undefined)delete process.env[key];else process.env[key]=previous[key];}
  }
});

test("review GET stays read-only and explicit confirmation holds a due task before ChatGPT dispatch", async () => {
  const keys=["APOLLO_BULLETIN_USE_HOSTLESS_CRON","APOLLO_BULLETIN_CRON_TOKEN","APOLLO_BULLETIN_ENABLE_BROWSER"];
  const previous=Object.fromEntries(keys.map(key=>[key,process.env[key]]));
  process.env.APOLLO_BULLETIN_USE_HOSTLESS_CRON="1";
  process.env.APOLLO_BULLETIN_CRON_TOKEN="cron-review-before-send-test";
  process.env.APOLLO_BULLETIN_ENABLE_BROWSER="0";
  let persisted=null;const reviewSignals=new Map();let dispatchCalls=0;
  const store={
    async loadQueue(){return persisted?structuredClone(persisted):null;},
    async saveQueue(value){persisted=structuredClone(value);},
    async loadBrowserState(){return null;},async saveBrowserState(){},
    async requestReview(taskId,requestedAt){reviewSignals.set(taskId,{requestedAt});return true;},
    async loadReviewRequests(){return Object.fromEntries(reviewSignals.entries());},
    async consumeReviewRequest(taskId){const value=reviewSignals.get(taskId)??null;reviewSignals.delete(taskId);return value;}
  };
  const app=createBulletinServer({port:0,store,dispatch:async()=>{dispatchCalls++;return{submitted:true,receipt:{reply:"unexpected dispatch"}};}});
  try{
    const address=await app.listen(),origin="http://127.0.0.1:"+address.port;
    const created=await fetch(origin+"/api/tasks",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({name:"Review before send",prompt:"Wait for owner approval",destination:"chatgpt",conversationUrl:"https://chatgpt.com/c/review-before-send",scheduleType:"manual"})});
    assert.equal(created.status,201);
    const {task}=await created.json();
    persisted.tasks[0].status="scheduled";
    persisted.tasks[0].nextRunAt=Date.now()-1000;
    const reviewPath=new URL(task.reviewUrl).pathname.replace(/^\/bulletin/,"");
    const preview=await fetch(origin+reviewPath);
    assert.equal(preview.status,200);
    assert.match(await preview.text(),/Opening this link is read-only/);
    assert.equal(reviewSignals.size,0,"link previews must not enqueue a review signal");
    assert.equal(persisted.tasks[0].status,"scheduled","a GET must not hold a due task");
    const review=await fetch(origin+reviewPath,{method:"POST"});
    assert.equal(review.status,200);
    assert.match(await review.text(),/Owner review request queued/);
    assert.equal(reviewSignals.size,1,"explicit POST confirmation queues the one-shot signal");
    const wake=await fetch(origin+"/api/cron/tick",{method:"POST",headers:{authorization:"Bearer cron-review-before-send-test"}});
    assert.equal(wake.status,202);
    for(let i=0;i<100&&persisted?.cron?.status!=="completed";i++)await new Promise(resolve=>setTimeout(resolve,20));
    assert.equal(persisted.cron.status,"completed");
    assert.equal(persisted.tasks[0].status,"awaiting_review");
    assert.equal(persisted.tasks[0].nextRunAt,null);
    assert.equal(dispatchCalls,0);
    assert.equal(reviewSignals.size,0);
  }finally{
    await app.close();
    for(const key of keys){if(previous[key]===undefined)delete process.env[key];else process.env[key]=previous[key];}
  }
});

test("pause and review links fail closed when the durable task queue disappears", async () => {
  const keys=["APOLLO_BULLETIN_USE_HOSTLESS_CRON","APOLLO_BULLETIN_ENABLE_BROWSER"];
  const previous=Object.fromEntries(keys.map(key=>[key,process.env[key]]));
  process.env.APOLLO_BULLETIN_USE_HOSTLESS_CRON="1";
  process.env.APOLLO_BULLETIN_ENABLE_BROWSER="0";
  const reviewKey="123e4567-e89b-42d3-a456-426614174000";
  let persisted={tasks:[{id:"stale-task",name:"Stale task",status:"scheduled",nextRunAt:Date.now()+60_000,reviewKey}],activity:[]};
  let controlWrites=0,reviewWrites=0;
  const store={
    async loadQueue(){return persisted?structuredClone(persisted):null;},
    async saveQueue(value){persisted=structuredClone(value);},
    async loadBrowserState(){return null;},async saveBrowserState(){},
    async requestTaskControl(){controlWrites++;return true;},
    async requestReview(){reviewWrites++;return true;}
  };
  const app=createBulletinServer({port:0,store});
  try{
    const address=await app.listen(),origin="http://127.0.0.1:"+address.port;
    persisted=null;
    const pause=await fetch(origin+"/api/tasks/stale-task/pause",{method:"POST"});
    assert.equal(pause.status,503);
    const review=await fetch(origin+"/review/"+reviewKey);
    assert.equal(review.status,503);
    assert.equal(controlWrites,0);
    assert.equal(reviewWrites,0);
  }finally{
    await app.close();
    for(const key of keys){if(previous[key]===undefined)delete process.env[key];else process.env[key]=previous[key];}
  }
});


test("stop requested during a cycle takes precedence over its completion marker", async () => {
  const keys=["APOLLO_BULLETIN_USE_HOSTLESS_CRON","APOLLO_BULLETIN_ENABLE_BROWSER"];
  const previous=Object.fromEntries(keys.map(key=>[key,process.env[key]]));
  process.env.APOLLO_BULLETIN_USE_HOSTLESS_CRON="1";
  process.env.APOLLO_BULLETIN_ENABLE_BROWSER="0";
  let persisted=null,origin="";const controls=new Map();let dispatchCalls=0;
  const store={
    async loadQueue(){return persisted?structuredClone(persisted):null;},
    async saveQueue(value){persisted=structuredClone(value);},
    async loadBrowserState(){return null;},async saveBrowserState(){},
    async requestTaskControl(taskId,action,requestedAt){controls.set(taskId,{action,requestedAt});return true;},
    async consumeTaskControl(taskId){const value=controls.get(taskId)??null;controls.delete(taskId);return value;}
  };
  const app=createBulletinServer({port:0,store,dispatch:async task=>{
    dispatchCalls++;
    const stop=await fetch(origin+"/api/tasks/"+task.id+"/stop",{method:"POST"});
    assert.equal(stop.status,202);
    await stop.text();
    return{submitted:true,receipt:{reply:task.completionMarker,completionMarkerObserved:true}};
  }});
  try{
    const address=await app.listen();origin="http://127.0.0.1:"+address.port;
    const created=await fetch(origin+"/api/tasks",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({name:"Stop at completion",prompt:"Finish this task",destination:"chatgpt",conversationUrl:"https://chatgpt.com/c/stop-at-completion",scheduleType:"manual"})});
    assert.equal(created.status,201);const {task}=await created.json();
    const run=await fetch(origin+"/api/tasks/"+task.id+"/run",{method:"POST"});assert.equal(run.status,200);await run.text();
    for(let i=0;i<100&&persisted?.tasks[0]?.status!=="stopped";i++)await new Promise(resolve=>setTimeout(resolve,20));
    assert.equal(dispatchCalls,1);
    assert.equal(persisted.tasks[0].status,"stopped");
    assert.match(persisted.tasks[0].lastEvent,/Stopped after the current cycle/);
    assert.equal(controls.size,0);
  }finally{
    await app.close();
    for(const key of keys){if(previous[key]===undefined)delete process.env[key];else process.env[key]=previous[key];}
  }
});

test("explicit review confirmation during a simulator cycle pauses it after that cycle", async () => {
  const keys=["APOLLO_BULLETIN_USE_HOSTLESS_CRON","APOLLO_BULLETIN_ENABLE_BROWSER"];
  const previous=Object.fromEntries(keys.map(key=>[key,process.env[key]]));
  process.env.APOLLO_BULLETIN_USE_HOSTLESS_CRON="1";
  process.env.APOLLO_BULLETIN_ENABLE_BROWSER="0";
  let persisted=null,origin="";const reviewSignals=new Map();let dispatchCalls=0;
  const store={
    async loadQueue(){return persisted?structuredClone(persisted):null;},
    async saveQueue(value){persisted=structuredClone(value);},
    async loadBrowserState(){return null;},async saveBrowserState(){},
    async requestReview(taskId,requestedAt){reviewSignals.set(taskId,{requestedAt});return true;},
    async loadReviewRequests(){return Object.fromEntries(reviewSignals.entries());},
    async consumeReviewRequest(taskId){const value=reviewSignals.get(taskId)??null;reviewSignals.delete(taskId);return value;}
  };
  const app=createBulletinServer({port:0,store,dispatch:async task=>{
    dispatchCalls++;
    const path=new URL(task.reviewUrl).pathname.replace(/^\/bulletin/,"");
    const preview=await fetch(origin+path);
    assert.equal(preview.status,200);
    assert.match(await preview.text(),/Opening this link is read-only/);
    assert.equal(reviewSignals.size,0,"opening the link is not owner confirmation");
    const confirmed=await fetch(origin+path,{method:"POST"});
    assert.equal(confirmed.status,200);
    assert.match(await confirmed.text(),/Owner review request queued/);
    assert.equal(reviewSignals.size,1,"the explicit POST is the one-shot review request");
    return{submitted:true,receipt:{reply:"simulated cycle complete"}};
  }});
  try{
    const address=await app.listen();origin="http://127.0.0.1:"+address.port;
    const created=await fetch(origin+"/api/tasks",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({name:"Simulator review",prompt:"Run a safe simulation",destination:"test-simulator",scheduleType:"manual"})});
    assert.equal(created.status,201);const {task}=await created.json();
    const run=await fetch(origin+"/api/tasks/"+task.id+"/run",{method:"POST"});assert.equal(run.status,200);await run.text();
    for(let i=0;i<100&&persisted?.tasks[0]?.status!=="awaiting_review";i++)await new Promise(resolve=>setTimeout(resolve,20));
    assert.equal(dispatchCalls,1);
    assert.equal(persisted.tasks[0].status,"awaiting_review");
    assert.equal(persisted.tasks[0].nextRunAt,null);
    assert.equal(reviewSignals.size,0);
  }finally{
    await app.close();
    for(const key of keys){if(previous[key]===undefined)delete process.env[key];else process.env[key]=previous[key];}
  }
});

test("echoing a review URL or saying no review is needed does not pause a task", async () => {
  const priorCron = process.env.APOLLO_BULLETIN_USE_HOSTLESS_CRON;
  const priorBrowser = process.env.APOLLO_BULLETIN_ENABLE_BROWSER;
  const priorRequireTurso = process.env.APOLLO_BULLETIN_REQUIRE_TURSO;
  process.env.APOLLO_BULLETIN_USE_HOSTLESS_CRON = "1";
  delete process.env.APOLLO_BULLETIN_ENABLE_BROWSER;
  delete process.env.APOLLO_BULLETIN_REQUIRE_TURSO;
  let persisted = null;
  const store = {
    async loadQueue() { return persisted; },
    async saveQueue(value) { persisted = structuredClone(value); },
    async loadBrowserState() { return null; },
    async saveBrowserState() {},
  };
  const app = createBulletinServer({
    port: 0,
    store,
    dispatch: async task => ({ submitted:true, receipt:{ reply:"No owner review required. The review URL is " + task.reviewUrl } }),
  });
  try {
    const address = await app.listen(), origin = "http://127.0.0.1:" + address.port;
    const created = await fetch(origin + "/api/tasks", { method:"POST", headers:{"content-type":"application/json"}, body:JSON.stringify({
      name:"Review URL echo", prompt:"Complete a harmless test", destination:"chatgpt",
      conversationUrl:"https://chatgpt.com/c/review-url-echo", scheduleType:"manual", maxCycles:2,
    }) });
    assert.equal(created.status, 201);
    const { task } = await created.json();
    assert.equal(Object.hasOwn(task, "reviewMarker"), false, "review marker remains private");
    const run = await fetch(origin + "/api/tasks/" + task.id + "/run", { method:"POST" });
    assert.equal(run.status, 200); await run.text();
    for (let i = 0; i < 50 && persisted?.tasks?.[0]?.status !== "scheduled"; i++) await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(persisted.tasks[0].status, "scheduled");
    assert.match(persisted.tasks[0].lastEvent, /continuation queued/);
    assert.ok(persisted.tasks[0].reviewMarker.startsWith("APOLLO_BULLETIN_REVIEW_"));
  } finally {
    await app.close();
    if (priorCron === undefined) delete process.env.APOLLO_BULLETIN_USE_HOSTLESS_CRON; else process.env.APOLLO_BULLETIN_USE_HOSTLESS_CRON = priorCron;
    if (priorBrowser === undefined) delete process.env.APOLLO_BULLETIN_ENABLE_BROWSER; else process.env.APOLLO_BULLETIN_ENABLE_BROWSER = priorBrowser;
    if (priorRequireTurso === undefined) delete process.env.APOLLO_BULLETIN_REQUIRE_TURSO; else process.env.APOLLO_BULLETIN_REQUIRE_TURSO = priorRequireTurso;
  }
});

test("legacy task review instructions migrate to a non-navigating review marker", async () => {
  const priorCron = process.env.APOLLO_BULLETIN_USE_HOSTLESS_CRON;
  process.env.APOLLO_BULLETIN_USE_HOSTLESS_CRON = "1";
  const reviewUrl = "https://apollo-node-1.hostless.app/bulletin/review/123e4567-e89b-42d3-a456-426614174000";
  let persisted = {
    tasks:[{
      id:"legacy-review-task", name:"Legacy review task", prompt:"Original prompt. If owner review is needed, open this task review URL once and stop; do not continue or resend: " + reviewUrl,
      basePrompt:"Original prompt. If owner review is needed, open this task review URL once and stop; do not continue or resend: " + reviewUrl,
      completionMarker:"APOLLO_BULLETIN_COMPLETE_LEGACY", reviewKey:"123e4567-e89b-42d3-a456-426614174000",
      reviewUrl, destination:"chatgpt", status:"paused", schedule:{type:"manual"}, cycles:0, maxCycles:2,
    }],
    activity:[],
  };
  const store = {
    async loadQueue() { return structuredClone(persisted); },
    async saveQueue(value) { persisted = structuredClone(value); },
    async loadBrowserState() { return null; },
    async saveBrowserState() {},
  };
  const app = createBulletinServer({ port:0, store, dispatch:async()=>({submitted:false,reason:"unused"}) });
  try {
    const address = await app.listen(), origin = "http://127.0.0.1:" + address.port;
    const response = await fetch(origin + "/api/tasks");
    assert.equal(response.status, 200);
    const task = persisted.tasks[0];
    assert.match(task.reviewMarker, /^APOLLO_BULLETIN_REVIEW_[a-f0-9]{16}$/);
    assert.doesNotMatch(task.prompt, /open this task review URL once/);
    assert.match(task.prompt, /do not navigate away from this conversation/);
    assert.match(task.prompt, new RegExp(task.reviewMarker));
    assert.equal(Object.hasOwn(await response.json().then(data => data.tasks[0]), "reviewMarker"), false);
  } finally {
    await app.close();
    if (priorCron === undefined) delete process.env.APOLLO_BULLETIN_USE_HOSTLESS_CRON; else process.env.APOLLO_BULLETIN_USE_HOSTLESS_CRON = priorCron;
  }
});

test("readiness does not infer lease availability from configuration alone", async () => {
  const keys = ["APOLLO_BULLETIN_REQUIRE_TURSO","APOLLO_BULLETIN_USE_HOSTLESS_CRON","APOLLO_BULLETIN_CRON_TOKEN","APOLLO_BULLETIN_ENABLE_BROWSER"];
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  process.env.APOLLO_BULLETIN_REQUIRE_TURSO = "1";
  process.env.APOLLO_BULLETIN_USE_HOSTLESS_CRON = "1";
  process.env.APOLLO_BULLETIN_CRON_TOKEN = "lease-readiness-test-token";
  process.env.APOLLO_BULLETIN_ENABLE_BROWSER = "0";
  let persisted = { tasks:[], activity:[], cron:{ status:"completed", lastTickCompletedAt:Date.now(), completedTicks:1, failedTicks:0 } };
  const store = {
    async loadQueue() { return structuredClone(persisted); },
    async saveQueue(value) { persisted = structuredClone(value); },
    async loadBrowserState() { return null; },
    async saveBrowserState() {},
    async ping() { return true; },
    async checkSignalPersistence() { return true; },
    async checkDispatcherLease() { return false; },
    async acquireLease() { return true; },
    async releaseLease() { return true; },
  };
  const app = createBulletinServer({ port:0, store });
  try {
    const address = await app.listen();
    const response = await fetch("http://127.0.0.1:" + address.port + "/health/ready");
    const data = await response.json();
    assert.equal(data.dispatcherLeaseConfigured, true);
    assert.equal(data.dispatcherLeaseAvailable, false);
    assert.equal(data.ready, false);
    assert.equal(response.status, 503);
  } finally {
    await app.close();
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key];
    }
  }
});
