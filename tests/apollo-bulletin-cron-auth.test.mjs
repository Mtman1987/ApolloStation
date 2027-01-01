import test from "node:test";
import assert from "node:assert/strict";
import { resolveCronToken } from "../tools/apollo-bulletin/cron-auth.mjs";

test("cron authentication never falls back to interactive browser or preview credentials", () => {
  assert.equal(resolveCronToken({ APOLLO_BROWSER_CONTROL_PASSWORD: "browser-secret", APOLLO_PREVIEW_PASSWORD: "preview-secret" }), "");
  assert.equal(resolveCronToken({ APOLLO_BULLETIN_CRON_TOKEN: "dedicated-cron" }), "dedicated-cron");
  assert.equal(resolveCronToken({ APOLLO_BULLETIN_CRON_TOKEN: "  dedicated-cron  ", APOLLO_PREVIEW_PASSWORD: "preview-secret" }), "dedicated-cron");
});
