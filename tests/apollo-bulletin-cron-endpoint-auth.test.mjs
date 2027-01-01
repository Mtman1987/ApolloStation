import test from "node:test";
import assert from "node:assert/strict";
import { createBulletinServer } from "../tools/apollo-bulletin/server.mjs";

test("cron HTTP endpoint rejects interactive credentials when dedicated token is absent", async () => {
  const previous = {
    cron: process.env.APOLLO_BULLETIN_CRON_TOKEN,
    browser: process.env.APOLLO_BROWSER_CONTROL_PASSWORD,
    preview: process.env.APOLLO_PREVIEW_PASSWORD,
    hostless: process.env.APOLLO_BULLETIN_USE_HOSTLESS_CRON,
    browserEnabled: process.env.APOLLO_BULLETIN_ENABLE_BROWSER,
    turso: process.env.APOLLO_BULLETIN_REQUIRE_TURSO,
  };
  delete process.env.APOLLO_BULLETIN_CRON_TOKEN;
  process.env.APOLLO_BROWSER_CONTROL_PASSWORD = "interactive-only";
  process.env.APOLLO_PREVIEW_PASSWORD = "preview-only";
  process.env.APOLLO_BULLETIN_USE_HOSTLESS_CRON = "1";
  delete process.env.APOLLO_BULLETIN_ENABLE_BROWSER;
  delete process.env.APOLLO_BULLETIN_REQUIRE_TURSO;
  const store = { async loadQueue() { return { tasks: [], activity: [] }; }, async saveQueue() {}, async loadBrowserState() { return null; }, async saveBrowserState() {} };
  const app = createBulletinServer({ port: 0, store });
  try {
    const address = await app.listen();
    const response = await fetch("http://127.0.0.1:" + address.port + "/api/cron/tick", { method: "POST", headers: { authorization: "Bearer interactive-only" } });
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { error: "Bulletin cron authentication is not configured" });
  } finally {
    await app.close();
    const restore = { APOLLO_BULLETIN_CRON_TOKEN: previous.cron, APOLLO_BROWSER_CONTROL_PASSWORD: previous.browser, APOLLO_PREVIEW_PASSWORD: previous.preview, APOLLO_BULLETIN_USE_HOSTLESS_CRON: previous.hostless, APOLLO_BULLETIN_ENABLE_BROWSER: previous.browserEnabled, APOLLO_BULLETIN_REQUIRE_TURSO: previous.turso };
    for (const [key, value] of Object.entries(restore)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  }
});
