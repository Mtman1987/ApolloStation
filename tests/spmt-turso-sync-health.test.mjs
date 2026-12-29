import assert from "node:assert/strict";
import test from "node:test";
import { describeTursoSyncHealth } from "../apps/spmt-service/dist/turso-sync.js";

// Fix Batch 1, item 1 (Slice 21 / SPMT-1): the health board must read a
// blocked mirror as blocked. During the December write block, the sync's
// backoff report (enabled, reason set, no tables attempted) was summarised
// by /health/ready as "synced in 0ms, 0 rows written" — ready — while
// Turso refused every write. These tests pin the honest readings.

test("backoff report reads as degraded with the reason, never as a sync", () => {
  const report = {
    enabled: true,
    reason: "Turso writes blocked (quota); sync backing off until 2026-12-29T02:00:00.000Z",
    tables: {},
    durationMs: 0,
    syncedAt: "2026-12-29T01:30:00.000Z",
  };
  const health = describeTursoSyncHealth(report);
  assert.equal(health.state, "degraded");
  assert.equal(health.detail, report.reason);
  assert.ok(!health.detail.includes("rows written"));
});

test("per-table errors read as degraded and carry the error text", () => {
  const report = {
    enabled: true,
    tables: {
      spmt_users: { local: 3, written: 3 },
      spmt_provider_links: { local: 1, written: 0, pending: 1, error: "Turso SQL error: Operation was blocked: SQL write operations are forbidden" },
    },
    durationMs: 42,
  };
  const health = describeTursoSyncHealth(report);
  assert.equal(health.state, "degraded");
  assert.ok(health.detail.includes("spmt_provider_links"));
  assert.ok(health.detail.includes("write operations are forbidden"));
  assert.ok(health.detail.includes("3 rows written"));
});

test("a clean report reads as ready", () => {
  const report = {
    enabled: true,
    tables: {
      spmt_users: { local: 2, written: 2 },
      spmt_access_sessions: { local: 1, written: 0 },
    },
    durationMs: 17,
  };
  const health = describeTursoSyncHealth(report);
  assert.equal(health.state, "ready");
  assert.equal(health.detail, "synced in 17ms, 2 rows written");
});

test("a top-level sync failure reads as degraded with the failure", () => {
  const report = { enabled: true, error: "unable to open local database", tables: {}, durationMs: 5 };
  const health = describeTursoSyncHealth(report);
  assert.equal(health.state, "degraded");
  assert.ok(health.detail.includes("unable to open local database"));
});
