import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import { createSpmtOutputGateway } from "../apps/spmt-service/dist/output-gateway.js";
import { OverlayBayParityController } from "../apps/spacemountain/dist/overlay-bay-ui.js";
import { createOverlayScene, createOverlaySource } from "../apps/spacemountain/dist/overlay-scenes.js";

function listen(server) { return new Promise((done, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", () => { server.off("error", reject); done(); }); }); }
function close(server) { return new Promise((done, reject) => server.close((error) => error ? reject(error) : done())); }
const src = (id, kind, config, extra = {}) => ({ id, kind, name: id, visible: true, x: 0, y: 0, width: 50, height: 50, opacity: 1, zIndex: 1, interactive: false, config, ...extra });

async function sceneHtml(sources) {
  const inner = createServer((_req, res) => { res.writeHead(404); res.end(); });
  const workspace = { activePublicOverlaySceneId: "scene-a", overlayScenes: [{ schemaVersion: 1, id: "scene-a", name: "Scene A", canvasWidth: 1920, canvasHeight: 1080, sources }] };
  const service = {
    server: inner,
    control: { resolveOverlayOutputToken() { throw new Error("unused"); }, listOverlayWidgets() { return []; }, listInstalls() { return []; } },
    authority: { getWorkspace() { return workspace; } },
    auth: { authorize() { return { actorId: "owner-a" }; } },
    async close() { if (inner.listening) await close(inner); },
  };
  const gateway = createSpmtOutputGateway(service, { host: "127.0.0.1", port: 0, fetchImpl: async () => new Response("<p>x</p>", { headers: { "content-type": "text/html" } }) });
  try {
    await gateway.listen();
    const res = await fetch(`http://127.0.0.1:${gateway.server.address().port}/t/tenant-a/public`);
    return { status: res.status, headers: res.headers, html: await res.text() };
  } finally { await gateway.close(); }
}

test("web, image, and video sources are HTTPS-only and cannot reach private networks from OBS", async () => {
  const { status, headers, html } = await sceneHtml([
    src("web-http", "web", { url: "http://example.com/overlay" }),
    src("web-private", "web", { url: "https://192.168.1.20/admin" }),
    src("web-creds", "web", { url: "https://user:pass@example.com/overlay" }),
    src("img-http", "image", { url: "http://example.com/a.png" }),
    src("vid-private", "video", { url: "https://10.0.0.5/movie.mp4" }),
    src("web-ok", "web", { url: "https://example.com/overlay" }),
    src("img-ok", "image", { url: "https://example.com/a.png" }),
    src("vid-rel", "video", { url: "/assets/overlay-bay/starfield-pingpong.mp4" }),
    src("txt", "text", { text: "<b>Hi</b>" }),
  ]);
  assert.equal(status, 200);
  for (const bad of ["http://example.com/overlay", "192.168.1.20", "user:pass", "http://example.com/a.png", "10.0.0.5"]) assert.doesNotMatch(html, new RegExp(bad.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), bad);
  assert.match(html, /https:\/\/example\.com\/overlay/);
  assert.match(html, /https:\/\/example\.com\/a\.png"[^>]*referrerpolicy="no-referrer"/);
  assert.match(html, /starfield-pingpong\.mp4/);
  assert.match(html, /&lt;b&gt;Hi&lt;\/b&gt;/);
  assert.match(headers.get("content-security-policy") ?? "", /frame-src 'self' https:/);
  assert.match(headers.get("content-security-policy") ?? "", /object-src 'none'/);
});

test("interaction, camera/screen consent, and widget device permissions are independent per source", async () => {
  const { html } = await sceneHtml([
    src("web-quiet", "web", { url: "https://example.com/quiet" }),
    src("web-live", "web", { url: "https://example.com/live" }, { interactive: true }),
    src("cam-name", "camera", {}),
    src("scr-name", "screen", {}),
    src("xbox-name", "xbox", {}),
    src("widget-plain", "widget", { appId: "ext-app", widgetId: "plain", rendererUrl: "https://renderer.example/plain" }),
    src("widget-cam", "widget", { appId: "ext-app", widgetId: "cam", rendererUrl: "https://renderer.example/cam", allowCamera: true }),
  ]);
  // Non-interactive web source: scripts only, no forms/popups, no pointer events.
  assert.match(html, /example\.com\/quiet" title="web-quiet" sandbox="allow-scripts"/);
  assert.match(html, /pointer-events:none[^>]*><iframe src="https:\/\/example\.com\/quiet"/);
  // Interactive web source keeps forms/popups and pointer events.
  assert.match(html, /example\.com\/live" title="web-live" sandbox="allow-scripts allow-forms allow-popups"/);
  assert.match(html, /pointer-events:auto[^>]*><iframe src="https:\/\/example\.com\/live"/);
  // Detached camera/screen/Xbox sources stay transparent and inert in OBS:
  // no placeholder label is burned into the program output.
  for (const name of ["cam-name", "scr-name", "xbox-name"]) assert.doesNotMatch(html, new RegExp(`>${name}<`), name);
  assert.match(html, /data-source-kind="camera" aria-hidden="true"/);
  assert.match(html, /data-source-kind="screen" aria-hidden="true"/);
  assert.match(html, /data-source-kind="xbox" aria-hidden="true"/);
  // Widget iframes get no microphone/camera unless the source explicitly allows it.
  assert.match(html, /source\/widget-plain" title="widget-plain" allow="autoplay"/);
  assert.match(html, /source\/widget-cam" title="widget-cam" allow="autoplay; camera"/);
  assert.doesNotMatch(html, /allow="autoplay; microphone; camera"/);
});

function editorUi(sources) {
  const scene = createOverlayScene("Scene A");
  scene.sources = sources;
  const snapshot = {
    tenantId: "tenant-a", userId: "owner-a", apps: [], overlayOutputs: [],
    workspace: { revision: 1, activePublicOverlaySceneId: scene.id, activePersonalOverlaySceneId: scene.id, overlayScenes: [scene] },
    session: { scopes: ["overlay:outputs:write"] },
  };
  const root = { querySelector() { return null; }, querySelectorAll() { return []; } };
  const ui = new OverlayBayParityController(root, snapshot);
  ui.queueSave = () => {};
  ui.render = () => {};
  return { ui, scene };
}

test("editor camera and screen sources ask local consent, stay session-local, and disconnect revokes tracks", async (t) => {
  const camera = { ...createOverlaySource("camera", "Camera"), id: "cam" };
  const screen = { ...createOverlaySource("screen", "Screen"), id: "scr", zIndex: 1 };
  const { ui } = editorUi([camera, screen]);
  assert.match(ui.preview(camera), /data-ob-connect-local="cam"/);
  assert.match(ui.preview(camera), /Connect camera/);
  assert.match(ui.preview(screen), /Share screen \/ window/);

  const calls = [];
  const streams = [];
  const makeStream = () => {
    const track = { stopped: 0, listeners: {}, stop() { this.stopped++; }, addEventListener(name, fn) { this.listeners[name] = fn; } };
    const stream = { active: true, track, getTracks: () => [track], getVideoTracks: () => [track] };
    streams.push(stream);
    return stream;
  };
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const originalWindow = globalThis.window;
  t.after(() => { if (originalNavigator) Object.defineProperty(globalThis, "navigator", originalNavigator); globalThis.window = originalWindow; });
  globalThis.window = { isSecureContext: true, alert() {}, confirm() { return true; }, prompt() { return null; } };
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { mediaDevices: {
    async getUserMedia(constraints) { calls.push(["camera", constraints]); return makeStream(); },
    async getDisplayMedia(constraints) { calls.push(["screen", constraints]); return makeStream(); },
  } } });
  const bay = { querySelector() { return null; }, querySelectorAll() { return []; } };
  await ui.connectLocalSource("cam", bay);
  await ui.connectLocalSource("scr", bay);
  assert.deepEqual(calls[0], ["camera", { video: true, audio: false }]);
  assert.equal(calls[1][0], "screen");
  assert.equal(calls[1][1].audio, false, "screen audio needs its own consent");
  assert.match(ui.preview(camera), /data-ob-disconnect-local="cam"/);
  // Restore after a re-render reattaches the same session stream.
  const video = { dataset: { obLocalVideo: "cam" }, srcObject: null, play: async () => {} };
  ui.restoreLocalMedia({ querySelectorAll: (sel) => sel.includes("data-ob-local-video") ? [video] : [] });
  assert.equal(video.srcObject, streams[0]);
  // Disconnect is the per-source revoke: tracks stop and consent is asked again next time.
  ui.disconnectLocalSource("cam", bay);
  assert.equal(streams[0].track.stopped, 1);
  assert.match(ui.preview(camera), /Connect camera/);
  // Removing a connected source also stops its tracks.
  ui.selectedSourceId = "scr";
  ui.removeSource(bay);
  assert.equal(streams[1].track.stopped, 1);
});

test("editor preview applies the same source URL policy and Xbox/widget consent is configurable", () => {
  const image = { ...createOverlaySource("image", "Image"), id: "img", config: { url: "https://192.168.1.20/a.png" } };
  const okImage = { ...createOverlaySource("image", "OK"), id: "img2", config: { url: "https://example.com/a.png" } };
  const xbox = { ...createOverlaySource("xbox", "Xbox"), id: "xbox", config: {} };
  const widget = { ...createOverlaySource("widget", "Widget"), id: "w", config: { appId: "ext-app", widgetId: "w" } };
  const { ui } = editorUi([image, okImage, xbox, widget]);
  assert.doesNotMatch(ui.preview(image), /192\.168/);
  assert.match(ui.preview(okImage), /https:\/\/example\.com\/a\.png/);
  const xboxEditor = ui.configEditor(xbox);
  assert.match(xboxEditor, /data-ob-config="mode"/);
  assert.match(xboxEditor, /data-ob-config="rendererUrl"/);
  const widgetEditor = ui.configEditor(widget);
  assert.match(widgetEditor, /data-ob-config="allowMicrophone"/);
  assert.match(widgetEditor, /data-ob-config="allowCamera"/);
});
