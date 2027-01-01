import test from "node:test";
import assert from "node:assert/strict";
import { readinessStatus } from "./readiness.mjs";

test("readiness is false when required browser has not started", () => {
  assert.deepEqual(readinessStatus({ browserRequired: true, browserStarted: false }), { ready: false, statusCode: 503 });
});
test("readiness ignores optional browser and persistence fallback", () => {
  assert.deepEqual(readinessStatus(), { ready: true, statusCode: 200 });
});
test("readiness requires configured persistence when policy requires it", () => {
  assert.deepEqual(readinessStatus({ persistenceRequired: true, persistenceAvailable: false }), { ready: false, statusCode: 503 });
});
test("readiness fails when configured Turso exists but writes are degraded", () => {
  assert.deepEqual(readinessStatus({ persistenceRequired: true, persistenceAvailable: true, persistenceDegraded: true }), { ready: false, statusCode: 503 });
});
test("readiness passes when required dependencies are present", () => {
  assert.deepEqual(readinessStatus({ browserRequired: true, browserStarted: true, persistenceRequired: true, persistenceAvailable: true }), { ready: true, statusCode: 200 });
});
test("Hostless cron readiness requires its dedicated credential and a recent persisted completion", () => {
  const now = 1_800_000_000_000;
  const base = { cronRequired: true, cronCredentialConfigured: true, lastCronSuccessAt: now - 30_000, now };
  assert.equal(readinessStatus(base).ready, true);
  assert.equal(readinessStatus({ ...base, cronCredentialConfigured: false }).statusCode, 503);
  assert.equal(readinessStatus({ ...base, lastCronSuccessAt: null }).statusCode, 503);
  assert.equal(readinessStatus({ ...base, lastCronSuccessAt: now - 181_000 }).statusCode, 503);
  assert.equal(readinessStatus({ ...base, lastCronSuccessAt: now + 1 }).statusCode, 503);
});
