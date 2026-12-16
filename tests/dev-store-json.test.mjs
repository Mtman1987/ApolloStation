import test from "node:test";
import assert from "node:assert/strict";
import { createDevStoreJsonRecordStore } from "../scripts/hostless/dev-store-json.mjs";

function fakeBackend(seed = {}) {
  const files = new Map(Object.entries(seed));
  return {
    files,
    enabled: true,
    load: async (key) => files.get(key) || null,
    save: (key, value) => files.set(key, JSON.parse(JSON.stringify(value))),
  };
}

test("put/get/list/delete round-trip through dev-store files", async () => {
  const backend = fakeBackend();
  const store = createDevStoreJsonRecordStore(backend);
  await store.put("nebula:tag", "mt", "coins", { coins: 42 });
  await store.put("nebula:tag", "mt", "level", { level: 3 });
  assert.deepEqual(await store.get("nebula:tag", "mt", "coins"), { coins: 42 });
  assert.deepEqual((await store.list("nebula:tag", "mt")).map((r) => r.key), ["coins", "level"]);
  assert.equal(await store.delete("nebula:tag", "mt", "coins"), 1);
  assert.equal(await store.get("nebula:tag", "mt", "coins"), undefined);
  assert.ok(backend.files.has("json-records:nebula:tag:mt"));
});

test("records survive a restart (fresh store, same files)", async () => {
  const backend = fakeBackend({ "json-records:streamweaver:bic:mt": { victims: 130 } });
  const store = createDevStoreJsonRecordStore(backend);
  assert.deepEqual(await store.get("streamweaver:bic", "mt", "victims"), 130);
});

test("namespaces and tenants stay separate files", async () => {
  const backend = fakeBackend();
  const store = createDevStoreJsonRecordStore(backend);
  await store.put("nebula:tag", "mt", "k", 1);
  await store.put("streamweaver:bic", "mt", "k", 2);
  assert.equal(backend.files.size, 2);
});
