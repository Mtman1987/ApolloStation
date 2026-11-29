import test from "node:test";
import assert from "node:assert/strict";
import { readinessStatus, isReadinessResponseReady, isBulletinInfrastructureReady } from "./readiness.mjs";

test("readiness is false when required browser has not started", () => {
  assert.deepEqual(readinessStatus({ browserRequired: true, browserStarted: false, persistenceRequired: false, persistenceAvailable: false }), { ready: false, statusCode: 503 });
});
test("readiness ignores optional browser and persistence fallback", () => {
  assert.deepEqual(readinessStatus({ browserRequired: false, browserStarted: false, persistenceRequired: false, persistenceAvailable: false }), { ready: true, statusCode: 200 });
});
test("readiness requires configured persistence when policy requires it", () => {
  assert.deepEqual(readinessStatus({ browserRequired: false, browserStarted: true, persistenceRequired: true, persistenceAvailable: false }), { ready: false, statusCode: 503 });
});
test("readiness passes when required dependencies are present", () => {
  assert.deepEqual(readinessStatus({ browserRequired: true, browserStarted: true, persistenceRequired: true, persistenceAvailable: true }), { ready: true, statusCode: 200 });
});
test("production root readiness requires both Turso identity hydrate and write-back", () => {
  const base = {
    live: true, state: "degraded", runtimeMode: "production", storage: { ready: true },
    dependencies: [
      { name: "authority-storage", state: "ready" },
      { name: "turso-hydrate", state: "ready" },
      { name: "turso-sync", state: "ready" },
      { name: "outbound-integrations", state: "degraded" },
    ],
  };
  assert.equal(isReadinessResponseReady("/health/ready", base), true, "optional degraded integrations do not block readiness");
  assert.equal(isReadinessResponseReady("/health/ready", {
    ...base, dependencies: base.dependencies.map(item => item.name === "turso-sync" ? { ...item, state: "degraded" } : item),
  }), false, "a healthy local SQLite store cannot mask failed session write-back");
  assert.equal(isReadinessResponseReady("/health/ready", {
    ...base, dependencies: base.dependencies.filter(item => item.name !== "turso-hydrate"),
  }), false, "missing identity hydrate proof is not ready");
  assert.equal(isReadinessResponseReady("/health/ready", { ...base, storage: { ready: false } }), false);
  assert.equal(isReadinessResponseReady("/health/ready", { ...base, state: "unavailable" }), false);
  assert.equal(isReadinessResponseReady("/health/ready", { ...base, ready: true, state: "unavailable" }), false);
  assert.equal(isReadinessResponseReady("/health/ready", { ...base, ready: true, live: false }), false);
  assert.equal(isReadinessResponseReady("/health/ready", { ...base, ready: false }), false);
  assert.equal(isReadinessResponseReady("/health/ready", { ...base, ready: true, dependencies: base.dependencies.map(item => item.name === "turso-sync" ? { ...item, state: "degraded" } : item) }), false);
  assert.equal(isReadinessResponseReady("/health/ready", { live: true, state: "degraded", storage: { ready: true } }), true, "non-production or legacy health payloads retain the base contract");
});
test("readiness requires configured Hostless cron authentication and persisted execution proof", () => {
  const base = { browserRequired: true, browserStarted: true, persistenceRequired: true, persistenceAvailable: true, cronRequired: true, dispatcherLeaseRequired: true };
  assert.deepEqual(readinessStatus({ ...base, cronAuthConfigured: false, cronExecutionConfirmed: false, dispatcherLeaseAvailable: false }), { ready: false, statusCode: 503 });
  assert.deepEqual(readinessStatus({ ...base, cronAuthConfigured: true, cronExecutionConfirmed: false, dispatcherLeaseAvailable: true }), { ready: false, statusCode: 503 });
  assert.deepEqual(readinessStatus({ ...base, cronAuthConfigured: true, cronExecutionConfirmed: true, dispatcherLeaseAvailable: false }), { ready: false, statusCode: 503 });
  assert.deepEqual(readinessStatus({ ...base, cronAuthConfigured: true, cronExecutionConfirmed: true, dispatcherLeaseAvailable: true }), { ready: true, statusCode: 200 });
});
test("release readiness requires the Bulletin boolean contract", () => {
  assert.equal(isReadinessResponseReady("/bulletin/health/ready", { ready: true }), true);
  assert.equal(isReadinessResponseReady("/bulletin/health/ready", { state: "ready" }), false);
  assert.equal(isReadinessResponseReady("/bulletin/health/ready", { ready: false }), false);
});

