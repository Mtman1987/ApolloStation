import test from "node:test";
import assert from "node:assert/strict";
import { gzipSync } from "node:zlib";
import { createDevStoreJsonRecordStore } from "../scripts/hostless/dev-store-json.mjs";
import { createDevStoreClient } from "../packages/async-json-store/dev-store-client.mjs";
import { createAsyncJsonRecordStore } from "../packages/async-json-store/factory.mjs";

function fakeBackend(seed = {}) {
  const files = new Map(Object.entries(seed));
  return {
    files,
    enabled: true,
    load: async (key) => (files.has(key) ? JSON.parse(JSON.stringify(files.get(key))) : null),
    saveNow: async (key, value) => files.set(key, JSON.parse(JSON.stringify(value))),
  };
}
const opts = { persistDelayMs: 5 };

test("put/get/list/delete round-trip; one file per service+tenant, namespaces nested", async () => {
  const backend = fakeBackend();
  const store = createDevStoreJsonRecordStore(backend, opts);
  await store.initialize();
  await store.put("nebula-arcade:tag", "spacemountainlive", "coins", { coins: 42 });
  await store.put("nebula-arcade:game-runtime", "spacemountainlive", "state", { level: 3 });
  assert.deepEqual(await store.get("nebula-arcade:tag", "spacemountainlive", "coins"), { coins: 42 });
  assert.deepEqual((await store.list("nebula-arcade:tag", "spacemountainlive")).map((r) => r.key), ["coins"]);
  await store.flush();
  assert.deepEqual([...backend.files.keys()], ["json-records:nebula-arcade:spacemountainlive"]);
  assert.deepEqual(backend.files.get("json-records:nebula-arcade:spacemountainlive"), {
    "nebula-arcade:tag": { coins: { coins: 42 } },
    "nebula-arcade:game-runtime": { state: { level: 3 } },
  });
  assert.equal(await store.delete("nebula-arcade:tag", "spacemountainlive", "coins"), 1);
  assert.equal(await store.get("nebula-arcade:tag", "spacemountainlive", "coins"), undefined);
  assert.equal((await store.health()).ready, true);
});

test("records survive a restart (fresh store, same files)", async () => {
  const backend = fakeBackend({ "json-records:streamweaver:spacemountainlive": { "streamweaver:bic": { victims: 130 } } });
  const store = createDevStoreJsonRecordStore(backend, opts);
  assert.deepEqual(await store.get("streamweaver:bic", "spacemountainlive", "victims"), 130);
});

test("namespace and service isolation: same key, different services/tenants", async () => {
  const backend = fakeBackend();
  const store = createDevStoreJsonRecordStore(backend, opts);
  await store.put("nebula-arcade:tag", "spacemountainlive", "k", 1);
  await store.put("streamweaver:bic", "spacemountainlive", "k", 2);
  await store.put("nebula-arcade:tag", "mt", "k", 3);
  await store.flush();
  assert.equal(backend.files.size, 3);
  assert.equal(await store.get("nebula-arcade:tag", "spacemountainlive", "k"), 1);
  assert.equal(await store.get("streamweaver:bic", "spacemountainlive", "k"), 2);
});

test("load failure never overwrites: persist refuses until a load succeeds", async () => {
  const backend = fakeBackend({ "json-records:nebula-arcade:spacemountainlive": { "nebula-arcade:tag": { coins: 999 } } });
  const realLoad = backend.load;
  let failing = true;
  backend.load = async (key) => { if (failing) throw new Error("discord HTTP 503"); return realLoad(key); };
  const store = createDevStoreJsonRecordStore(backend, opts);
  await store.put("nebula-arcade:tag", "spacemountainlive", "level", 1);
  await assert.rejects(() => store.flush(), /503/);
  assert.deepEqual(backend.files.get("json-records:nebula-arcade:spacemountainlive"), { "nebula-arcade:tag": { coins: 999 } });
  failing = false;
  await store.flush();
  assert.deepEqual(backend.files.get("json-records:nebula-arcade:spacemountainlive"), {
    "nebula-arcade:tag": { coins: 999, level: 1 },
  });
});

test("cross-process merge: persist applies dirty keys onto the latest file", async () => {
  const backend = fakeBackend();
  const a = createDevStoreJsonRecordStore(backend, opts);
  await a.put("nebula-arcade:tag", "spacemountainlive", "from-a", 1);
  await a.flush();
  const file = backend.files.get("json-records:nebula-arcade:spacemountainlive");
  file["nebula-arcade:game-runtime"] = { state: "other-process" };
  await a.put("nebula-arcade:tag", "spacemountainlive", "from-a-2", 2);
  await a.flush();
  assert.deepEqual(backend.files.get("json-records:nebula-arcade:spacemountainlive"), {
    "nebula-arcade:tag": { "from-a": 1, "from-a-2": 2 },
    "nebula-arcade:game-runtime": { state: "other-process" },
  });
});

