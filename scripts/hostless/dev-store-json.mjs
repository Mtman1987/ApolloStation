// Dev-store backing for the async JSON record store shape
// (get/put/delete/list by namespace+tenant+key) used by Nebula Arcade and
// StreamWeaver state. While Turso writes are quota-blocked, records persist
// as gzipped JSON files in MT's Discord DMs via dev-store.mjs — one file per
// namespace+tenant. Sandbox scope: MT only. When Turso writes return, swap
// this backing for TursoJsonRecordStore; callers keep the same interface.
import { devStoreEnabled, devStoreLoad, devStoreSave } from "./dev-store.mjs";

export function createDevStoreJsonRecordStore(backend = { load: devStoreLoad, save: devStoreSave, enabled: devStoreEnabled }) {
  const cache = new Map(); // storeKey -> Promise<records object>
  const storeKey = (namespace, tenantId) => `json-records:${namespace}:${tenantId}`;

  async function records(namespace, tenantId) {
    const key = storeKey(namespace, tenantId);
    if (!cache.has(key)) {
      cache.set(key, (async () => {
        if (!backend.enabled) return {};
        try {
          return (await backend.load(key)) || {};
        } catch (error) {
          console.error("[dev-store-json] load failed for " + key + ": " + error.message);
          return {};
        }
      })());
    }
    return cache.get(key);
  }

  function persist(namespace, tenantId, data) {
    if (backend.enabled) backend.save(storeKey(namespace, tenantId), data);
  }

  return {
    async get(namespace, tenantId, recordKey) {
      const data = await records(namespace, tenantId);
      return data[recordKey];
    },
    async put(namespace, tenantId, recordKey, value) {
      const data = await records(namespace, tenantId);
      data[recordKey] = value;
      persist(namespace, tenantId, data);
    },
    async delete(namespace, tenantId, recordKey) {
      const data = await records(namespace, tenantId);
      const existed = recordKey in data;
      delete data[recordKey];
      persist(namespace, tenantId, data);
      return existed ? 1 : 0;
    },
    async list(namespace, tenantId) {
      const data = await records(namespace, tenantId);
      return Object.keys(data).sort().map((key) => ({ key, value: data[key] }));
    },
  };
}
