// Dev-store backing for the async JSON record store shape
// (initialize/health/get/put/delete/list/transaction/close) used by Nebula
// Arcade and StreamWeaver. While Turso writes are quota-blocked, records
// persist as gzipped JSON files in MT's Discord DMs via dev-store-client.mjs.
// Sandbox scope: MT + Lainee only, both store messages in MT's DMs, bot
// token server-side only. When Turso writes return, swap this backing for
// TursoJsonRecordStore; callers keep the same interface.
//
// Layout: ONE file per service+tenant (`json-records:<service>:<tenant>`),
// namespaces nested inside it. That is what makes cross-namespace
// transactions atomic: one file edit commits every namespace a transaction
// touched, or none of them. (The PR #702 layout, one file per
// namespace+tenant, could half-commit a transaction across files; it was
// never wired live, so there is no stored data to migrate.)
//
// Safety invariants:
// - Load-failure overwrite guard: a file that could not be loaded is never
//   overwritten. Persist always re-reads the latest file and merges only the
//   dirty record keys onto it; if that re-read fails, nothing is written and
//   the dirty keys stay pending for the next flush. Live rows win; a merge
//   only ever applies keys this process actually changed.
// - Stale cache: reads reload a clean cache older than staleMs, and persist
//   merges onto a fresh read, so a second process (Nebula live server vs
//   chat-gateway provider runtime) does not clobber records it never saw.
// - Sandbox tenant gate: only sandbox tenants persist to MT's DMs. Any other
//   tenant degrades to in-memory-only with a warning, never a crash and
//   never another user's data in MT's inbox.
import { devStoreBackend } from "./dev-store-client.mjs";

export const DEV_STORE_SANDBOX_TENANTS = new Set([
  "spacemountainlive", // MT's community tenant (Nebula + StreamWeaver)
  "global",
  "__global__",
  "mt",
  "lainee",
  "dev-store-canary",
]);

const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

function keyPart(value, name) {
  if (typeof value !== "string" || !value.trim() || value.length > 300) {
    throw new Error(`${name} must be a non-empty string of at most 300 characters`);
  }
  return value;
}

// Shared per-backend registry: every domain in a process creates its own
// factory store instance, but they must share one cache/dirty set per file
// or instances would overwrite each other's namespaces.
const registries = new WeakMap();
function registryFor(backend) {
  let registry = registries.get(backend);
  if (!registry) {
    registry = { files: new Map(), tail: Promise.resolve(), warnedTenants: new Set(), lastError: null };
    registries.set(backend, registry);
  }
  return registry;
}

export class DevStoreJsonRecordStore {
  constructor(backend = devStoreBackend, options = {}) {
    this.backend = backend;
    this.registry = registryFor(backend);
    this.persistDelayMs = options.persistDelayMs ?? 1000;
    this.staleMs = options.staleMs ?? 30000;
    this.now = options.now ?? (() => Date.now());
    this.ready = false;
  }

  async initialize() {
    this.ready = true;
    if (!this.backend.enabled) {
      console.warn("[dev-store-json] disabled (DISCORD_BOT_TOKEN missing); records are in-memory only");
    }
  }

  async health() {
    return { ready: Boolean(this.backend.enabled) };
  }

  status() {
    return {
      enabled: Boolean(this.backend.enabled),
      files: [...this.registry.files.values()].map((file) => ({
        key: file.key,
        loaded: file.loaded,
        dirtyKeys: [...file.dirty.values()].reduce((sum, keys) => sum + keys.size, 0),
        loadError: file.loadError?.message ?? null,
      })),
      lastError: this.registry.lastError?.message ?? null,
    };
  }

  // Serialize every operation per backend: transactions, puts, and persists
  // can never interleave half-applied state.
  run(work) {
    const result = this.registry.tail.then(work, work);
    this.registry.tail = result.then(() => {}, () => {});
    return result;
  }

