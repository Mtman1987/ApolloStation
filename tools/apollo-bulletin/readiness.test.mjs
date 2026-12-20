import test from "node:test";
import assert from "node:assert/strict";
import { readinessStatus } from "./readiness.mjs";

const authenticatedBrowser = { connected: true, loginRequired: false };

test("readiness fails when required browser has not started", () => {
  assert.deepEqual(readinessStatus({ browserRequired: true, browserStarted: false }), { ready: false, statusCode: 503 });
});
test("readiness fails when browser is open but ChatGPT login is required", () => {
  assert.deepEqual(readinessStatus({ browserRequired: true, browserStarted: true, browserStatus: { connected: true, loginRequired: true } }), { ready: false, statusCode: 503 });
});
test("readiness fails when browser page is not on an allowed connected origin", () => {
  assert.deepEqual(readinessStatus({ browserRequired: true, browserStarted: true, browserStatus: { connected: false, loginRequired: false } }), { ready: false, statusCode: 503 });
});
test("readiness ignores optional browser and persistence fallback", () => {
  assert.deepEqual(readinessStatus({ browserRequired: false, browserStarted: false, persistenceRequired: false, persistenceAvailable: false }), { ready: true, statusCode: 200 });
});
test("readiness requires configured persistence when policy requires it", () => {
  assert.deepEqual(readinessStatus({ persistenceRequired: true, persistenceAvailable: false }), { ready: false, statusCode: 503 });
});
test("readiness fails when configured Turso exists but writes are degraded", () => {
  assert.deepEqual(readinessStatus({ persistenceRequired: true, persistenceAvailable: true, persistenceDegraded: true }), { ready: false, statusCode: 503 });
});
test("readiness requires a recent persisted cron completion when Hostless cron is enabled", () => {
  assert.deepEqual(readinessStatus({ cronRequired: true, cronAuthConfigured: true, now: 300_000, lastCronCompletionAt: 200_000 }), { ready: true, statusCode: 200 });
  assert.deepEqual(readinessStatus({ cronRequired: true, cronAuthConfigured: true, now: 400_001, lastCronCompletionAt: 200_000 }), { ready: false, statusCode: 503 });
});
test("readiness fails when cron has never completed or its timestamp is in the future", () => {
  assert.deepEqual(readinessStatus({ cronRequired: true, cronAuthConfigured: true, now: 300_000 }), { ready: false, statusCode: 503 });
  assert.deepEqual(readinessStatus({ cronRequired: true, cronAuthConfigured: true, now: 300_000, lastCronCompletionAt: 300_001 }), { ready: false, statusCode: 503 });
});
test("readiness fails closed when cron auth is missing even if completion proof is fresh", () => {
  assert.deepEqual(readinessStatus({ cronRequired: true, cronAuthConfigured: false, now: 300_000, lastCronCompletionAt: 290_000 }), { ready: false, statusCode: 503 });
  assert.deepEqual(readinessStatus({ cronRequired: true, now: 300_000, lastCronCompletionAt: 290_000 }), { ready: false, statusCode: 503 });
});
test("readiness never accepts transient in-memory execution confirmation without persisted proof", () => {
  assert.deepEqual(readinessStatus({ cronRequired: true, cronAuthConfigured: true, cronExecutionConfirmed: true, now: 300_000 }), { ready: false, statusCode: 503 });
});
test("readiness passes when every required dependency is healthy", () => {
  assert.deepEqual(readinessStatus({ browserRequired: true, browserStarted: true, browserStatus: authenticatedBrowser, persistenceRequired: true, persistenceAvailable: true, cronRequired: true, cronAuthConfigured: true, lastCronCompletionAt: 290_000, now: 300_000 }), { ready: true, statusCode: 200 });
});