test("readiness requires persistent review and pause/stop signal support when Turso is required", () => {
  const base = { browserRequired: true, browserStarted: true, persistenceRequired: true, persistenceAvailable: true, cronRequired: true, cronAuthConfigured: true, cronExecutionConfirmed: true, dispatcherLeaseRequired: true, dispatcherLeaseAvailable: true, taskControlPersistenceRequired: true };
  assert.deepEqual(readinessStatus({ ...base, taskControlPersistenceReady: false }), { ready: false, statusCode: 503 });
  assert.deepEqual(readinessStatus({ ...base, taskControlPersistenceReady: true }), { ready: true, statusCode: 200 });
});

test("required browser readiness waits for a signed-in persisted ChatGPT session", () => {
  const dependencies = { browserRequired: true, browserStarted: true, persistenceRequired: true, persistenceAvailable: true, cronRequired: true, cronAuthConfigured: true, cronExecutionConfirmed: true, dispatcherLeaseRequired: true, dispatcherLeaseAvailable: true, taskControlPersistenceRequired: true, taskControlPersistenceReady: true };
  assert.deepEqual(readinessStatus({ ...dependencies, browserSessionReady: false }), { ready: false, statusCode: 503 });
  assert.deepEqual(readinessStatus({ ...dependencies, browserSessionReady: true }), { ready: true, statusCode: 200 });
});

test("deployment infrastructure can be healthy while owner ChatGPT login is pending", () => {
  const infrastructure = { browserHealthy:true, browserSessionPersisted:true, persistenceReachable:true, cronRequired:true, cronAuthConfigured:true, cronExecutionConfirmed:true, dispatcherLeaseConfigured:true, dispatcherLeaseAvailable:true, taskControlPersistenceReady:true };
  assert.equal(isBulletinInfrastructureReady({ ...infrastructure, browserSessionReady:false, browserLoginRequired:true }), true);
  assert.equal(isBulletinInfrastructureReady({ ...infrastructure, browserSessionReady:false, browserLoginRequired:false }), false);
  assert.equal(isBulletinInfrastructureReady({ ...infrastructure, browserSessionReady:true, browserLoginRequired:false }), true);
  assert.equal(isBulletinInfrastructureReady({ ...infrastructure, browserSessionReady:true, browserLoginRequired:false, browserSessionPersisted:false }), false);
});

test("cron execution proof stays fresh during a leased long-running tick", async () => {
  const { hasRecentCronExecution } = await import("./readiness.mjs");
  const now = 2_000_000;
  assert.equal(hasRecentCronExecution({ status:"completed", lastTickCompletedAt:now-1_000 }, now), true);
  assert.equal(hasRecentCronExecution({ status:"completed", lastTickCompletedAt:now-181_000 }, now), false);
  assert.equal(hasRecentCronExecution({ status:"running", inFlight:true, lastTickStartedAt:now-1_000 }, now), false, "a first in-flight tick has not completed");
  assert.equal(hasRecentCronExecution({ status:"running", inFlight:true, lastTickStartedAt:now-500_000, lastTickHeartbeatAt:now-1_000 }, now), false, "a fresh heartbeat is not execution proof");
  assert.equal(hasRecentCronExecution({ status:"running", inFlight:true, lastTickStartedAt:now-500_000, lastTickHeartbeatAt:now-1_000, lastTickCompletedAt:now-2_000 }, now), true, "a prior persisted success remains fresh during the next tick");
  assert.equal(hasRecentCronExecution({ status:"running", inFlight:true, lastTickCompletedAt:now-181_000 }, now), false);
  assert.equal(hasRecentCronExecution({ status:"running", inFlight:false, lastTickStartedAt:now-1_000 }, now), false);
  assert.equal(hasRecentCronExecution({ status:"failed", inFlight:false, lastTickCompletedAt:now-1_000 }, now), false);
});