  fileFor(namespace, tenantId) {
    const service = namespace.split(":")[0];
    const sandbox = DEV_STORE_SANDBOX_TENANTS.has(tenantId);
    if (!sandbox && !this.registry.warnedTenants.has(tenantId)) {
      this.registry.warnedTenants.add(tenantId);
      console.warn(`[dev-store-json] tenant "${tenantId}" is outside the MT/Lainee sandbox; records stay in-memory only`);
    }
    const key = sandbox ? `json-records:${service}:${tenantId}` : `memory:${service}:${tenantId}`;
    let file = this.registry.files.get(key);
    if (!file) {
      file = {
        key,
        sandbox,
        data: {},
        loaded: false,
        loadError: null,
        lastLoadAt: 0,
        dirty: new Map(), // namespace -> Map(recordKey -> {value} | {deleted:true})
        timer: null,
      };
      this.registry.files.set(key, file);
    }
    return file;
  }

  async ensureLoaded(file) {
    if (!file.sandbox || !this.backend.enabled) {
      file.loaded = true;
      return;
    }
    const dirtyCount = [...file.dirty.values()].reduce((sum, keys) => sum + keys.size, 0);
    const stale = file.loaded && dirtyCount === 0 && this.now() - file.lastLoadAt > this.staleMs;
    if (file.loaded && !stale) return;
    try {
      const stored = await this.backend.load(file.key);
      file.data = stored && typeof stored === "object" ? stored : {};
      file.loaded = true;
      file.loadError = null;
      file.lastLoadAt = this.now();
    } catch (error) {
      // Degrade, don't die, and never overwrite: reads serve what we have
      // (possibly empty), persist re-reads before writing and will refuse
      // until a load succeeds.
      file.loadError = error;
      this.registry.lastError = error;
      console.error("[dev-store-json] load failed for " + file.key + ": " + error.message);
    }
  }

  schedulePersist(file) {
    if (!file.sandbox || !this.backend.enabled || file.timer) return;
    file.timer = setTimeout(() => {
      file.timer = null;
      this.run(() => this.persistFile(file)).catch((error) => {
        console.error("[dev-store-json] persist failed for " + file.key + ": " + error.message);
      });
    }, this.persistDelayMs);
    file.timer.unref?.();
  }

  // Merge dirty keys onto a fresh read of the file, then write once. If the
  // fresh read fails, write nothing: overwriting a store we could not read
  // is exactly how a transient Discord outage would erase MT's records.
  async persistFile(file) {
    const dirtyCount = [...file.dirty.values()].reduce((sum, keys) => sum + keys.size, 0);
    if (!file.sandbox || !this.backend.enabled || dirtyCount === 0) return;
    let latest;
    try {
      latest = await this.backend.load(file.key);
    } catch (error) {
      file.loadError = error;
      this.registry.lastError = error;
      throw error;
    }
    const merged = latest && typeof latest === "object" ? clone(latest) : {};
    for (const [namespace, keys] of file.dirty) {
      merged[namespace] ??= {};
      for (const [recordKey, change] of keys) {
        if (change.deleted) delete merged[namespace][recordKey];
        else merged[namespace][recordKey] = clone(change.value);
      }
      if (Object.keys(merged[namespace]).length === 0) delete merged[namespace];
    }
    const saveNow = this.backend.saveNow ?? this.backend.save;
    await saveNow.call(this.backend, file.key, merged);
    file.data = merged;
    file.dirty.clear();
    file.loaded = true;
    file.loadError = null;
    file.lastLoadAt = this.now();
  }

  markDirty(file, namespace, recordKey, change) {
    let keys = file.dirty.get(namespace);
    if (!keys) {
      keys = new Map();
      file.dirty.set(namespace, keys);
    }
    keys.set(recordKey, change);
    this.schedulePersist(file);
  }

