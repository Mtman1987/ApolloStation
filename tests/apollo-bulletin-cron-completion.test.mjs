import test from "node:test";
import assert from "node:assert/strict";
import { createBulletinServer } from "../tools/apollo-bulletin/server.mjs";

test("failed Hostless cron tick records failure and never records completion", async () => {
  const previous = {
    cron: process.env.APOLLO_BULLETIN_CRON_TOKEN,
    useCron: process.env.APOLLO_BULLETIN_USE_HOSTLESS_CRON,
    enableBrowser: process.env.APOLLO_BULLETIN_ENABLE_BROWSER,
    requireTurso: process.env.APOLLO_BULLETIN_REQUIRE_TURSO,
  };
  process.env.APOLLO_BULLETIN_CRON_TOKEN = "test-cron-token";
  process.env.APOLLO_BULLETIN_USE_HOSTLESS_CRON = "1";
  delete process.env.APOLLO_BULLETIN_ENABLE_BROWSER;
  delete process.env.APOLLO_BULLETIN_REQUIRE_TURSO;

  let persisted = { tasks: [], activity: [] };
  const activity = [];
  const nativePush = Array.prototype.push;
  activity.push = function (...items) {
    if (items.some(item => item?.event === "hostless-cron-tick-started")) {
      throw new Error("injected cron tick failure before work");
    }
    return nativePush.apply(this, items);
  };
  const store = {
    async loadQueue() { return { tasks: [], activity }; },
    async saveQueue(value) { persisted = structuredClone(value); },
    async loadBrowserState() { return null; },
    async saveBrowserState() {},
  };
  const app = createBulletinServer({ port: 0, store });
  try {
    const address = await app.listen();
    const origin = "http://127.0.0.1:" + address.port;
    const response = await fetch(origin + "/api/cron/tick", {
      method: "POST",
      headers: { authorization: "Bearer test-cron-token" },
    });
    assert.equal(response.status, 202);
    assert.deepEqual(await response.json(), { accepted: true });

    for (let attempt = 0; attempt < 40; attempt += 1) {
      if (persisted.activity.some(item => item.event === "hostless-cron-tick-failed")) break;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.ok(persisted.activity.some(item => item.event === "hostless-cron-tick-failed"));
    assert.equal(persisted.activity.some(item => item.event === "hostless-cron-tick-completed"), false);
  } finally {
    await app.close();
    for (const [key, value] of [
      ["APOLLO_BULLETIN_CRON_TOKEN", previous.cron],
      ["APOLLO_BULLETIN_USE_HOSTLESS_CRON", previous.useCron],
      ["APOLLO_BULLETIN_ENABLE_BROWSER", previous.enableBrowser],
      ["APOLLO_BULLETIN_REQUIRE_TURSO", previous.requireTurso],
    ]) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});
