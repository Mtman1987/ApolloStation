import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { TursoBulletinStore } from "./turso-store.mjs";

const url = process.env.TURSO_DATABASE_URL;
// Only use the existing shared writable token; node-scoped GitHub tokens are read-only.
const authToken = process.env.NODE1_TURSO_AUTH_TOKEN || process.env.TURSO_AUTH_TOKEN;
const enabled = Boolean(url && authToken && process.env.APOLLO_TURSO_LIVE_TEST === "1");

function safeFailure(error) {
  let message = error instanceof Error ? error.message : String(error);
  if (authToken) message = message.split(authToken).join("[redacted]");
  return message.replace(/Bearer\s+\S+/gi, "Bearer [redacted]").slice(0, 300);
}

test("live Turso Bulletin store persists control signals and exclusive readiness/dispatcher leases", { skip: !enabled }, async () => {
  const store = new TursoBulletinStore({ url, authToken });
  const ownerId = "apollo-bulletin-live-smoke-" + randomUUID();
  const leaseKey = "apollo-bulletin-live-smoke:" + randomUUID();
  try {
    await store.initialize();
    assert.equal(await store.ping(), true, "shared Turso endpoint should be reachable");
    assert.equal(await store.checkSignalPersistence(), true, "pause/stop/review signals must survive a write/read/consume cycle");
    assert.equal(await store.checkDispatcherLease(), true, "readiness lease probe should acquire and release a unique lease");
    assert.equal(await store.acquireLease(leaseKey, ownerId, Date.now(), 60_000), true, "first dispatcher lease owner should acquire");
    assert.equal(await store.acquireLease(leaseKey, "other-" + ownerId, Date.now(), 60_000), false, "second owner must not steal an active dispatcher lease");
    assert.equal(await store.releaseLease(leaseKey, ownerId), true, "lease owner should release its lease");
  } catch (error) {
    throw new Error(safeFailure(error));
  } finally {
    await store.releaseLease(leaseKey, ownerId).catch(() => false);
  }
});
