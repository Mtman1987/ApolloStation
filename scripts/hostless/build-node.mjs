// Per-node Hostless build: each node compiles only the apps it runs.
// APOLLO_NODE_ROLE is provisioned in the app environment (build-time vars
// are injected by Hostless); unknown role falls back to the full build so
// a missing variable can never produce a node missing its apps.
import { spawnSync } from "node:child_process";

const NODE_APPS = {
  node1: ["apps/stellar-core", "apps/spmt-service", "apps/spacemountain-web", "apps/discord-stream-hub"],
  node2: ["apps/stellar-core", "apps/chat-gateway", "apps/streamweaver", "apps/nebula-arcade", "apps/hearmeout"],
};
const ALL_APPS = [...new Set([...NODE_APPS.node1, ...NODE_APPS.node2])];
const role = process.env.APOLLO_NODE_ROLE?.trim();
const apps = NODE_APPS[role] ?? ALL_APPS;
console.info(`[build-node] role=${role || "unknown"} building ${apps.join(" ")}`);

const run = (command, args) => {
  const result = spawnSync(command, args, { stdio: "inherit", shell: process.platform === "win32" });
  if (result.status !== 0) process.exit(result.status ?? 1);
};
run("npx", ["tsc", "-b", ...apps]);
run(process.execPath, ["scripts/build-rtc-browser.mjs"]);
