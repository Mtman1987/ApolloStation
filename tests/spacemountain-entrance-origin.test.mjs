import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:http";
import { createIntegratedSpaceMountainWebHost } from "../apps/spacemountain-web/dist/integrated-server.js";

// The spacemountain.live and spmt.live entrances are static GitHub Pages pages whose sign-in
// form posts cross-origin to Node 1, and the Apollo account page on
// apollo-node-1.hostless.app posts its own sign-in form to the same route —
// the service allowlists that origin too (the ingress sees it same-origin,
// but the service behind the proxy enforces its own list).
// form posts cross-origin to Node 1. Three layers must line up for it to work:
// the ingress cross-origin guard lets exactly that one post through, the SPMT
// API proxy forwards it WITHOUT rewriting the Origin header, and the SPMT
// service itself allowlists the entrance origin before issuing a session.
// The stub below stands in for the service and enforces the same allowlist,
// so this test covers the whole chain.
test("the entrance origin may post only the browser sign-in through Apollo ingress", async () => {
  const spmt = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://stub.invalid");
    if (url.pathname === "/v1/auth/browser-login") {
      if (["https://spacemountain.live", "http://spacemountain.live", "https://www.spacemountain.live", "http://www.spacemountain.live", "https://spmt.live", "http://spmt.live", "https://www.spmt.live", "http://www.spmt.live", "https://apollo-node-1.hostless.app"].includes(req.headers.origin ?? "")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end('{"stub":"spmt-service"}');
      } else {
        res.writeHead(403, { "content-type": "application/json" });
        res.end('{"error":"invalid_origin"}');
      }
      return;
    }
    if (url.pathname === "/v1/auth/dev-door") {
      // Mirrors the real authority's door allowance: the listed entrance
      // origins, an absent Origin, or the opaque "null" origin an in-app
      // browser can send — a named foreign origin is refused.
      const origin = req.headers.origin;
      if (origin === undefined || origin === "null" || ["https://spacemountain.live", "http://spacemountain.live", "https://www.spacemountain.live", "http://www.spacemountain.live", "https://spmt.live", "http://spmt.live", "https://www.spmt.live", "http://www.spmt.live", "https://apollo-node-1.hostless.app"].includes(origin)) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end('{"stub":"spmt-service"}');
      } else {
        res.writeHead(403, { "content-type": "application/json" });
        res.end('{"error":"invalid_origin"}');
      }
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end('{"stub":"spmt-service"}');
  });
  let ingress;
  try {
    await new Promise((resolve) => spmt.listen(0, "127.0.0.1", resolve));
    const spmtOrigin = `http://127.0.0.1:${spmt.address().port}`;
    ingress = createIntegratedSpaceMountainWebHost({ spmtOrigin, host: "127.0.0.1", port: 0 });
    await ingress.listen();
    const base = `http://127.0.0.1:${ingress.server.address().port}`;
    const post = (path, origin) => fetch(base + path, { method: "POST", headers: { origin, "content-type": "application/x-www-form-urlencoded" }, body: "username=probe&password=probe", redirect: "manual" });

    for (const origin of ["https://spacemountain.live", "http://spacemountain.live", "https://www.spacemountain.live", "http://www.spacemountain.live", "https://spmt.live", "http://spmt.live", "https://www.spmt.live", "http://www.spmt.live", "https://apollo-node-1.hostless.app"]) {
      const response = await post("/v1/auth/browser-login", origin);
      assert.equal(response.status, 200, `${origin} sign-in post must reach the SPMT service with its origin intact`);
      assert.match(await response.text(), /spmt-service/);
    }
    for (const origin of ["https://evil.example", "http://spacemountain.live.evil.example", "https://spacemountain.live.evil.example", "http://www.spmt.live.evil.example", "https://spmt.live.evil.example", "http://apollo-node-1.hostless.app", "https://apollo-node-1.hostless.app.evil.example", "null"]) {
      assert.equal((await post("/v1/auth/browser-login", origin)).status, 403, `${origin} must stay rejected`);
    }
    for (const path of ["/v1/auth/token", "/v1/auth/register", "/v1/apps", "/v1/auth/browser-login/extra"]) {
      assert.equal((await post(path, "https://spacemountain.live")).status, 403, `${path} from the entrance origin must stay rejected`);
    }
    const native = await post("/v1/auth/session/bridge-login", base);
    assert.equal(native.status, 200, "same-origin API posts still proxy to the SPMT service");
    assert.match(await native.text(), /spmt-service/);
    // The development entrance rides the same entrance lane, scoped to its
    // own route: the listed origins reach the service with Origin intact,
    // and the opaque "null" origin an in-app browser can send is admitted
    // for the door only — the browser sign-in and every other route keep
    // refusing it at the guard.
    for (const origin of ["https://spacemountain.live", "https://spmt.live", "https://apollo-node-1.hostless.app", "null"]) {
      const response = await post("/v1/auth/dev-door", origin);
      assert.equal(response.status, 200, `${origin} dev-door post must reach the SPMT service with its origin intact`);
      assert.match(await response.text(), /spmt-service/);
    }
    assert.equal((await post("/v1/auth/dev-door", "https://evil.example")).status, 403, "a named foreign origin must stay rejected for the dev door");
    assert.equal((await post("/v1/auth/browser-login", "null")).status, 403, "the opaque origin stays rejected for the browser sign-in");
    assert.equal((await post("/v1/auth/token", "null")).status, 403, "the opaque origin stays rejected for other routes");
  } finally {
    await ingress?.close();
    spmt.closeAllConnections();
    await new Promise((resolve) => spmt.close(resolve));
  }
});
