import test from "node:test";
import assert from "node:assert/strict";
import { createBulletinServer } from "../tools/apollo-bulletin/server.mjs";

test("failed Hostless tick records failure but never durable completion proof", async () => {
  const previous = {
    cron: process.env.APOLLO_BULLETIN_USE_HOSTLESS_CRON,
    token: process.env.APOLLO_BULLETIN_CRON_TOKEN,
    browser: process.env.APOLLO_BULLETIN_ENABLE_BROWSER,
    turso: process.env.APOLLO_BULLETIN_REQUIRE_TURSO,
  };
  process.env.APOLLO_BULLETIN_USE_HOSTLESS_CRON = "1";
  process.env.APOLLO_BULLETIN_CRON_TOKEN = "test-only-cron-token";
  delete process.env.APOLLO_BULLETIN_ENABLE_BROWSER;
  delete process.env.APOLLO_BULLETIN_REQUIRE_TURSO;
  let failNextSave = false;
  let persisted = { tasks: [], activity: [] };
  const store = {
    async loadQueue() { return structuredClone(persisted); },
    async saveQueue(value) {
      if (failNextSave) { failNextSave = false; throw new Error("injected durable-write failure"); }
      persisted = structuredClone(value);
    },
    async loadBrowserState() { return null; },
    async saveBrowserState() {},
  };
  const app = createBulletinServer({ port: 0, store });
  try {
    const address = await app.listen();
    failNextSave = true;
    const endpoint = "http://127.0.0.1:" + address.port;
    const accepted = await fetch(endpoint + "/api/cron/tick", { method: "POST", headers: { authorization: "Bearer test-only-cron-token" } });
    assert.equal(accepted.status, 202);
    await accepted.text();
    let activity = [];
    for (let attempt = 0; attempt < 30; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 20));
      const response = await fetch(endpoint + "/api/tasks");
      activity = (await response.json()).activity;
      if (activity.some(item => item.event === "hostless-cron-tick-failed")) break;
    }
    assert.ok(activity.some(item => item.event === "hostless-cron-tick-failed"));
    assert.equal(activity.some(item => item.event === "hostless-cron-tick-completed"), false);
    const health = await (await fetch(endpoint + "/health/ready")).json();
    assert.equal(health.ready, false);
    assert.equal(health.lastCronSuccessAt, null);
  } finally {
    await app.close();
    for (const [key, value] of Object.entries({ APOLLO_BULLETIN_USE_HOSTLESS_CRON: previous.cron, APOLLO_BULLETIN_CRON_TOKEN: previous.token, APOLLO_BULLETIN_ENABLE_BROWSER: previous.browser, APOLLO_BULLETIN_REQUIRE_TURSO: previous.turso })) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});
