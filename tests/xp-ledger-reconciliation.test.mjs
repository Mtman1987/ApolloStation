import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AuthorityConflictError, AuthorityService, MemoryAuthorityStore } from "../packages/authority-core/dist/index.js";
import { SqliteAuthorityStore } from "../packages/authority-sqlite/dist/index.js";

function award(authority, overrides = {}) {
  return authority.awardXp({
    tenantId: "tenant-a", userId: "user-a", delta: 100, sourceAppId: "dsh",
    reason: "support", eventType: "dsh.points", idempotencyKey: "award-1", ...overrides,
  });
}

test("award replay with different terms conflicts instead of silently returning another event", () => {
  const authority = new AuthorityService({ store: new MemoryAuthorityStore() });
  const first = award(authority);
  assert.equal(first.duplicate, false);
  const replay = award(authority);
  assert.equal(replay.duplicate, true);
  assert.equal(replay.value.id, first.value.id);
  for (const changed of [
    { userId: "user-b" },
    { delta: 101 },
    { sourceAppId: "nebula-arcade" },
    { eventType: "dsh.other" },
  ]) {
    assert.throws(() => award(authority, changed), AuthorityConflictError, JSON.stringify(changed));
  }
  assert.equal(authority.getXpWallet("tenant-a", "user-a").spendableXp, 100);
  assert.equal(authority.getXpWallet("tenant-a", "user-b").spendableXp, 0);
  assert.equal(authority.getXpLedger("tenant-a", "user-a", 10).length, 1);
});

test("balance, wallet, and leaderboard agree exactly even when the ledger nets negative", () => {
  const authority = new AuthorityService({ store: new MemoryAuthorityStore() });
  award(authority, { delta: 40, idempotencyKey: "award-40" });
  // Legacy/migration adjustment can net the append-only ledger below zero.
  award(authority, { delta: -70, sourceAppId: "migration", reason: "migration-adjustment", eventType: undefined, idempotencyKey: "adjust-70", metadata: { lifetimeEligible: false } });
  const wallet = authority.getXpWallet("tenant-a", "user-a");
  assert.equal(wallet.spendableXp, 0);
  assert.equal(authority.getXpBalance("tenant-a", "user-a"), wallet.spendableXp);
  const board = authority.getXpLeaderboard("tenant-a", 10);
  assert.equal(board[0].spendableXp, wallet.spendableXp);
  assert.equal(board[0].lifetimeXp, wallet.lifetimeXp);
  // A later award first offsets the negative ledger net; it is never maxed away.
  award(authority, { delta: 50, idempotencyKey: "award-50" });
  assert.equal(authority.getXpWallet("tenant-a", "user-a").spendableXp, 20);
  assert.equal(authority.getXpBalance("tenant-a", "user-a"), 20);
});

test("batch hydrate isolates invalid and conflicting rows instead of losing the page", () => {
  const dir = mkdtempSync(join(tmpdir(), "spmt-xp-batch-"));
  try {
    const store = new SqliteAuthorityStore(join(dir, "authority.db"));
    const base = { tenantId: "tenant-a", userId: "user-a", sourceAppId: "spmt", reason: "imported", createdAt: "2026-01-01T00:00:00.000Z" };
    const inserted = store.appendXpBatch([
      { ...base, id: "xp-1", delta: 10, idempotencyKey: "k-1" },
      { ...base, id: "xp-2", delta: 1.5, idempotencyKey: "k-2" },
      { ...base, id: "xp-3", delta: 0, idempotencyKey: "k-3" },
      { ...base, id: "xp-4", delta: 20, idempotencyKey: "k-1" },
      { ...base, id: "xp-1", delta: 999, idempotencyKey: "k-other" },
      { ...base, id: "xp-5", tenantId: "", delta: 30, idempotencyKey: "k-5" },
      { ...base, id: "xp-6", delta: 30, idempotencyKey: "k-6" },
    ]);
    assert.equal(inserted, 2);
    assert.deepEqual(store.listXp("tenant-a", "user-a").map((e) => [e.id, e.delta]), [["xp-1", 10], ["xp-6", 30]]);
    assert.deepEqual(store.xpTotals("tenant-a"), [{ tenantId: "tenant-a", userId: "user-a", spendableXp: 40, lifetimeXp: 40 }]);
    // Replaying the same page inserts nothing and does not throw.
    assert.equal(store.appendXpBatch([{ ...base, id: "xp-1", delta: 10, idempotencyKey: "k-1" }]), 0);
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
