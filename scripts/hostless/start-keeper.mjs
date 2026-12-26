#!/usr/bin/env node
// Pin this deployment snapshot to its assigned Hostless role.
process.env.APOLLO_NODE_ROLE = "keeper";
await import("./start-node.mjs");
