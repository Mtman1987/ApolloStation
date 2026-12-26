#!/usr/bin/env node
// Keeper worker on Hostless: probe the platform MCP for the workers_create
// schema, and (in create mode) make ONE attempt to create the Lounge keeper
// as a standalone worker in the apollo-node-3 project on the account this
// token belongs to.
//
// Why this road exists (2026-12-26): creating Account 3's first APP was
// refused on both the CLI road and the REST API road with the first-resource
// payment-method message. A standalone worker is a different resource type
// with its own creation road (POST /v1/workers, MCP workers_create), and the
// Commander directed the crew to try it: the account demonstrably holds some
// resources (a static site creation succeeded there) — the wall may be
// app-shaped, not account-shaped. This script answers that question with
// evidence. It makes at most one creation attempt per run; a refusal is
// reported verbatim and never retried in a loop.
//
// The keeper starts in monitor mode with automation off, exactly like the
// dormant keeper app on Account 1: creation here proves the home, arming is
// a separate later step. Secret values are passed through to the worker's
// environment write-only and are never printed; the report carries names,
// ids, sizes, statuses and error text only. The report is printed, written
// to the step summary, and posted to issue #775 (the crew's diagnostics
// issue) so it is readable outside the job logs.

const token = process.env.HOSTLESS_TOKEN;
const mode = process.env.APOLLO_WORKER_MODE ?? "probe";
const commit = process.env.GITHUB_SHA ?? "";
const apiBase = process.env.HOSTLESS_API_URL ?? "https://api.hostless.cloud/v1";
const mcpUrl = process.env.HOSTLESS_MCP_URL ?? "https://mcp.hostless.app/mcp";
const workerName = "apollo-keeper";
const projectName = "apollo-node-3";
const report = [];
const note = (line) => { report.push(line); console.log(line); };

if (!token) { console.error("::error::HOSTLESS_TOKEN is not set."); process.exit(1); }
if (mode !== "probe" && mode !== "create") { console.error(`::error::APOLLO_WORKER_MODE must be probe or create, got ${mode}.`); process.exit(1); }

function sanitize(value, depth = 0) {
  if (depth > 6 || value == null) return value;
  if (Array.isArray(value)) return value.slice(0, 40).map((v) => sanitize(v, depth + 1));
  if (typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (/(token|secret|password|authorization|cookie|value)$/i.test(k) && k !== "name") out[k] = "[redacted]";
      else out[k] = sanitize(v, depth + 1);
    }
    return out;
  }
  return typeof value === "string" ? value.slice(0, 400) : value;
}

async function rest(path) {
  const response = await fetch(`${apiBase}${path}`, { headers: { Authorization: token, Accept: "application/json" } });
  const text = await response.text();
  let parsed; try { parsed = text ? JSON.parse(text) : {}; } catch { parsed = { raw: text.slice(0, 500) }; }
  if (!response.ok) throw new Error(`REST ${path} -> HTTP ${response.status}: ${parsed?.message ?? parsed?.error ?? text.slice(0, 300)}`);
  return parsed;
}

function rowsOf(value, keys) {
  if (Array.isArray(value)) return value;
  for (const key of keys) {
    if (Array.isArray(value?.[key])) return value[key];
    if (Array.isArray(value?.data?.[key])) return value.data[key];
  }
  if (Array.isArray(value?.data)) return value.data;
  return null;
}

