import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import { createSpmtOutputGateway } from "../apps/spmt-service/dist/output-gateway.js";
import { OverlayBayParityController } from "../apps/spacemountain/dist/overlay-bay-ui.js";
import { createOverlayScene, createOverlaySource } from "../apps/spacemountain/dist/overlay-scenes.js";

function listen(server) { return new Promise((done, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", () => { server.off("error", reject); done(); }); }); }
function close(server) { return new Promise((done, reject) => server.close((error) => error ? reject(error) : done())); }
function origin(server) { return `http://127.0.0.1:${server.address().port}`; }

const widget = (id, visible, rendererUrl) => ({ id, kind: "widget", name: id, visible, x: 0, y: 0, width: 50, height: 50, opacity: 1, zIndex: 1, config: { appId: "ext-app", widgetId: id, rendererUrl } });

async function withGateway(run) {
  const inner = createServer((_req, res) => { res.writeHead(404); res.end(); });
  const workspace = {
    activePublicOverlaySceneId: "scene-a",
    overlayScenes: [{ schemaVersion: 1, id: "scene-a", name: "Scene A", canvasWidth: 1920, canvasHeight: 1080, sources: [
      widget("good", true, "https://renderer.example/good"),
      widget("hidden", false, "https://renderer.example/hidden"),
      widget("private-net", true, "http://169.254.169.254/latest/meta-data/"),
      widget("loopback", true, "http://127.0.0.1:9999/admin"),
      { id: "evil-web", kind: "web", name: "Evil", visible: true, x: 0, y: 0, width: 50, height: 50, opacity: 1, zIndex: 2, config: { url: "javascript:alert(1)" } },
      { id: "ok-web", kind: "web", name: "OK", visible: true, x: 0, y: 0, width: 50, height: 50, opacity: 1, zIndex: 3, config: { url: "https://example.com/overlay" } },
      { id: "evil-img", kind: "image", name: "Img", visible: true, x: 0, y: 0, width: 50, height: 50, opacity: 1, zIndex: 4, config: { url: "data:text/html,<script>alert(1)</script>" } },
    ] }],
  };
  const fetched = [];
  const service = {
    server: inner,
    control: {
      resolveOverlayOutputToken() { return { principal: { grantId: "grant-a", tenantId: "tenant-a", appId: "overlay-bay", widgetId: "scene:scene-a" } }; },
      listOverlayWidgets() { return []; },
      listInstalls() { return []; },
    },
    authority: { getWorkspace() { return workspace; } },
    auth: { authorize() { return { actorId: "owner-a" }; } },
    async close() { if (inner.listening) await close(inner); },
  };
  const gateway = createSpmtOutputGateway(service, {
    host: "127.0.0.1", port: 0,
    fetchImpl: async (url) => { fetched.push(String(url)); return new Response("<!doctype html><p>WIDGET</p>", { headers: { "content-type": "text/html" } }); },
  });
  try { await gateway.listen(); await run(origin(gateway.server), fetched); }
  finally { await gateway.close(); }
}

test("hidden sources do not render through tenant or opaque child routes", async () => {
  await withGateway(async (base) => {
    for (const root of ["/t/tenant-a/public", "/o/abcdefghijklmnop"]) {
      const res = await fetch(`${base}${root}/source/hidden`);
      assert.equal(res.status, 404, root);
      assert.doesNotMatch(await res.text(), /WIDGET/);
    }
    const good = await fetch(`${base}/t/tenant-a/public/source/good`);
    assert.equal(good.status, 200);
    assert.match(await good.text(), /WIDGET/);
  });
});

test("config renderer URLs cannot reach private or loopback addresses server-side", async () => {
  await withGateway(async (base, fetched) => {
    for (const id of ["private-net", "loopback"]) {
      const res = await fetch(`${base}/t/tenant-a/public/source/${id}`);
      assert.equal(res.status, 404, id);
      await res.text();
    }
    assert.deepEqual(fetched.filter((url) => /169\.254|127\.0\.0\.1/.test(url)), []);
  });
});

test("scene document only embeds http, https, or relative source URLs", async () => {
  await withGateway(async (base) => {
    const html = await (await fetch(`${base}/t/tenant-a/public`)).text();
    assert.doesNotMatch(html, /javascript:/);
    assert.doesNotMatch(html, /data:text\/html/);
    assert.match(html, /https:\/\/example\.com\/overlay/);
    assert.doesNotMatch(html, /source\/hidden/);
  });
});

test("editor issue road mints a temporary scene grant and lists it", async (t) => {
  const scene = createOverlayScene("Scene A");
  scene.sources = [{ ...createOverlaySource("text", "Title"), id: "title" }];
  const snapshot = {
    tenantId: "tenant-a", userId: "owner-a", apps: [], overlayOutputs: [],
    workspace: { revision: 1, activePublicOverlaySceneId: scene.id, activePersonalOverlaySceneId: scene.id, overlayScenes: [scene] },
    session: { scopes: ["overlay:outputs:write"] },
    tenantOutputs: { public: { url: "https://example.com/t/tenant-a/public" }, personal: { url: "https://example.com/t/tenant-a/personal" } },
  };
  const root = { querySelector() { return null; }, querySelectorAll() { return []; } };
  const ui = new OverlayBayParityController(root, snapshot);
  ui.queueSave = () => {};
  ui.render = () => {};
  const button = { dataset: { obIssue: "public" }, onclick: null };
  const bay = {
    querySelector() { return null; },
    querySelectorAll(selector) { return selector.includes("data-ob-issue") ? [button] : []; },
  };
  ui.bind(bay);
  assert.equal(typeof button.onclick, "function", "issue button must be bound");

  const calls = [];
  const originalFetch = globalThis.fetch;
  const originalWindow = globalThis.window;
  t.after(() => { globalThis.fetch = originalFetch; globalThis.window = originalWindow; });
  let prompted = "";
  globalThis.window = { prompt(message, value) { prompted = value; return value; }, confirm() { return true; }, alert() {} };
  globalThis.fetch = async (url, options = {}) => {
    calls.push({ url: String(url), method: options.method ?? "GET", body: options.body ? JSON.parse(options.body) : undefined });
    if (String(url) === "/v1/workspace/profile" && !options.method) return Response.json(snapshot.workspace);
    if (String(url) === "/v1/workspace/profile") return Response.json({ ...snapshot.workspace, revision: 2 });
    if (String(url) === "/v1/overlay/scenes/register") return Response.json({ widget: {} });
    if (String(url) === "/v1/overlay/outputs") return Response.json({ grant: { grantId: "grant-1", appId: "overlay-bay", widgetId: `scene:${scene.id}`, expiresAt: "2027-01-03T00:00:00.000Z" }, browserSourceUrl: "https://example.com/o/opaque-token" });
    throw new Error(`unexpected fetch ${url}`);
  };
  await button.onclick();
  assert.equal(prompted, "https://example.com/o/opaque-token");
  assert.deepEqual(calls.map((call) => call.url), ["/v1/workspace/profile", "/v1/workspace/profile", "/v1/overlay/scenes/register", "/v1/overlay/outputs"]);
  assert.equal(calls[3].body.appId, "overlay-bay");
  assert.equal(calls[3].body.widgetId, `scene:${scene.id}`);
  assert.equal(snapshot.overlayOutputs.length, 1);
  assert.equal(snapshot.overlayOutputs[0].grantId, "grant-1");
});
