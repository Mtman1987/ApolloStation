import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { assertAppSettingsDefinitionV1, assertCapabilityWiringManifestV1, assertOverlayWidgetManifestV1 } from "../packages/contracts/dist/index.js";
import { SpmtClient } from "../packages/sdk/dist/index.js";
import { REFERENCE_APP_SETTINGS, startReferenceApp, submitReferenceJob } from "../apps/reference-app/dist/index.js";

// Conformance evidence for reference-app.integration-conformance. This file
// imports the reference app itself and only the public contracts, SDK, embed,
// and UI packages it claims. It deliberately does not import the CLI package,
// so it runs without a cli dist build artifact.

function fakeElement(tag) {
  return {
    tag, id: "", className: "", textContent: "", dataset: {}, children: [],
    style: { values: {}, zIndex: "", setProperty(k, v) { this.values[k] = v; } },
    append(child) { this.children.push(child); },
  };
}

function fakeDom(origin = "https://reference.example.test") {
  const byId = new Map();
  const documentElement = fakeElement("html");
  const head = fakeElement("head");
  const body = fakeElement("body");
  const document = {
    documentElement, head, body,
    getElementById: (id) => byId.get(id) ?? [...head.children, ...body.children].find((el) => el.id === id) ?? null,
    createElement: (tag) => fakeElement(tag),
  };
  const listeners = new Map();
  const posted = [];
  const parent = { postMessage: (message, targetOrigin) => posted.push({ message, targetOrigin }) };
  const window = {
    parent,
    addEventListener: (type, fn) => listeners.set(type, fn),
    removeEventListener: (type, fn) => { if (listeners.get(type) === fn) listeners.delete(type); },
  };
  const location = { origin };
  return { document, window, location, parent, posted, listeners,
    dispatch: (event) => listeners.get("message")?.(event) };
}

function withDom(dom, fn) {
  const saved = { document: globalThis.document, window: globalThis.window, location: globalThis.location };
  globalThis.document = dom.document; globalThis.window = dom.window; globalThis.location = dom.location;
  try { return fn(); } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete globalThis[key]; else globalThis[key] = value;
    }
  }
}

const OPTIONS = { appId: "reference-app", tenantId: "tenant-a", spmtBaseUrl: "https://spmt.example.test", hostOrigin: "https://shell.example.test", surfaceMode: "shell" };

test("reference settings satisfy the public app-settings contract, secret write-only with no default", () => {
  assert.equal(assertAppSettingsDefinitionV1(REFERENCE_APP_SETTINGS), REFERENCE_APP_SETTINGS);
  assert.equal(REFERENCE_APP_SETTINGS.appId, "reference-app");
  const secret = REFERENCE_APP_SETTINGS.fields.find((field) => field.sensitive);
  assert.ok(secret);
  assert.equal("defaultValue" in secret, false);
  assert.equal(new Set(REFERENCE_APP_SETTINGS.fields.map((f) => f.key)).size, REFERENCE_APP_SETTINGS.fields.length);
});

test("reference job goes through the public SDK with owner, capability, metering, idempotency, and correlation intact", async () => {
  const calls = [];
  const client = new SpmtClient({
    baseUrl: "https://spmt.example.test", appId: "reference-app", getAccessToken: () => "fixture-token",
    fetchImpl: async (url, init = {}) => {
      calls.push({ url: String(url), init });
      return new Response(JSON.stringify({ duplicate: false, job: { jobId: "job-1" } }), { status: 201, headers: { "content-type": "application/json" } });
    },
  });
  await submitReferenceJob(client, { tenantId: "tenant-a", userId: "user-a", idempotencyKey: "ref-1", correlationId: "corr-1" });
  await submitReferenceJob(client, { tenantId: "tenant-a", userId: "user-a", idempotencyKey: "ref-2", correlationId: "corr-2", executionTarget: "companion" });
  assert.equal(calls.length, 2);
  const [hosted, companion] = calls.map((call) => ({ ...call, headers: Object.fromEntries(new Headers(call.init.headers).entries()), body: JSON.parse(call.init.body) }));
  assert.equal(hosted.url, "https://spmt.example.test/v1/jobs");
  assert.equal(hosted.init.method, "POST");
  assert.equal(hosted.headers["x-spmt-app"], "reference-app");
  assert.equal(hosted.headers["x-spmt-tenant"], "tenant-a");
  assert.equal(hosted.headers["idempotency-key"], "ref-1");
  assert.equal(hosted.headers["x-correlation-id"] ?? hosted.headers["x-spmt-correlation-id"], "corr-1");
  assert.deepEqual(
    { schemaVersion: hosted.body.schemaVersion, ownerAppId: hosted.body.ownerAppId, capabilityId: hosted.body.capabilityId, executionOwner: hosted.body.executionOwner, billedUserId: hosted.body.billedUserId, meteredResource: hosted.body.meteredResource, usageQuantity: hosted.body.usageQuantity, executionTarget: hosted.body.executionTarget, meteringTarget: hosted.body.meteringTarget, input: hosted.body.input },
    { schemaVersion: 1, ownerAppId: "reference-app", capabilityId: "reference-app.integration-conformance", executionOwner: "reference-app", billedUserId: "user-a", meteredResource: "hosted-worker-minutes", usageQuantity: 1, executionTarget: "hosted", meteringTarget: "hosted", input: { fixture: "public-contract-only" } },
  );
  assert.equal(companion.body.executionTarget, "companion");
  assert.equal(companion.body.meteringTarget, "companion");
});

