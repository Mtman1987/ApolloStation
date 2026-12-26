import { createServer, request as httpRequest } from "node:http";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

// Node 3 ingress: the Lounge keeper node serves exactly two things in
// public — its own readiness, and (loopback-proxied) the restream-control
// service when the keeper is running. Everything else is a 404: Node 3
// carries no product surface, by design (MT, 2026-12-26).
const WATCHDOG_STATUS_PATH =
  process.env.RESTREAM_WATCHDOG_STATUS_PATH || "/tmp/restream-watchdog-status.json";

function readWatchdogStatus() {
  try {
    const parsed = JSON.parse(readFileSync(WATCHDOG_STATUS_PATH, "utf8"));
    if (!parsed || typeof parsed !== "object") return null;
    return {
      mode: typeof parsed.mode === "string" ? parsed.mode : null,
      state: typeof parsed.state === "string" ? parsed.state : null,
      checkedAt: typeof parsed.checkedAt === "string" ? parsed.checkedAt : null,
    };
  } catch {
    return null;
  }
}

export function createNode3Ingress({ keeperPort = 3018 } = {}) {
  const server = createServer((req, res) => {
    const url = new URL(req.url || "/", "http://localhost");
    if (url.pathname === "/health/live") {
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify({ live: true, service: "apollo-node-3", role: "node3" }));
      return;
    }
    if (url.pathname === "/health/ready") {
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify({
        ready: true,
        service: "apollo-node-3",
        role: "node3",
        keeper: readWatchdogStatus() ?? { mode: null, state: "not-started", checkedAt: null },
      }));
      return;
    }
    if (url.pathname === "/restream" || url.pathname.startsWith("/restream/") || url.pathname === "/health/restream") {
      const path = url.pathname === "/health/restream" ? "/health/ready" + url.search : req.url;
      const upstream = httpRequest({ hostname: "127.0.0.1", port: keeperPort, path, method: req.method, headers: req.headers }, (reply) => {
        res.writeHead(reply.statusCode || 502, reply.headers);
        reply.pipe(res);
      });
      upstream.on("error", () => {
        if (!res.headersSent) {
          res.writeHead(503, { "content-type": "application/json", "cache-control": "no-store" });
          res.end(JSON.stringify({ error: "app_unavailable", appId: "restream-control" }));
        } else res.destroy();
      });
      req.on("aborted", () => upstream.destroy());
      req.pipe(upstream);
      return;
    }
    res.writeHead(404, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify({ error: "not_found" }));
  });
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const server = createNode3Ingress({ keeperPort: Number(process.env.RESTREAM_CONTROL_PORT || 3018) });
  server.listen(Number(process.env.PORT || 8000), "0.0.0.0");
  for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, () => server.close());
}
