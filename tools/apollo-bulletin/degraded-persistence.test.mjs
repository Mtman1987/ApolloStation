import test from "node:test";
import assert from "node:assert/strict";
import { createBulletinServer } from "./server.mjs";
import { TursoBulletinStore } from "./turso-store.mjs";

// Regression: Turso write-quota exhaustion made every Bulletin startup throw
// on its persistence write; the fail-fast supervisor then stopped the whole
// node, crash-looping Node 1 and failing every deployment. Bulletin must
// degrade (stay up, report persistenceDegraded) and recover on its own.

const blocked = () => new Error(
  "Turso SQL error: Operation was blocked: SQL write operations are forbidden (writes are blocked, do you need to upgrade your plan?)",
);

function withEnv(overrides, run) {
  const previous = {};
  for (const [key, value] of Object.entries(overrides)) {
    previous[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  return Promise.resolve()
    .then(run)
    .finally(() => {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });
}

test("Bulletin starts degraded instead of dying when persistence writes are blocked", async () => {
  await withEnv(
    {
      APOLLO_BULLETIN_USE_HOSTLESS_CRON: "1",
      APOLLO_BULLETIN_ENABLE_BROWSER: undefined,
      APOLLO_BULLETIN_REQUIRE_TURSO: undefined,
    },
    async () => {
      const store = {
        async loadQueue() { throw blocked(); },
        async saveQueue() { throw blocked(); },
        async loadBrowserState() { throw blocked(); },
        async saveBrowserState() { throw blocked(); },
      };
      const app = createBulletinServer({ port: 0, store });
      try {
        const address = await app.listen();
        const response = await fetch(`http://127.0.0.1:${address.port}/health/ready`);
        const body = await response.json();
        assert.equal(response.status, 503);
        assert.equal(body.ready, false);
        assert.equal(body.persistenceDegraded, true);
      } finally {
        await app.close();
      }
    },
  );
});

test("Bulletin recovers persistence on a later tick once writes work again", async () => {
  await withEnv(
    {
      APOLLO_BULLETIN_USE_HOSTLESS_CRON: undefined,
      APOLLO_BULLETIN_ENABLE_BROWSER: undefined,
      APOLLO_BULLETIN_REQUIRE_TURSO: undefined,
      APOLLO_BULLETIN_RECOVERY_RETRY_MS: "50",
    },
    async () => {
      let failWrites = true;
      let saved = null;
      const store = {
        async loadQueue() { if (failWrites) throw blocked(); return saved; },
        async saveQueue(state) { if (failWrites) throw blocked(); saved = structuredClone(state); },
        async loadBrowserState() { return null; },
        async saveBrowserState() { if (failWrites) throw blocked(); },
      };
      const app = createBulletinServer({ port: 0, store });
      try {
        const address = await app.listen();
        const origin = `http://127.0.0.1:${address.port}`;
        const before = await (await fetch(`${origin}/health/ready`)).json();
        assert.equal(before.persistenceDegraded, true);
        failWrites = false;
        const deadline = Date.now() + 8000;
        let after = before;
        while (Date.now() < deadline && after.persistenceDegraded) {
          await new Promise((resolve) => setTimeout(resolve, 250));
          after = await (await fetch(`${origin}/health/ready`)).json();
        }
        assert.equal(after.persistenceDegraded, false);
        assert.notEqual(saved, null);
      } finally {
        await app.close();
      }
    },
  );
});

test("TursoBulletinStore reads survive blocked DDL when the table already exists", async () => {
  const adapter = {
    async execute(sql) {
      if (/CREATE TABLE|INSERT/i.test(sql)) throw blocked();
      return { rows: [[JSON.stringify({ tasks: [{ id: "t1", status: "scheduled" }], activity: [] })]] };
    },
  };
  const store = new TursoBulletinStore({ url: "libsql://example", authToken: "token", adapter });
  const queue = await store.loadQueue();
  assert.equal(queue.tasks.length, 1);
  assert.ok(store.initializeError);
  await assert.rejects(() => store.saveQueue(queue), /write operations are forbidden/);
});
