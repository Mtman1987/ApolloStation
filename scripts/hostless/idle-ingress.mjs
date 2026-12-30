import { createServer } from "node:http";
import { readRssSnapshot } from "./process-rss-snapshot.mjs";
import { pathToFileURL } from "node:url";

// Inert ingress for Nodes 4 and 5 (step zero, five-node design).
// Mt approved plumbing only, no moves yet: these nodes carry no product
// surface, start no singleton (no bulletin cron dispatcher, no gateway
// sessions), and answer only their own readiness plus the supervisor's
// per-process RSS snapshot file when present. Everything else is a 404
// until Mt approves a stack move onto the node.
export function createIdleIngress({ role } = {}) {
  if (role !== "node4" && role !== "node5") {
    throw new Error("idle ingress role must be node4 or node5");
  }
  const service = role === "node4" ? "apollo-node-4" : "apollo-node-5";
  const server = createServer((req, res) => {
    const url = new URL(req.url || "/", "http://localhost");
    const json = (status, body) => {
      res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify(body));
    };
    if (url.pathname === "/health/live") {
      json(200, { live: true, service, role, surface: "idle" });
      return;
    }
    if (url.pathname === "/health/ready") {
      json(200, { ready: true, service, role, surface: "idle", movesApproved: true });
      return;
    }
    if (url.pathname === "/health/process-rss") {
      const snapshot = readRssSnapshot();
      if (!snapshot) {
        json(503, { error: "rss_snapshot_unavailable", service, role });
        return;
      }
      json(200, { service, ...snapshot });
      return;
    }
    json(404, { error: "not_found" });
  });
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const server = createIdleIngress({ role: process.env.APOLLO_NODE_ROLE });
  server.listen(Number(process.env.PORT || 8000), "0.0.0.0");
  for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, () => server.close());
}