test("embedded start posts child.ready to the exact host origin and returns a contract-valid widget", () => {
  const dom = fakeDom();
  const { widget, bridge } = withDom(dom, () => { const started = startReferenceApp(OPTIONS); started.bridge.stop(); return started; });
  assert.equal(assertOverlayWidgetManifestV1(widget), widget);
  assert.equal(widget.appId, "reference-app");
  assert.equal(widget.supportsAudio, false);
  assert.equal(widget.supportsInteraction, false);
  assert.deepEqual(dom.posted, [{ message: { protocol: "spmt.embed", version: 1, type: "child.ready", appId: "reference-app" }, targetOrigin: "https://shell.example.test" }]);
  assert.equal(dom.document.documentElement.dataset.spmtSurface, "shell");
  assert.deepEqual(dom.document.body.children.map((el) => el.id), ["spmt-portal-floating", "spmt-portal-modal", "spmt-portal-toast"]);
  assert.equal(dom.listeners.has("message"), false);
});

test("overlay start installs no portal roots", () => {
  const dom = fakeDom();
  withDom(dom, () => startReferenceApp({ ...OPTIONS, surfaceMode: "overlay" }));
  assert.equal(dom.document.documentElement.dataset.spmtSurface, "overlay");
  assert.equal(dom.document.body.children.length, 0);
});

test("bridge applies only valid messages from the allowed origin and parent source", () => {
  const dom = fakeDom();
  return withDom(dom, () => { startReferenceApp(OPTIONS);
  const layout = { schemaVersion: 1, headerHeight: 48, safeTop: 4, safeRight: 0, safeBottom: 0, safeLeft: 0, availableWidth: 800, availableHeight: 600, measuredAt: "2027-01-02T00:00:00.000Z" };
  const good = (data) => dom.dispatch({ origin: OPTIONS.hostOrigin, source: dom.parent, data });
  good({ protocol: "spmt.embed", version: 1, type: "layout.changed", layout });
  good({ protocol: "spmt.embed", version: 1, type: "session.changed", authenticated: true });
  good({ protocol: "spmt.embed", version: 1, type: "runtime.changed", state: "ready" });
  good({ protocol: "spmt.embed", version: 1, type: "theme.changed", theme: {} });
  const root = dom.document.documentElement;
  assert.equal(root.style.values["--spmt-header-height"], "48px");
  assert.equal(root.dataset.spmtSession, "authenticated");
  assert.equal(root.dataset.spmtRuntime, "ready");
  assert.equal(root.dataset.spmtTheme, "connected");
  // Wrong origin, wrong source, and malformed messages change nothing.
  dom.dispatch({ origin: "https://evil.example.test", source: dom.parent, data: { protocol: "spmt.embed", version: 1, type: "session.changed", authenticated: false } });
  dom.dispatch({ origin: OPTIONS.hostOrigin, source: {}, data: { protocol: "spmt.embed", version: 1, type: "session.changed", authenticated: false } });
  good({ protocol: "spmt.embed", version: 2, type: "session.changed", authenticated: false });
  good({ type: "session.changed", authenticated: false });
  assert.equal(root.dataset.spmtSession, "authenticated");
  });
});

test("start refuses a host origin that is not an exact secure origin and a non-HTTPS widget origin", () => {
  for (const hostOrigin of ["https://shell.example.test/path", "http://shell.example.test", "*", "not a url"]) {
    const dom = fakeDom();
    assert.throws(() => withDom(dom, () => startReferenceApp({ ...OPTIONS, hostOrigin })), /host origin/i, hostOrigin);
    assert.equal(dom.posted.length, 0);
  }
  const dom = fakeDom("http://reference.example.test");
  assert.throws(() => withDom(dom, () => startReferenceApp(OPTIONS)), /HTTPS/);
});

test("capability wiring names this runnable evidence and the targets the reference job actually uses", () => {
  const wiring = assertCapabilityWiringManifestV1(JSON.parse(readFileSync(new URL("../config/capability-wiring.v1.json", import.meta.url), "utf8")));
  const row = wiring.capabilities.find((capability) => capability.capabilityId === "reference-app.integration-conformance");
  assert.ok(row);
  assert.equal(row.routeMode, "green-only");
  assert.equal(row.state, "scaffolded");
  assert.ok(row.evidence.includes("tests/reference-app-conformance.test.mjs"));
  assert.deepEqual([...row.executionTargets].sort(), ["companion", "hosted"]);
  assert.deepEqual([...row.surfaces].sort(), ["overlay", "popout", "shell", "standalone"]);
});