test("transaction is atomic across namespaces and rolls back on throw", async () => {
  const backend = fakeBackend();
  const store = createDevStoreJsonRecordStore(backend, opts);
  await store.put("nebula-arcade:tag", "spacemountainlive", "coins", 10);
  await store.flush();
  await assert.rejects(() => store.transaction(async (tx) => {
    await tx.put("nebula-arcade:tag", "spacemountainlive", "coins", 0);
    await tx.put("nebula-arcade:game-runtime", "spacemountainlive", "state", "x");
    throw new Error("boom");
  }), /boom/);
  assert.equal(await store.get("nebula-arcade:tag", "spacemountainlive", "coins"), 10);
  assert.equal(await store.get("nebula-arcade:game-runtime", "spacemountainlive", "state"), undefined);
  await store.transaction(async (tx) => {
    await tx.put("nebula-arcade:tag", "spacemountainlive", "coins", 11);
    await tx.put("nebula-arcade:game-runtime", "spacemountainlive", "state", "y");
  });
  await store.flush();
  assert.deepEqual(backend.files.get("json-records:nebula-arcade:spacemountainlive"), {
    "nebula-arcade:tag": { coins: 11 },
    "nebula-arcade:game-runtime": { state: "y" },
  });
});

test("sandbox tenant gate: non-sandbox tenants never reach the backend", async () => {
  const backend = fakeBackend();
  const store = createDevStoreJsonRecordStore(backend, opts);
  await store.put("nebula-arcade:tag", "some-other-streamer", "coins", 5);
  assert.equal(await store.get("nebula-arcade:tag", "some-other-streamer", "coins"), 5);
  await store.flush();
  assert.equal(backend.files.size, 0);
});

test("flush drains debounced persists; close flushes too", async () => {
  const backend = fakeBackend();
  const store = createDevStoreJsonRecordStore(backend, { persistDelayMs: 60000 });
  await store.put("streamweaver:bic", "spacemountainlive", "victims", 7);
  assert.equal(backend.files.size, 0);
  await store.flush();
  assert.equal(backend.files.get("json-records:streamweaver:spacemountainlive")["streamweaver:bic"].victims, 7);
  await store.put("streamweaver:bic", "spacemountainlive", "victims", 8);
  await store.close();
  assert.equal(backend.files.get("json-records:streamweaver:spacemountainlive")["streamweaver:bic"].victims, 8);
});

test("factory dev-store mode scopes by service and persists via backend", async () => {
  const backend = fakeBackend();
  const store = createAsyncJsonRecordStore({ service: "streamweaver", mode: "dev-store", devStoreBackend: backend });
  await store.initialize();
  await store.put("bic", "spacemountainlive", "victims", 130);
  await store.flush();
  assert.deepEqual(backend.files.get("json-records:streamweaver:spacemountainlive"), {
    "streamweaver:bic": { victims: 130 },
  });
  assert.equal((await store.health()).ready, true);
  await store.close();
});

test("client findMessage paginates past 100 messages", async () => {
  const filler = Array.from({ length: 100 }, (_, i) => ({ id: String(1000 - i), content: "chat", attachments: [] }));
  const target = { id: "1", content: "spacemountain-dev-store:json-records:nebula-arcade:spacemountainlive", attachments: [{ url: "https://cdn.example/store.json.gz" }] };
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(String(url));
    if (String(url).includes("/messages?")) {
      const before = new URL(url).searchParams.get("before");
      return { ok: true, status: 200, json: async () => (before ? [target] : filler) };
    }
    const buf = gzipSync(Buffer.from(JSON.stringify({ ok: true }), "utf8"));
    return { ok: true, status: 200, arrayBuffer: async () => buf };
  };
  const client = createDevStoreClient({ token: "t", userId: "u", channelId: "c", fetchImpl });
  assert.deepEqual(await client.load("json-records:nebula-arcade:spacemountainlive"), { ok: true });
  assert.ok(calls.some((u) => u.includes("before=901")), "second page requested with before cursor");
});

test("client load evicts stale cached attachment URL and retries fresh", async () => {
  const stale = { id: "9", content: "spacemountain-dev-store:k", attachments: [{ url: "https://cdn.example/expired.json.gz" }] };
  const fresh = { id: "9", content: "spacemountain-dev-store:k", attachments: [{ url: "https://cdn.example/fresh.json.gz" }] };
  let listCalls = 0;
  const fetchImpl = async (url) => {
    if (String(url).includes("/messages?")) {
      listCalls += 1;
      return { ok: true, status: 200, json: async () => [listCalls === 1 ? stale : fresh] };
    }
    if (String(url).includes("expired")) return { ok: false, status: 403 };
    const buf = gzipSync(Buffer.from(JSON.stringify({ v: 2 }), "utf8"));
    return { ok: true, status: 200, arrayBuffer: async () => buf };
  };
  const client = createDevStoreClient({ token: "t", userId: "u", channelId: "c", fetchImpl });
  assert.deepEqual(await client.load("k"), { v: 2 });
  assert.equal(listCalls, 2);
});

