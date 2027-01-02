import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { assertBillingManifestV1 } from "../packages/contracts/dist/index.js";
import { CheckoutEventError, CheckoutEventProcessor, MemoryCheckoutEventStore, shopCatalog } from "../packages/monetization/dist/index.js";
import { SqliteAuthorityStore } from "../packages/authority-sqlite/dist/index.js";

// Fixture secret for tests only; no real credential exists or is named here.
const SECRET = "test-only-signing-secret-0123456789";
const at = "2026-08-28T12:00:00.000Z";
const manifest = () => assertBillingManifestV1(JSON.parse(readFileSync(new URL("../config/billing-plans.v1.json", import.meta.url), "utf8")));

function signed(event, { secret = SECRET, timestamp = Math.floor(Date.parse(at) / 1000) } = {}) {
  const raw = JSON.stringify(event);
  const signature = createHmac("sha256", secret).update(`${timestamp}.${raw}`).digest("hex");
  return { raw, header: `t=${timestamp},v1=${signature}` };
}
const checkout = (overrides = {}) => ({
  id: "evt_1", type: "checkout.completed", created: at,
  data: { tenantId: "tenant-a", planId: "creator", amountMinor: 500, currency: "USD", ...overrides },
});
function rig(store = new MemoryCheckoutEventStore()) {
  const applied = [];
  const processor = new CheckoutEventProcessor({
    manifest: manifest(), signingSecret: SECRET, store, now: () => at,
    entitlements: { applyPlanEntitlement: (input) => applied.push([input.tenantId, input.planId, input.event.id]) },
  });
  return { processor, applied, store };
}

test("catalog comes from the canonical manifest and invents no checkout", () => {
  const catalog = shopCatalog(manifest());
  assert.deepEqual(catalog.map((e) => [e.planId, e.monthlyPriceUsd, e.checkoutAvailable]),
    [["free", 0, false], ["creator", 5, false], ["pro", 12, false], ["agency", 29, false]]);
  assert.match(catalog[1].unavailableReason, /No external storefront/);
  const withStorefront = shopCatalog(manifest(), { creator: "https://store.example.test/creator" });
  assert.equal(withStorefront[1].checkoutAvailable, true);
  assert.equal(withStorefront[1].checkoutUrl, "https://store.example.test/creator");
  assert.equal(withStorefront[2].checkoutAvailable, false);
  assert.throws(() => shopCatalog(manifest(), { pro: "http://store.example.test/pro" }), /must be HTTPS/);
  assert.throws(() => shopCatalog(manifest(), { pro: "https://user:pass@store.example.test/pro" }), /must not carry credentials/);
});

test("signed checkout grants the catalog plan once; replay is a duplicate", () => {
  const { processor, applied } = rig();
  const { raw, header } = signed(checkout());
  assert.deepEqual(processor.handle(raw, header),
    { eventId: "evt_1", type: "checkout.completed", tenantId: "tenant-a", planId: "creator", duplicate: false });
  assert.equal(processor.handle(raw, header).duplicate, true);
  assert.deepEqual(applied, [["tenant-a", "creator", "evt_1"]]);
});

test("unsigned, wrongly signed, stale, and tampered events apply nothing", () => {
  const { processor, applied } = rig();
  const good = signed(checkout());
  assert.throws(() => processor.handle(good.raw, undefined), (e) => e instanceof CheckoutEventError && e.code === "unauthenticated");
  assert.throws(() => processor.handle(good.raw, signed(checkout(), { secret: "another-test-secret-0123456789" }).header),
    (e) => e.code === "unauthenticated");
  const stale = signed(checkout(), { timestamp: Math.floor(Date.parse(at) / 1000) - 3600 });
  assert.throws(() => processor.handle(stale.raw, stale.header), (e) => e.code === "stale");
  const tampered = good.raw.replace("tenant-a", "tenant-b");
  assert.throws(() => processor.handle(tampered, good.header), (e) => e.code === "unauthenticated");
  assert.deepEqual(applied, []);
});

test("amount, currency, and free-plan mismatches are refused before any entitlement", () => {
  const { processor, applied } = rig();
  for (const event of [
    checkout({ amountMinor: 499 }),
    checkout({ currency: "EUR" }),
    checkout({ planId: "free", amountMinor: 0 }),
    checkout({ planId: "pro", amountMinor: 500 }),
  ]) {
    const { raw, header } = signed(event);
    assert.throws(() => processor.handle(raw, header), (e) => e instanceof CheckoutEventError && e.code === "invalid");
  }
  assert.deepEqual(applied, []);
});

test("cancel and refund return the tenant to free; event-id reuse with new bytes conflicts", () => {
  const { processor, applied } = rig();
  const buy = signed(checkout());
  processor.handle(buy.raw, buy.header);
  const cancel = signed({ id: "evt_2", type: "subscription.canceled", created: at, data: { tenantId: "tenant-a", planId: "creator", amountMinor: 500, currency: "USD" } });
  assert.equal(processor.handle(cancel.raw, cancel.header).planId, "free");
  const conflict = signed(checkout({ tenantId: "tenant-b" }));
  assert.throws(() => processor.handle(conflict.raw, conflict.header), (e) => e.code === "conflict");
  assert.deepEqual(applied, [["tenant-a", "creator", "evt_1"], ["tenant-a", "free", "evt_2"]]);
});

test("processed events persist in SQLite so a restart still deduplicates", () => {
  const dir = mkdtempSync(join(tmpdir(), "spmt-checkout-events-")), path = join(dir, "authority.sqlite");
  let store;
  try {
    store = new SqliteAuthorityStore(path);
    const first = rig(store);
    const { raw, header } = signed(checkout());
    assert.equal(first.processor.handle(raw, header).duplicate, false);
    store.close(); store = new SqliteAuthorityStore(path);
    const second = rig(store);
    assert.equal(second.processor.handle(raw, header).duplicate, true);
    assert.deepEqual(second.applied, []);
  } finally { store?.close(); rmSync(dir, { recursive: true, force: true }); }
});