  view(inTransaction) {
    const op = (work) => (inTransaction ? work() : this.run(work));
    return {
      get: (namespace, tenantId, recordKey) => op(async () => {
        keyPart(namespace, "namespace"); keyPart(tenantId, "tenantId"); keyPart(recordKey, "recordKey");
        const file = this.fileFor(namespace, tenantId);
        await this.ensureLoaded(file);
        return clone(file.data[namespace]?.[recordKey]);
      }),
      put: (namespace, tenantId, recordKey, value) => op(async () => {
        keyPart(namespace, "namespace"); keyPart(tenantId, "tenantId"); keyPart(recordKey, "recordKey");
        if (JSON.stringify(value) === undefined) throw new Error("Record value must be JSON serializable");
        const file = this.fileFor(namespace, tenantId);
        await this.ensureLoaded(file);
        file.data[namespace] ??= {};
        file.data[namespace][recordKey] = clone(value);
        this.markDirty(file, namespace, recordKey, { value: clone(value) });
      }),
      delete: (namespace, tenantId, recordKey) => op(async () => {
        keyPart(namespace, "namespace"); keyPart(tenantId, "tenantId"); keyPart(recordKey, "recordKey");
        const file = this.fileFor(namespace, tenantId);
        await this.ensureLoaded(file);
        const existed = recordKey in (file.data[namespace] ?? {});
        if (existed) {
          delete file.data[namespace][recordKey];
          this.markDirty(file, namespace, recordKey, { deleted: true });
        }
        return existed ? 1 : 0;
      }),
      list: (namespace, tenantId) => op(async () => {
        keyPart(namespace, "namespace"); keyPart(tenantId, "tenantId");
        const file = this.fileFor(namespace, tenantId);
        await this.ensureLoaded(file);
        const records = file.data[namespace] ?? {};
        return Object.keys(records).sort().map((key) => ({ key, value: clone(records[key]) }));
      }),
    };
  }

  get(namespace, tenantId, recordKey) { return this.view(false).get(namespace, tenantId, recordKey); }
  put(namespace, tenantId, recordKey, value) { return this.view(false).put(namespace, tenantId, recordKey, value); }
  delete(namespace, tenantId, recordKey) { return this.view(false).delete(namespace, tenantId, recordKey); }
  list(namespace, tenantId) { return this.view(false).list(namespace, tenantId); }

  // Atomic across namespaces of one service+tenant file: snapshot, apply,
  // roll back on throw, persist once (debounced) on success.
  async transaction(work) {
    if (typeof work !== "function") throw new TypeError("Transaction callback is required");
    return this.run(async () => {
      const snapshots = new Map();
      const snapshotFile = (file) => {
        if (!snapshots.has(file.key)) {
          snapshots.set(file.key, {
            file,
            data: clone(file.data),
            dirty: new Map([...file.dirty].map(([ns, keys]) => [ns, new Map(keys)])),
          });
        }
      };
      const base = this.view(true);
      const snap = async (ns, tenant) => {
        const file = this.fileFor(ns, tenant);
        await this.ensureLoaded(file);
        snapshotFile(file);
      };
      const tx = {
        get: async (ns, tenant, key) => { await snap(ns, tenant); return base.get(ns, tenant, key); },
        put: async (ns, tenant, key, value) => { await snap(ns, tenant); return base.put(ns, tenant, key, value); },
        delete: async (ns, tenant, key) => { await snap(ns, tenant); return base.delete(ns, tenant, key); },
        list: async (ns, tenant) => { await snap(ns, tenant); return base.list(ns, tenant); },
      };
      try {
        return await work(tx);
      } catch (error) {
        for (const { file, data, dirty } of snapshots.values()) {
          file.data = data;
          file.dirty = dirty;
        }
        throw error;
      }
    });
  }

  // Drain every pending persist now. Throws the first failure after
  // attempting all files, so shutdown/redeploy knows a write was lost.
  async flush() {
    return this.run(async () => {
      let firstError = null;
      for (const file of this.registry.files.values()) {
        if (file.timer) {
          clearTimeout(file.timer);
          file.timer = null;
        }
        try {
          await this.persistFile(file);
        } catch (error) {
          firstError ??= error;
        }
      }
      if (this.backend.flush) {
        try { await this.backend.flush(); } catch (error) { firstError ??= error; }
      }
      if (firstError) throw firstError;
    });
  }

  async close() {
    try {
      await this.flush();
    } catch (error) {
      console.error("[dev-store-json] close flush failed: " + error.message);
    }
  }
}

export function createDevStoreJsonRecordStore(backend, options) {
  return new DevStoreJsonRecordStore(backend, options);
}
