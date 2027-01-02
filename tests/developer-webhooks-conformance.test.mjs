import assert from "node:assert/strict";
import test from "node:test";
import { PlatformDataService } from "../packages/platform-data-core/dist/index.js";
import { verifySpmtWebhook } from "../packages/sdk/dist/webhooks.js";

const NOW = "2027-01-02T13:55:00.000Z";
function fixture() {
  const webhooks = new Map();
  const store = {
    transaction: (work) => work(),
    getWebhook: (id) => webhooks.get(id),
    putWebhook: (value) => webhooks.set(value.id, value),
    listWebhooks: (tenantId, appId) => [...webhooks.values()].filter((w) => w.tenantId === tenantId && (!appId || w.appId === appId)),
  };
  let seq = 0;
  const data = new PlatformDataService({
    store, auth: {}, webhookKey: Buffer.alloc(32, 7), now: () => NOW,
    idFactory: (prefix) => `${prefix}_${++seq}`, tokenFactory: () => `fixture-signing-value-${seq}`,
  });
  return { data, webhooks };
}

test("cross-tenant disable is refused before any mutation", () => {
  const { data } = fixture();
  const { webhook } = data.createWebhook({ tenantId: "tenant-a", appId: "app-a", url: "https://hooks.example.test/a", events: ["workspace.changed"] });
  assert.throws(() => data.disableWebhook(webhook.id, "tenant-b"), /another tenant|not found/i);
  assert.equal(data.listWebhooks("tenant-a")[0].disabledAt, undefined);
  const disabled = data.disableWebhook(webhook.id, "tenant-a");
  assert.equal(disabled.disabledAt, NOW);
});

test("one failing endpoint does not block delivery to the rest, failures still surface", async () => {
  const { data } = fixture();
  data.createWebhook({ tenantId: "tenant-a", appId: "app-a", url: "https://hooks.example.test/bad", events: ["workspace.changed"] });
  data.createWebhook({ tenantId: "tenant-a", appId: "app-a", url: "https://hooks.example.test/good", events: ["workspace.changed"] });
  data.createWebhook({ tenantId: "tenant-a", appId: "app-a", url: "https://hooks.example.test/other", events: ["other.event"] });
  const sent = [];
  await assert.rejects(
    () => data.deliverWebhookEvent({ eventId: "evt-1", tenantId: "tenant-a", type: "workspace.changed", payload: { revision: 2 } },
      async (url) => { sent.push(url); if (url.endsWith("/bad")) throw new Error("endpoint down"); }),
    /1 of 2 webhook deliveries failed/,
  );
  assert.deepEqual(sent.sort(), ["https://hooks.example.test/bad", "https://hooks.example.test/good"]);
});

test("external receiver verifies signed delivery and rejects tamper, stale, and wrong value", async () => {
  const { data } = fixture();
  const { webhook, signingSecret } = data.createWebhook({ tenantId: "tenant-a", appId: "app-a", url: "https://hooks.example.test/a", events: ["workspace.changed"] });
  let delivery;
  const summary = await data.deliverWebhookEvent({ eventId: "evt-9", tenantId: "tenant-a", type: "workspace.changed", payload: { revision: 3 } },
    async (url, body, headers) => { delivery = { url, body, headers }; });
  assert.deepEqual(summary, { attempted: 1, delivered: 1, failed: 0 });
  const verified = verifySpmtWebhook({ signingSecret, headers: delivery.headers, rawBody: delivery.body, now: NOW });
  assert.equal(verified.event.id, "evt-9");
  assert.equal(verified.event.type, "workspace.changed");
  assert.equal(verified.webhookId, webhook.id);
  assert.throws(() => verifySpmtWebhook({ signingSecret, headers: delivery.headers, rawBody: delivery.body.replace("3", "4"), now: NOW }), /signature/i);
  assert.throws(() => verifySpmtWebhook({ signingSecret: "wrong-fixture-value", headers: delivery.headers, rawBody: delivery.body, now: NOW }), /signature/i);
  assert.throws(() => verifySpmtWebhook({ signingSecret, headers: delivery.headers, rawBody: delivery.body, now: "2027-01-02T14:01:00.000Z" }), /stale|timestamp/i);
  assert.throws(() => verifySpmtWebhook({ signingSecret, headers: {}, rawBody: delivery.body, now: NOW }), /missing/i);
});