test("client flush writes debounced saves immediately", async () => {
  const writes = [];
  const fetchImpl = async (url, init = {}) => {
    if (String(url).includes("/messages?")) return { ok: true, status: 200, json: async () => [] };
    writes.push(init.method);
    return { ok: true, status: 200, json: async () => ({ id: "42", content: "x", attachments: [{ url: "https://cdn.example/a" }] }) };
  };
  const client = createDevStoreClient({ token: "t", userId: "u", channelId: "c", fetchImpl, debounceMs: 60000 });
  client.save("movie-night:mt", { a: 1 });
  assert.equal(writes.length, 0);
  await client.flush();
  assert.deepEqual(writes, ["POST"]);
  assert.ok(client.status.lastFlushAt);
});

test("client retries Discord 429 with retry_after instead of failing load", async () => {
  let calls = 0;
  const fetchImpl = async (url) => {
    if (String(url).includes("/messages?")) {
      calls += 1;
      if (calls === 1) return { ok: false, status: 429, json: async () => ({ retry_after: 0.01 }) };
      return { ok: true, status: 200, json: async () => [{ id: "1", content: "spacemountain-dev-store:k", attachments: [{ url: "https://cdn.example/a" }] }] };
    }
    const buf = gzipSync(Buffer.from(JSON.stringify({ v: 3 }), "utf8"));
    return { ok: true, status: 200, arrayBuffer: async () => buf };
  };
  const client = createDevStoreClient({ token: "t", userId: "u", channelId: "c", fetchImpl });
  assert.deepEqual(await client.load("k"), { v: 3 });
  assert.equal(calls, 2);
});

test("client load re-fetches cached message so cross-process edits are seen (GIF hide persists)", async () => {
  // Another process edits the store message in place: same message id,
  // new attachment. The old signed URL still serves the pre-edit file,
  // so downloading through the forever-cache would resurrect gifEnabled.
  let currentUrl = "https://cdn.example/before-hide.json.gz";
  const message = () => ({ id: "9", content: "spacemountain-dev-store:k", attachments: [{ url: currentUrl }] });
  const fetchImpl = async (url) => {
    const u = String(url);
    if (u.includes("/messages?")) return { ok: true, status: 200, json: async () => [message()] };
    if (u.endsWith("/messages/9")) return { ok: true, status: 200, json: async () => message() };
    const value = u.includes("before-hide") ? { gifEnabled: true } : { gifEnabled: false };
    const buf = gzipSync(Buffer.from(JSON.stringify(value), "utf8"));
    return { ok: true, status: 200, arrayBuffer: async () => buf };
  };
  const gateway = createDevStoreClient({ token: "t", userId: "u", channelId: "c", fetchImpl });
  assert.deepEqual(await gateway.load("k"), { gifEnabled: true });
  currentUrl = "https://cdn.example/after-hide.json.gz"; // web process hid the GIF
  // Burst cache window (1.5s) coalesces one action's repeated loads;
  // cross-process edits are seen on the first load after it.
  await new Promise((resolve) => setTimeout(resolve, 1600));
  assert.deepEqual(await gateway.load("k"), { gifEnabled: false });
});

test("burst loads coalesce and one history scan serves every key (rate-limit storm fix)", async () => {
  let listCalls = 0;
  let messageCalls = 0;
  const marker = (key, id) => ({ id, content: `spacemountain-dev-store:${key}`,
    attachments: [{ url: `https://cdn.example/${id}.json.gz` }] });
  const fetchImpl = async (url) => {
    const u = String(url);
    if (u.includes("/messages?")) {
      listCalls += 1;
      return { ok: true, status: 200, headers: new Headers(),
        json: async () => [marker("a", "1"), marker("b", "2")] };
    }
    if (/\/messages\/\d+$/.test(u)) {
      messageCalls += 1;
      const id = u.split("/").at(-1);
      return { ok: true, status: 200, headers: new Headers(),
        json: async () => marker(id === "1" ? "a" : "b", id) };
    }
    const buf = gzipSync(Buffer.from(JSON.stringify({ ok: true }), "utf8"));
    return { ok: true, status: 200, headers: new Headers(), arrayBuffer: async () => buf };
  };
  const client = createDevStoreClient({ token: "t", userId: "u", channelId: "c", fetchImpl });
  await client.load("a");
  await client.load("a"); // burst cache: no second Discord call
  await client.load("b"); // shared marker scan: no second pagination
  assert.equal(listCalls, 1);
  assert.equal(messageCalls, 0);
});