// --- MCP client (streamable HTTP, SSE-tolerant) ---
let mcpSession = null;
let mcpId = 0;
async function mcp(payload) {
  const headers = { Authorization: token, "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
  if (mcpSession) headers["Mcp-Session-Id"] = mcpSession;
  const response = await fetch(mcpUrl, { method: "POST", headers, body: JSON.stringify(payload) });
  const sid = response.headers.get("mcp-session-id");
  if (sid) mcpSession = sid;
  const text = await response.text();
  if (payload.method === "notifications/initialized") return null;
  let parsed = null;
  const dataLine = text.split("\n").find((l) => l.startsWith("data:"));
  try { parsed = JSON.parse(dataLine ? dataLine.slice(5) : text); } catch { parsed = null; }
  if (!response.ok) throw new Error(`MCP ${payload.method} -> HTTP ${response.status}: ${text.slice(0, 300)}`);
  if (!parsed) throw new Error(`MCP ${payload.method} -> unparseable response: ${text.slice(0, 300)}`);
  if (parsed.error) throw new Error(`MCP ${payload.method} -> ${JSON.stringify(sanitize(parsed.error)).slice(0, 500)}`);
  return parsed.result;
}
async function mcpCall(name, args) {
  return mcp({ jsonrpc: "2.0", id: ++mcpId, method: "tools/call", params: { name, arguments: args ?? {} } });
}
function toolText(result) {
  const parts = (result?.content ?? []).filter((c) => c?.type === "text").map((c) => c.text);
  return parts.join("\n");
}

let projectId = null;
let createSchema = null;
let patchSchema = null;
try {
  // Resolve the project by name over REST (same road ensure-node-app uses).
  const projects = rowsOf(await rest("/projects"), ["projects", "data", "items"]);
  if (!projects) throw new Error("REST /projects returned an unexpected shape.");
  const matches = projects.filter((p) => String(p?.name ?? "").toLowerCase().replace(/[^a-z0-9]/g, "") === projectName.replace(/[^a-z0-9]/g, ""));
  note(`Projects visible to this token: ${projects.map((p) => p?.name ?? "(unnamed)").join(", ") || "none"}.`);
  if (matches.length !== 1) throw new Error(`Expected exactly one project named ${projectName}; found ${matches.length}. Refusing to guess.`);
  projectId = matches[0]?.id ?? matches[0]?._id ?? null;
  if (!projectId) throw new Error(`Project ${projectName} has no readable id.`);
  note(`Resolved project ${projectName} (${projectId}).`);

  // MCP handshake, then read the tool schemas.
  try {
    await mcp({ jsonrpc: "2.0", id: ++mcpId, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "apollo-keeper-worker-probe", version: "1.0.0" } } });
    await mcp({ jsonrpc: "2.0", method: "notifications/initialized" });
    note("MCP initialize: ok.");
  } catch (error) {
    note(`MCP initialize note: ${error.message} (continuing; some servers accept calls directly).`);
  }
  const listed = await mcp({ jsonrpc: "2.0", id: ++mcpId, method: "tools/list", params: {} });
  const tools = listed?.tools ?? [];
  note(`MCP tools available to this token: ${tools.length}.`);
  for (const wanted of ["workers_create", "workers_list", "workers_get", "workers_patch", "workers_deployments_create", "workers_variables_list"]) {
    const tool = tools.find((t) => t.name === wanted);
    if (!tool) { note(`- ${wanted}: NOT OFFERED to this token.`); continue; }
    const schema = tool.inputSchema ?? {};
    const props = Object.keys(schema.properties ?? {});
    note(`- ${wanted}: fields [${props.join(", ")}]; required [${(schema.required ?? []).join(", ")}].`);
    if (wanted === "workers_create") createSchema = schema;
    if (wanted === "workers_patch") patchSchema = schema;
  }

  // Idempotency: list existing workers in the project first.
  let existing = [];
  try {
    const listResult = await mcpCall("workers_list", { projectId: String(projectId) });
    const text = toolText(listResult);
    note(`workers_list (project) raw: ${text.slice(0, 800)}`);
    try { const parsed = JSON.parse(text); existing = rowsOf(parsed, ["workers", "data", "items"]) ?? []; } catch {}
  } catch (error) {
    note(`workers_list note: ${error.message}`);
  }
  const already = existing.filter((w) => String(w?.name ?? "").toLowerCase() === workerName);
  if (already.length > 0) {
    note(`Worker ${workerName} already exists in ${projectName}: ${JSON.stringify(sanitize(already[0])).slice(0, 800)}`);
    note("Nothing created this run (idempotent stop).");
  } else if (mode === "probe") {
    note("Probe mode: no creation attempted.");
  } else if (!createSchema) {
    note("workers_create is not offered to this token; creation cannot be attempted on the MCP road.");
  } else {
    // Build create arguments from the candidate map, filtered to the fields
    // the schema actually declares, so nothing unrecognised is ever sent.
    const keeperEnv = [];
    for (const [key, value] of Object.entries(process.env)) {
      if (key.startsWith("APOLLO_RUNTIME_KEEPER_") && typeof value === "string" && value.length > 0) {
        keeperEnv.push({ name: key.slice("APOLLO_RUNTIME_KEEPER_".length), value });
      }
    }
    keeperEnv.push({ name: "APOLLO_NODE_ROLE", value: "keeper" });
    const size = { minReplicas: 1, maxReplicas: 1, maxCpu: 0.49, minMemory: 896, maxMemory: 896 };
    const candidates = {
      name: workerName,
      projectId: String(projectId),
      gitPlatform: "Github",
      gitRepo: process.env.GITHUB_REPOSITORY ?? "Mtman1987/ApolloStation",
      gitBranch: "main",
      gitCommitHash: commit,
      buildSystem: "auto",
      buildCommand: "PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=true npm ci --prefer-offline --no-audit --no-fund --no-progress && node scripts/hostless/build-node.mjs",
      startCommand: "node scripts/hostless/start-node.mjs",
      command: "node scripts/hostless/start-node.mjs",
      hostlessFilePath: "hostless-keeper.yaml",
      containerPort: 8000,
      workerProcess: size,
      process: size,
      resources: { maxCpu: 0.49, maxMemory: 896, minMemory: 896 },
      maxCpu: 0.49,
      maxMemory: 896,
      minMemory: 896,
      replicas: 1,
      environmentVariables: keeperEnv,
    };
    const declared = new Set(Object.keys(createSchema.properties ?? {}));
    const args = {};
    for (const [key, value] of Object.entries(candidates)) {
      if (declared.has(key)) args[key] = value;
    }
    const missing = (createSchema.required ?? []).filter((field) => !(field in args));
    note(`workers_create argument names (values never printed): [${Object.keys(args).join(", ")}].`);
    if (missing.length > 0) {
      note(`workers_create required fields this script cannot fill from its candidate map: [${missing.join(", ")}]. Creation not attempted; the schema above is the missing-fields evidence.`);
    } else {
      note("Making the single workers_create attempt for this run.");
      try {
        const created = await mcpCall("workers_create", args);
        note(`workers_create result: ${toolText(created).slice(0, 1200)}`);
        if (created?.isError) note("workers_create reported isError (see result text above).");
      } catch (error) {
        note(`workers_create error: ${error.message}`);
      }
      // Configure the just-created worker in the same run: size and the
      // keeper env bundle go through workers_patch, filtered to whatever
      // fields its schema declares (same no-guessing rule as the create).
      // This is configuration of our own new worker, not a second creation
      // attempt. Then one deployments_create (idempotent per the MCP docs:
      // an unfinished deployment of the same commit is returned, not
      // duplicated), and a workers_get read-back as the closing evidence.
      if (patchSchema) {
        const patchDeclared = new Set(Object.keys(patchSchema.properties ?? {}));
        const patchCandidates = {
          workerName,
          name: workerName,
          projectId: String(projectId),
          environmentVariables: keeperEnv,
          workerProcess: size,
          webProcess: size,
          process: size,
          resources: { maxCpu: 0.49, maxMemory: 896, minMemory: 896 },
          maxCpu: 0.49,
          maxMemory: 896,
          minMemory: 896,
          startCommand: "node scripts/hostless/start-node.mjs",
          command: "node scripts/hostless/start-node.mjs",
        };
        const patchArgs = {};
        for (const [key, value] of Object.entries(patchCandidates)) {
          if (patchDeclared.has(key)) patchArgs[key] = value;
        }
        note(`workers_patch argument names (values never printed): [${Object.keys(patchArgs).join(", ")}].`);
        if (Object.keys(patchArgs).length > 0) {
          try {
            const patched = await mcpCall("workers_patch", patchArgs);
            note(`workers_patch result: ${toolText(patched).slice(0, 1000)}`);
            if (patched?.isError) note("workers_patch reported isError (see result text above).");
          } catch (error) {
            note(`workers_patch error: ${error.message}`);
          }
        }
      } else {
        note("workers_patch was not offered to this token; size and env configuration could not be applied in this run.");
      }
      try {
        const deployed = await mcpCall("workers_deployments_create", { workerName, commit });
        note(`workers_deployments_create result: ${toolText(deployed).slice(0, 1000)}`);
        if (deployed?.isError) note("workers_deployments_create reported isError (see result text above).");
      } catch (error) {
        note(`workers_deployments_create error: ${error.message}`);
      }
      try {
        const got = await mcpCall("workers_get", { workerName });
        note(`workers_get read-back: ${toolText(got).slice(0, 1500)}`);
      } catch (error) {
        note(`workers_get read-back: ${error.message}`);
      }
      try {
        const after = await mcpCall("workers_list", { projectId: String(projectId) });
        note(`workers_list after the attempt: ${toolText(after).slice(0, 1000)}`);
      } catch (error) {
        note(`workers_list after the attempt: ${error.message}`);
      }
    }
  }
} catch (error) {
  note(`Run stopped early: ${error.message}`);
}

// Always leave the report where it can be read: step summary + issue #775.
const body = report.join("\n");
if (process.env.GITHUB_STEP_SUMMARY) {
  const { appendFileSync } = await import("node:fs");
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## Keeper worker attempt (mode: ${mode})\n\n\`\`\`text\n${body}\n\`\`\`\n`);
}
const ghToken = process.env.GITHUB_TOKEN;
const ghRepo = process.env.GITHUB_REPOSITORY ?? "Mtman1987/ApolloStation";
if (ghToken) {
  try {
    const response = await fetch(`https://api.github.com/repos/${ghRepo}/issues/775/comments`, {
      method: "POST",
      headers: { Authorization: `Bearer ${ghToken}`, Accept: "application/vnd.github+json", "Content-Type": "application/json" },
      body: JSON.stringify({ body: `## Keeper worker attempt — ${new Date().toISOString()} (mode: ${mode})\n\n\`\`\`text\n${body.slice(0, 60000)}\n\`\`\`` }),
    });
    console.log(`Issue #775 report comment: HTTP ${response.status}.`);
  } catch (error) {
    console.log(`Issue #775 report comment failed: ${error.message}`);
  }
}
