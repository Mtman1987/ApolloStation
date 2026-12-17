import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createSpmtOutputGateway } from "../apps/spmt-service/dist/output-gateway.js";
import { AuthDeniedError } from "../packages/auth-core/dist/index.js";

function listen(server) { return new Promise((done, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", () => { server.off("error", reject); done(); }); }); }
function close(server) { return new Promise((done, reject) => server.close((error) => error ? reject(error) : done())); }
function origin(server) { const address = server.address(); assert.ok(address && typeof address !== "string"); return `http://127.0.0.1:${address.port}`; }

test("expired Personal child credentials return an error without crashing the output gateway", { timeout: 5000 }, async () => {
  const inner = createServer((_request, response) => response.end("still alive"));
  const service = {
    server: inner, control: {}, authority: {},
    auth: { authorize() { throw new AuthDeniedError("Access token is invalid or expired"); } },
    async close() { if (inner.listening) await close(inner); },
  };
  const gateway = createSpmtOutputGateway(service, { port: 0, host: "127.0.0.1" });
  try {
    await gateway.listen();
    for (const headers of [{ authorization: "Bearer expired-test-token" }, { accept: "text/html" }]) {
      const denied = await fetch(`${origin(gateway.server)}/t/tenant-a/personal/source/widget-a`, {
        headers, signal: AbortSignal.timeout(1500),
      });
      assert.equal(denied.status, headers.authorization ? 403 : 401);
      await denied.text();
      assert.equal(await (await fetch(`${origin(gateway.server)}/health/ready`)).text(), "still alive");
    }
  } finally { await gateway.close(); }
});

test("Overlay Bay registration derives every app and renderer URL from the configured environment", () => {
  const source = readFileSync(new URL("../apps/spmt-service/src/output-gateway.ts", import.meta.url), "utf8");
  assert.match(source, /publicBaseUrl/);
  assert.match(source, /new URL\("\/\?view=workspace",publicBaseUrl\)/);
  assert.match(source, /new URL\(`\/_internal\/overlay-scene/);
  assert.doesNotMatch(source, /launchUrl:"https:\/\/spmt\.live\/overlay-bay"|rendererUrl:`https:\/\/spmt\.live/);
});

test("SPMT output gateway resolves opaque grants and injects verified renderer principal", async () => {
  let rendererHeaders = {};
  const renderer = createServer((request, response) => {
    rendererHeaders = request.headers;
    const body = Buffer.from("<main>overlay-rendered</main>");
    response.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-length": body.length });
    response.end(body);
  });
  await listen(renderer);
  const inner = createServer((request, response) => { response.writeHead(200, { "content-type": "application/json" }); response.end(JSON.stringify({ path: request.url })); });
  const control = {
    resolveOverlayOutputToken(token) {
      assert.equal(token, "abcdefghijklmnop");
      return { schemaVersion: 1, principal: { schemaVersion: 1, grantId: "grant-a", tenantId: "tenant-a", appId: "nebula-arcade", widgetId: "game-mix:night", viewerUserId: "viewer-a" }, rendererUrl: `${origin(renderer)}/overlay` };
    },
  };
  const service = { server: inner, control, async close() { if (inner.listening) await close(inner); } };
  const gateway = createSpmtOutputGateway(service, { port: 0, host: "127.0.0.1" });
  try {
    await gateway.listen();
    const gatewayOrigin = origin(gateway.server);
    const api = await fetch(`${gatewayOrigin}/health/ready`);
    assert.equal(api.status, 200);
    assert.deepEqual(await api.json(), { path: "/health/ready" });
    const output = await fetch(`${gatewayOrigin}/o/abcdefghijklmnop`);
    assert.equal(output.status, 200);
    assert.match(await output.text(), /overlay-rendered/);
    assert.equal(rendererHeaders["x-spmt-overlay-grant"], "grant-a");
    assert.equal(rendererHeaders["x-spmt-overlay-tenant"], "tenant-a");
    assert.equal(rendererHeaders["x-spmt-overlay-app"], "nebula-arcade");
    assert.equal(rendererHeaders["x-spmt-overlay-widget"], "game-mix:night");
    assert.equal(rendererHeaders["x-spmt-overlay-viewer"], "viewer-a");
  } finally {
    await gateway.close();
    await close(renderer);
  }
});

test("SPMT output gateway returns an inert transparent 404 for invalid or revoked grants", async () => {
  const inner = createServer((_request, response) => { response.writeHead(404); response.end(); });
  const service = { server: inner, control: { resolveOverlayOutputToken() { throw new Error("revoked"); } }, async close() { if (inner.listening) await close(inner); } };
  const gateway = createSpmtOutputGateway(service, { port: 0, host: "127.0.0.1" });
  try {
    await gateway.listen();
    const response = await fetch(`${origin(gateway.server)}/o/abcdefghijklmnop`);
    assert.equal(response.status, 404);
    assert.match(await response.text(), /Overlay unavailable/);
  } finally { await gateway.close(); }
});

test("SPMT exposes stable Public and signed-in Personal tenant overlay outputs", async () => {
  const inner = createServer((_request, response) => { response.writeHead(404); response.end(); });
  const workspace = {
    activePublicOverlaySceneId: "public-scene",
    activePersonalOverlaySceneId: "personal-scene",
    overlayScenes: [
      { schemaVersion: 1, id: "public-scene", name: "Public", sources: [
        { id: "stars", kind: "video", name: "Starfield", visible: true, x: 0, y: 0, width: 100, height: 100, opacity: 1, zIndex: 0, config: { url: "/assets/overlay-bay/starfield-pingpong.mp4", fit: "cover" } },
        { id: "public-text", kind: "text", name: "Public title", visible: true, x: 0, y: 0, width: 100, height: 20, opacity: 1, zIndex: 1, config: { text: "PUBLIC OUTPUT" } },
        { id: "frame", kind: "frame", name: "Frame", visible: true, x: 0, y: 0, width: 100, height: 100, opacity: 1, zIndex: 2, config: { accent: "#21e6ff", secondary: "#7557ff" } },
      ] },
      { schemaVersion: 1, id: "personal-scene", name: "Personal", sources: [{ id: "personal-text", kind: "text", name: "Private controls", visible: true, x: 0, y: 0, width: 100, height: 20, opacity: 1, zIndex: 1, config: { text: "PERSONAL OUTPUT" } }] },
    ],
  };
  const authorized = [];
  const service = {
    server: inner,
    control: {},
    authority: { getWorkspace(tenantId) { assert.equal(tenantId, "tenant-a"); return workspace; } },
    auth: { authorize(token, scope, tenantId) { authorized.push({ token, scope, tenantId }); if (token !== "owner-token") throw new Error("invalid token"); return { actorId: "owner-a" }; } },
    async close() { if (inner.listening) await close(inner); },
  };
  const gateway = createSpmtOutputGateway(service, { port: 0, host: "127.0.0.1", publicBaseUrl: "https://spmt.example" });
  try {
    await gateway.listen();
    const base = origin(gateway.server);
    const described = await fetch(`${base}/v1/overlay/tenant-outputs`, { headers: { authorization: "Bearer owner-token", "x-spmt-tenant": "tenant-a" } });
    assert.equal(described.status, 200);
    assert.deepEqual(await described.json(), {
      schemaVersion: 1,
      tenantId: "tenant-a",
      editorUrl: "https://spmt.example/?view=workspace",
      public: { name: "public", sceneId: "public-scene", url: "https://spmt.example/t/tenant-a/public" },
      personal: { name: "personal", sceneId: "personal-scene", enabled: true, url: "https://spmt.example/t/tenant-a/personal" },
    });
    const publicOutput = await fetch(`${base}/t/tenant-a/public`);
    assert.equal(publicOutput.status, 200);
    const publicHtml=await publicOutput.text();
    assert.match(publicHtml, /PUBLIC OUTPUT/);assert.match(publicHtml, /<video[^>]+starfield-pingpong\.mp4[^>]+autoplay muted loop playsinline/);assert.match(publicHtml, /class="source source-frame"/);assert.match(publicHtml, /data-slot="activity"/);
    const anonymousPersonal = await fetch(`${base}/t/tenant-a/personal`);
    assert.equal(anonymousPersonal.status, 401);
    const browserPersonal = await fetch(`${base}/t/tenant-a/personal`, { headers: { accept: "text/html" } });
    assert.equal(browserPersonal.status, 401);
    assert.match(browserPersonal.headers.get("content-type"), /text\/html/);
    assert.match(await browserPersonal.text(), /html,body\{[^}]*background:transparent/);
    const personalOutput = await fetch(`${base}/t/tenant-a/personal`, { headers: { authorization: "Bearer owner-token" } });
    assert.equal(personalOutput.status, 200);
    assert.match(await personalOutput.text(), /PERSONAL OUTPUT/);
    workspace.personalOverlayEnabled = false;
    const disabled = await fetch(`${base}/t/tenant-a/personal`, { headers: { authorization: "Bearer owner-token" } });
    const disabledHtml = await disabled.text();
    assert.doesNotMatch(disabledHtml, /PERSONAL OUTPUT/);
    assert.match(disabledHtml, /html,body\{[^}]*background:transparent/);
    assert.match(await (await fetch(`${base}/t/tenant-a/public`)).text(), /PUBLIC OUTPUT/);
    workspace.personalOverlayEnabled = true;
    workspace.activePersonalOverlaySceneId = "public-scene";
    const switched = await fetch(`${base}/t/tenant-a/personal`, { headers: { authorization: "Bearer owner-token" } });
    assert.match(await switched.text(), /PUBLIC OUTPUT/);
    assert.equal(authorized.every((item) => item.scope === "workspace:read" && item.tenantId === "tenant-a"), true);
  } finally { await gateway.close(); }
});

test('saved widget sources keep a transparent canvas and handle upstream errors',async()=>{
 const inner=createServer((_req,res)=>res.end()),principal={grantId:'grant-a',tenantId:'tenant-a',appId:'renderer',widgetId:'widget'};
 let result={status:200,body:'<!doctype html><html><head><style nonce="original">body{background:white}</style></head><body>Actual overlay artwork</body></html>',type:'text/html'};
 const gateway=createSpmtOutputGateway({server:inner,control:{resolveOverlayOutputToken(){return{principal,rendererUrl:'https://renderer.example/overlay'}}},async close(){await close(inner)}},{port:0,host:'127.0.0.1',fetchImpl:async()=>new Response(result.body,{status:result.status,headers:{'content-type':result.type}})});
 try{
  await gateway.listen();const url=origin(gateway.server)+'/o/abcdefghijklmnop';
  const response=await fetch(url),html=await response.text();
  assert.equal(response.status,200);assert.match(html,/Actual overlay artwork/);assert.match(html,/background:transparent!important;color-scheme:only light!important/);
  const inline=await fetch(url);assert.equal(inline.status,200);
  for(const failure of [{status:503,type:'text/html',body:'<body style="background:white">Service failure</body>'},{status:200,type:'application/json',body:'{"error":"Renderer not ready"}'}]){
   result={...result,...failure};const bad=await fetch(url),body=await bad.text();assert.ok(bad.status>=400);assert.match(body,/background:transparent;color-scheme:only light/);assert.doesNotMatch(body,/Service failure|Renderer not ready/);
  }
 }finally{await gateway.close()}
});

test("public output synthesizes the populated 24/7 Lounge scene when no scene is saved/active", async () => {
  const inner = createServer((_request, response) => { response.writeHead(404); response.end(); });
  // No activePublicOverlaySceneId, no overlayScenes: the live blackout state.
  const service = {
    server: inner, control: {},
    authority: { getWorkspace(tenantId) { return tenantId === "spacemountainlive" ? {} : undefined; } },
    auth: { authorize() { return { actorId: "owner-a" }; } },
    async close() { if (inner.listening) await close(inner); },
  };
  const gateway = createSpmtOutputGateway(service, { port: 0, host: "127.0.0.1", publicBaseUrl: "https://spmt.example" });
  try {
    await gateway.listen();
    const base = origin(gateway.server);
    const output = await fetch(`${base}/t/spacemountainlive/public`);
    assert.equal(output.status, 200);
    const html = await output.text();
    assert.match(html, /24\/7 Channel/);
    assert.match(html, /starfield-pingpong\.mp4/);
    assert.match(html, /class="source source-frame"/);
    assert.match(html, /--frame-accent:#21e6ff;--frame-secondary:#7557ff/);
    for (const panel of ["main", "now", "music", "chat", "tag", "creator0", "creator1", "athena"]) {
      assert.match(html, new RegExp(`data-source-id="lounge-247-${panel}"`), panel);
      assert.match(html, new RegExp(`/apps/discord-stream-hub/overlay/lounge\\?tenant=spacemountainlive&amp;panel=${panel}`), panel);
    }
    // Child source resolves deterministically to a 200 loader for the panel
    // (a 302 is stripped by the web overlay proxy; relative URL avoids the
    // loopback host the proxy forwards).
    const child = await fetch(`${base}/t/spacemountainlive/public/source/lounge-247-athena`);
    assert.equal(child.status, 200);
    assert.match(await child.text(), /panel=athena/);
    const missing = await fetch(`${base}/t/spacemountainlive/public/source/lounge-247-nope`, { redirect: "manual" });
    assert.equal(missing.status, 404);
    // Other tenants keep the empty transparent output; personal never synthesizes.
    const other = await (await fetch(`${base}/t/tenant-b/public`)).text();
    assert.doesNotMatch(other, /starfield-pingpong/);
    const personal = await fetch(`${base}/t/spacemountainlive/personal`, { headers: { authorization: "Bearer <redacted>" } });
    assert.doesNotMatch(await personal.text(), /starfield-pingpong/);
  } finally { await gateway.close(); }
});

test("saved public scene wins over the synthesized 24/7 Lounge fallback", async () => {
  const inner = createServer((_request, response) => { response.writeHead(404); response.end(); });
  const workspace = {
    activePublicOverlaySceneId: "saved-scene",
    overlayScenes: [{ schemaVersion: 1, id: "saved-scene", name: "Saved", sources: [
      { id: "saved-text", kind: "text", name: "Saved title", visible: true, x: 0, y: 0, width: 100, height: 20, opacity: 1, zIndex: 1, config: { text: "SAVED OUTPUT" } },
    ] }],
  };
  const service = {
    server: inner, control: {},
    authority: { getWorkspace() { return workspace; } },
    auth: { authorize() { return { actorId: "owner-a" }; } },
    async close() { if (inner.listening) await close(inner); },
  };
  const gateway = createSpmtOutputGateway(service, { port: 0, host: "127.0.0.1" });
  try {
    await gateway.listen();
    const html = await (await fetch(`${origin(gateway.server)}/t/spacemountainlive/public`)).text();
    assert.match(html, /SAVED OUTPUT/);
    assert.doesNotMatch(html, /lounge-247-/);
    // Dangling active id falls back instead of erroring/blanking.
    workspace.activePublicOverlaySceneId = "gone-scene";
    const fallback = await (await fetch(`${origin(gateway.server)}/t/spacemountainlive/public`)).text();
    assert.match(fallback, /starfield-pingpong\.mp4/);
    assert.match(fallback, /lounge-247-athena/);
  } finally { await gateway.close(); }
});

test("bare saved 24/7 template (starfield+frame only) merges Lounge panels + Athena", async () => {
  const inner = createServer((_request, response) => { response.writeHead(404); response.end(); });
  const workspace = {
    activePublicOverlaySceneId: "bare-247",
    overlayScenes: [{ schemaVersion: 1, id: "bare-247", name: "24/7 Channel", sources: [
      { id: "stars", kind: "video", name: "Starfield", visible: true, x: 0, y: 0, width: 100, height: 100, opacity: 1, zIndex: 0, config: { url: "/assets/overlay-bay/starfield-pingpong.mp4", fit: "cover" } },
      { id: "frame", kind: "frame", name: "Neon broadcast frame", visible: true, x: 0, y: 0, width: 100, height: 100, opacity: 1, zIndex: 20, config: { accent: "#21e6ff", secondary: "#7557ff" } },
    ] }],
  };
  const registered = [];
  const service = {
    server: inner,
    control: {
      getApp() { return { appId: "discord-stream-hub", allowedScopes: [] }; },
      listInstalls() { return [{ appId: "discord-stream-hub", enabled: true }]; },
      registerOverlayWidget(input) { registered.push(input.manifest.widgetId); return input; },
    },
    authority: { getWorkspace() { return workspace; } },
    auth: { authorize() { return { actorId: "owner-a" }; } },
    async close() { if (inner.listening) await close(inner); },
  };
  const gateway = createSpmtOutputGateway(service, { port: 0, host: "127.0.0.1" });
  try {
    await gateway.listen();
    const base = origin(gateway.server);
    const html = await (await fetch(`${base}/t/spacemountainlive/public`)).text();
    assert.match(html, /starfield-pingpong\.mp4/);
    assert.match(html, /broadcast-frame/);
    for (const panel of ["main", "now", "music", "chat", "tag", "creator0", "creator1", "athena"]) {
      assert.match(html, new RegExp(`lounge-247-${panel}`), panel);
    }
    assert.deepEqual(registered.sort(), ["lounge-athena", "lounge-chat", "lounge-creator0", "lounge-creator1", "lounge-main", "lounge-music", "lounge-now", "lounge-tag"]);
    const child = await fetch(`${base}/t/spacemountainlive/public/source/lounge-247-main`);
    assert.equal(child.status, 200);
    assert.match(await child.text(), /panel=main/);
  } finally { await gateway.close(); }
});
