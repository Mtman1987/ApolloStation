#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { isHostlessDeploymentFailure, isHostlessDeploymentSuccessful, normalizeHostlessDeploymentStatus } from "./deployment-status.mjs";
import { waitForHostlessDeployment } from "./deployment-poll.mjs";

const nodeKey = process.argv[2];
const commit = process.argv[3] ?? process.env.GITHUB_SHA;
const token = process.env.HOSTLESS_TOKEN;
const secretBundle = process.env.APOLLO_GH_SECRETS_JSON;
const api = process.env.HOSTLESS_API_URL ?? "https://api.hostless.cloud/v1";

const nodes = {
  node1: { label: "Node 1 — SPMT authority / SpaceMountain / OverlayBay", app: "apollo-node-1" },
  node2: { label: "Node 2 — Chat Gateway / StreamWeaver / Nebula / HearMeOut", app: "apollo-node-2" },
  node3: { label: "Node 3 — Lounge keeper (Restream control)", app: "apollo-node-3" },
  node4: { label: "Node 4 — idle plumbing, no moves yet (step zero)", app: "apollo-node-4" },
  node5: { label: "Node 5 — idle plumbing, no moves yet (step zero)", app: "apollo-node-5" },
  keeper: { label: "Lounge keeper (Restream control) — standalone app on Account 1", app: "apollo-keeper" },
};

// Apps created through the Hostless API with an explicit webProcess size
// instead of the CLI's create. The CLI's POST /apps body carries no size
// at all (read from the v0.1.9 CLI bundle for PR #931), so a CLI-created
// app starts at the platform default of 0.1 vCPU / 256 MB whether or not
// that still fits the account's free pool. keeper: Account 1's free
// remainder beside Node 1 (0.49 / 896 of the shared 0.5 / 1024 pool) is
// 0.01 / 128, and creation at the default was refused on allowance
// (runs 51950001466 and 51975376464); the API road at the remainder size
// is what placed apollo-keeper (env-sync run 51984971347). node3: the
// standard node size, 0.49 / 896, inside Account 3's entirely empty free
// pool. Node 3's only earlier creation attempt went through the CLI road
// (env-sync run 51960686942) and was refused with the first-resource
// payment-method message; whether that rule also binds the API road is
// answered by driving node3 creation through this same API body.
// hostlessFilePath points later folder deployments at the app file that
// carries the same size, so a deploy never re-sizes the app by accident.
const apiCreatedApps = {
  keeper: { maxCpu: 0.01, minMemory: 128, maxMemory: 128, hostlessFilePath: "hostless-keeper.yaml" },
  node3: { maxCpu: 0.24, minMemory: 256, maxMemory: 256, hostlessFilePath: "hostless-node3.yaml" },
  // Nodes 4/5 (step zero): sized inside the January 512 MB Free pool
  // bound, never Node 1/2's 896 MB sizing — creation at 896 MB on a
  // Free account is refused as not fitting Free. 0.24 / 256 was refused at 0.49/384 on Node 4 (run 52795901011, resources don't fit Free), so idle sizing sits well inside the bound; each node's own trimmed yaml
  // carries the same size and no cron, so a folder deploy can never
  // duplicate the Node 1 bulletin dispatcher or re-size by accident.
  node4: { maxCpu: 0.24, minMemory: 256, maxMemory: 256, hostlessFilePath: "hostless-node4.yaml" },
  node5: { maxCpu: 0.24, minMemory: 256, maxMemory: 256, hostlessFilePath: "hostless-node5.yaml" },
};

function fail(message) {
  console.error(`::error::${message}`);
  process.exit(1);
}

if (!nodes[nodeKey]) fail("Pass node1, node2, node3, node4, node5 or keeper; this deployment uses five nodes plus the standalone keeper app.");
if (!token) fail("HOSTLESS_TOKEN is not set.");
if (!commit) fail("No commit SHA was supplied.");

// Never create a Hostless app from the monorepo root until that node has an
// explicit production entrypoint. The current root package intentionally has
// no generic start script; deploying it would create a healthy-looking but
// non-functional app or fail at runtime.
const packageJson = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
const startScript = packageJson.scripts?.[`hostless:${nodeKey}`];
if (typeof startScript !== "string" || !startScript.trim()) {
  fail(`No package.json script hostless:${nodeKey} exists yet. This node's role-specific runtime entrypoint must be implemented and tested before Hostless can create or deploy its app. No Hostless resources were modified.`);
}

async function postJson(path, body, description) {
  const response = await fetch(`${api}${path}`, {
    method: "POST",
    headers: { Authorization: token, Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  let parsed;
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch {
    parsed = { raw: text.slice(0, 500) };
  }
  if (!response.ok) {
    const detail = parsed?.message ?? parsed?.error ?? `HTTP ${response.status}`;
    fail(`${description} failed: ${detail}`);
  }
  return parsed;
}

async function request(path) {
  const response = await fetch(`${api}${path}`, {
    headers: { Authorization: token, Accept: "application/json" },
  });
  const body = await response.text();
  let parsed;
  try { parsed = body ? JSON.parse(body) : {}; } catch { parsed = { raw: body.slice(0, 500) }; }
  if (!response.ok) {
    const detail = parsed?.message ?? parsed?.error ?? `HTTP ${response.status}`;
    fail(`Hostless API ${path} failed: ${detail}. Check this node token's scopes and project membership.`);
  }
  return parsed;
}

function rows(value, keys) {
  if (Array.isArray(value)) return value;
  for (const key of keys) {
    if (Array.isArray(value?.[key])) return value[key];
    if (Array.isArray(value?.data?.[key])) return value.data[key];
  }
  if (Array.isArray(value?.data)) return value.data;
  return null;
}

function idOf(value) {
  return value?.id ?? value?._id ?? value?.projectId ?? value?.appId ?? null;
}

function nameOf(value) {
  return value?.name ?? value?.projectName ?? value?.appName ?? value?.slug ?? "";
}

function sizeFieldsOf(value, prefix = "", out = {}, depth = 0) {
  // Collect the numeric size fields (CPU / memory) wherever the Hostless
  // API nests them in an app record, so a size read-back can be reported
  // without assuming one exact response shape. Names and numbers only.
  if (!value || typeof value !== "object" || depth > 5) return out;
  for (const [key, item] of Object.entries(value)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (typeof item === "number" && /(cpu|memory|mem)/i.test(key)) out[path] = item;
    else if (item && typeof item === "object" && !Array.isArray(item)) sizeFieldsOf(item, path, out, depth + 1);
  }
  return out;
}

function normalize(value) {
  return String(value).toLowerCase().replace(/[^a-z0-9]/g, "");
}

function selectProject(projects, key) {
  const canonical = nodes[key].app;
  const exact = projects.filter(p => normalize(nameOf(p)) === normalize(canonical));
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) fail(`More than one Hostless project matches ${canonical}; refusing to guess.`);
  if (projects.length === 1) return projects[0];
  if (projects.length === 0) {
    fail(`This Hostless account has no project, and creating ${canonical} with this node's token did not produce one. No resources were deleted or modified.`);
  }
  fail(`Found ${projects.length} projects but none uniquely matches ${canonical}. Rename the intended project to ${canonical} or leave only one project accessible to this token; refusing to target the wrong project.`);
}

function runCli(args, description) {
  // Bound each CLI call so a stalled Hostless API cannot occupy the release job.
  // The deployment status loop below owns the explicit ten-minute wait limit.
  const result = spawnSync("hostless", args, {
    encoding: "utf8",
    env: process.env,
    maxBuffer: 20 * 1024 * 1024,
    timeout: 90 * 1000,
    killSignal: "SIGTERM",
  });
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  if (result.error) fail(`${description}: ${result.error.message}`);
  if (result.status !== 0) fail(`${description} failed with exit code ${result.status}.`);
}

async function resolveNode1Origin() {
  const node1Token = process.env.HOSTLESS_NODE1_TOKEN;
  if (!node1Token) fail("Node 2 needs HOSTLESS_NODE1_TOKEN to discover the already-deployed SPMT authority URL; no URL was guessed.");
  const response = await fetch(`${api}/apps/apollo-node-1`, {
    headers: { Authorization: node1Token, Accept: "application/json" },
  });
  const body = await response.text();
  let parsed;
  try { parsed = body ? JSON.parse(body) : {}; } catch { parsed = {}; }
  if (!response.ok) fail(`Could not discover Node 1's Hostless URL (HTTP ${response.status}); check HOSTLESS_NODE1_TOKEN has apps:read scope.`);

  const candidates = [];
  function visit(value) {
    if (!value || typeof value !== "object") return;
    for (const [key, item] of Object.entries(value)) {
      if (/^(url|appUrl|publicUrl|defaultDomain|primaryDomain|domain|hostname|domains)$/i.test(key)) {
        const values = Array.isArray(item) ? item : [item];
        for (const entry of values) {
          const raw = typeof entry === "string" ? entry : entry && typeof entry === "object"
            ? (entry.url ?? entry.domain ?? entry.hostname ?? entry.host)
            : null;
          if (typeof raw !== "string" || !raw.trim()) continue;
          try {
            const url = new URL(raw.includes("://") ? raw : `https://${raw}`);
            if (url.protocol === "https:" && !url.username && !url.password && url.pathname === "/" && !url.search && !url.hash) candidates.push(url.origin);
          } catch {}
        }
      }
      if (item && typeof item === "object") visit(item);
    }
  }
  visit(parsed);
  const unique = [...new Set(candidates)];
  if (unique.length !== 1) fail(`Hostless returned ${unique.length} unambiguous HTTPS app origins for apollo-node-1; refusing to guess SPMT_ORIGIN.`);
  const origin = unique[0];
  const health = await fetch(`${origin}/health/ready`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(8000) });
  if (!health.ok) fail(`Node 1 URL was discovered but its readiness endpoint returned HTTP ${health.status}; Node 2 will not be pointed at an unhealthy authority.`);
  console.log("Resolved Node 2 SPMT_ORIGIN from the healthy Hostless Node 1 app.");
  return origin;
}

async function clearDeferredNebulaRuntime(appName) {
  // A previous deployment may have left write-only Nebula values on Hostless.
  // Clear stale values first; the current deployment bundle is applied immediately afterward.
  // Hostless documents this dedicated endpoint for listing variable names.
  // The app-details endpoint intentionally omits them, so do not infer from it.
  const variableResponse = await request(`/apps/${encodeURIComponent(appName)}/environment-variables`);
  const variables = rows(variableResponse, ["variables", "environmentVariables", "items"]);
  if (!variables) fail("Hostless environment-variable listing returned an unexpected response shape; refusing to deploy Node 2 with possibly stale Nebula settings.");
  const existing = new Set(variables.map((item) => item?.name ?? item?.key).filter((value) => typeof value === "string"));
  const deferredKeys = [
    "NEBULA_ARCADE_WORKER_CREDENTIAL",
    "NEBULA_ARCADE_DATABASE_PATH",
    "NEBULA_ARCADE_RUNTIME_CONFIG_PATH",
    "NEBULA_ARCADE_RUNTIME_CONFIG_JSON",
    "NEBULA_ARCADE_PROVIDER_RUNTIME_ENABLED",
    "NEBULA_ARCADE_TENANT_ID",
    "NEBULA_ARCADE_CHANNEL_ID",
    "NEBULA_ARCADE_PUBLIC_ORIGIN",
    "NEBULA_GAMEPLAY_PUBLIC_ORIGIN",
    "NEBULA_ARCADE_AVATAR_URL",
    "NEBULA_ARCADE_WEBHOOK_NAME",
  ];
  for (const key of deferredKeys) {
    if (!existing.has(key)) continue;
    runCli(["env", "unset", key, "--app", appName, "--project", String(idOf(project))], `Remove deferred Node 2 setting ${key}`);
  }
  console.log("Cleared stale Nebula runtime settings before applying the current Node 2 configuration.");
}

async function syncRuntimeSecrets(projectId, appName) {
  let bundle = {};
  if (secretBundle) { try { bundle = JSON.parse(secretBundle); } catch { fail("APOLLO_GH_SECRETS_JSON is not valid JSON."); } }
  for (const [envKey, value] of Object.entries(process.env)) {
    if (envKey.startsWith("APOLLO_RUNTIME_") && typeof value === "string" && value.length > 0) {
      bundle[envKey.slice("APOLLO_RUNTIME_".length)] = value;
    }
  }
  if (Object.keys(bundle).length === 0) fail("No explicitly mapped GitHub Actions runtime secrets were supplied.");
  const excluded = new Set(["HOSTLESS_NODE1_TOKEN", "HOSTLESS_NODE2_TOKEN", "HOSTLESS_NODE3_TOKEN", "HOSTLESS_NODE4_TOKEN", "HOSTLESS_NODE5_TOKEN", "GITHUB_TOKEN"]);
  const nodePrefix = nodeKey.toUpperCase() + "_";
  const sharedEntries = Object.entries(bundle)
    .filter(([key, value]) =>
      /^[A-Z][A-Z0-9_]{1,127}$/.test(key) && key.startsWith("SHARED_") &&
      !excluded.has(key.slice("SHARED_".length)) &&
      !/^HOSTLESS_.*TOKEN$/.test(key.slice("SHARED_".length)) &&
      typeof value === "string" && value.length > 0
    )
    .map(([key, value]) => [key.slice("SHARED_".length), value]);
  const nodeEntries = Object.entries(bundle)
    .filter(([key, value]) =>
      /^[A-Z][A-Z0-9_]{1,127}$/.test(key) && !excluded.has(key) &&
      !/^HOSTLESS_.*TOKEN$/.test(key) && key.startsWith(nodePrefix) &&
      typeof value === "string" && value.length > 0
    )
    .map(([key, value]) => [key.slice(nodePrefix.length), value]);
  // Shared entries are copied to BOTH nodes; explicit node-scoped values
  // override the shared value only for that node. Hostless control-plane tokens
  // and GitHub tokens are never injected into application runtime environments.
  const entries = [...new Map([...sharedEntries, ...nodeEntries]).entries()];
  if (nodeKey === "node1") {
    // Production Apollo must never inherit the obsolete sandbox preview gate or
    // sandbox account mode from a copied Actions secret. These values are
    // explicitly owned by the deployment target, not by the secret bundle.
    const production = new Map(entries);
    production.set("SPMT_RUNTIME_MODE", "production");
    production.set("SPMT_SANDBOX_FIXTURES", "0");
    for (const key of ["APOLLO_PRIVATE_PREVIEW", "SPMT_SANDBOX_OWNER_USERNAME", "SPMT_SANDBOX_APPS_JSON"]) production.delete(key);
    entries.splice(0, entries.length, ...production.entries());
    const currentVariables = await request(`/apps/${encodeURIComponent(appName)}/environment-variables`);
    const variableRows = rows(currentVariables, ["variables", "environmentVariables", "items"]);
    if (!variableRows) fail("Hostless environment-variable listing returned an unexpected response shape; refusing to guess which sandbox settings exist.");
    const existingKeys = new Set(variableRows.map(item => item?.name ?? item?.key).filter(value => typeof value === "string"));
    const suppliedSecretKeys = new Set(entries.map(([key]) => key));
    for (const key of ["APOLLO_PRIVATE_PREVIEW", "SPMT_SANDBOX_OWNER_USERNAME", "SPMT_SANDBOX_APPS_JSON"]) {
      if (existingKeys.has(key)) runCli(["env", "unset", key, "--app", appName, "--project", String(projectId)], `Remove obsolete sandbox setting ${key}`);
    }
    console.log("Node 1 deployment is pinned to production mode; obsolete private-preview and sandbox-auth settings are removed.");
  }
  if (entries.length === 0) fail("No runtime secrets were present in the GitHub Actions secret bundle.");
  console.log(`Synchronizing ${entries.length} GitHub Actions secrets to ${appName} (values are write-only and never logged).`);
  // Hostless accepts multiple KEY=value arguments in one env-set operation.
  // Applying the bundle atomically avoids dozens of serial API writes (and
  // repeated full-environment saves) on every deployment.
  const assignments = entries.map(([key, value]) => `${key}=${value}`);
  assignments.push(`APOLLO_NODE_ROLE=${nodeKey}`);
  runCli(["env", "set", ...assignments, "--write-only", "--app", appName, "--project", String(projectId)],
    `Synchronize runtime secrets for ${appName}`);
  console.log(`Synchronized ${entries.length} runtime secrets and node role to ${appName} in one Hostless operation.`);
}

const node = nodes[nodeKey];
const projectsResponse = await request("/projects");
let projects = rows(projectsResponse, ["projects", "data", "items"]);
if (!projects) fail("Hostless /projects returned an unexpected response shape; refusing to guess.");
if (!projects.some((candidate) => normalize(nameOf(candidate)) === normalize(node.app))) {
  // The canonical project does not exist on this account yet (Node 3's
  // account held other projects but no apollo-node-3, verified live
  // 2026-12-26). The node tokens carry the account owner's full
  // permissions (MT, 2026-12-26), so the project is created with the
  // token here — the same CLI road deploy-private-preview.mjs already
  // uses — instead of sending a person to the dashboard. Existing
  // projects are never renamed, reused by guess, or deleted; the names
  // found are logged (names only, never values) as the evidence.
  console.log(`Hostless projects visible to the ${nodeKey} token: ${projects.map((candidate) => nameOf(candidate) || "(unnamed)").join(", ") || "none"}.`);
  console.log(`No project named ${node.app} yet. Creating it with this node's token.`);
  runCli(["create", "project", node.app, "--yes", "--json"], `Create Hostless project ${node.app}`);
  const afterCreate = await request("/projects");
  projects = rows(afterCreate, ["projects", "data", "items"]);
  if (!projects) fail("Hostless /projects returned an unexpected response shape after project creation; refusing to guess.");
}
const project = selectProject(projects, nodeKey);
const projectId = idOf(project);
if (!projectId) fail(`Hostless project ${nameOf(project) || "(unnamed)"} has no readable ID; refusing to continue.`);

console.log(`Resolved ${node.label} to Hostless project ${nameOf(project)} (${projectId}).`);

// Keep OAuth redirects and browser recovery anchored to the stable Hostless
// origin. The custom domain is an additional alias, not the callback origin.
if (nodeKey === "node1") {
  runCli(["env", "set", "SPMT_PUBLIC_URL=https://apollo-node-1.hostless.app", "--app", node.app, "--project", String(projectId)],
    "Pin Apollo OAuth callback origin to the stable Hostless app URL");
  console.log("Pinned SPMT_PUBLIC_URL to the stable Node 1 Hostless origin.");
}

const appsResponse = await request(`/projects/${encodeURIComponent(projectId)}/apps`);
const apps = rows(appsResponse, ["apps", "data", "items"]);
if (!apps) fail("Hostless project apps endpoint returned an unexpected response shape; refusing to guess.");

const matching = apps.filter(app => normalize(nameOf(app)) === normalize(node.app));
if (matching.length > 1) fail(`Multiple apps named ${node.app} exist in project ${projectId}; refusing to guess.`);

if (matching.length === 0) {
  console.log(`App ${node.app} does not exist. Creating it; Hostless may start an initial deployment automatically.`);
  const apiCreation = apiCreatedApps[nodeKey];
  if (apiCreation) {
    // Created through the API, not the CLI (Commander, 2026-12-26): the
    // API body is the CLI's own create body plus the two fields that make
    // an explicit size possible — webProcess set to this app's size from
    // apiCreatedApps above, and hostlessFilePath pointing at the app file
    // carrying that same size, so later folder deployments keep it
    // instead of applying another file's size.
    // Nodes 4/5 accounts have no linked GitHub token, and folder deploy
    // (source tarball upload) needs none: creation must not declare a
    // Git source Hostless then tries to pull with the account's token
    // ("No GitHub access token found for user", run 52796450683).
    // Folder deploy is source upload; creation matches it. Docs
    // (deploy-from-folder): create once with sourceUpload:true, no Git
    // settings, deploy via /apps/<app>/deployments/source. Declaring
    // gitPlatform Github made Hostless pull with the account's linked
    // GitHub token ("No GitHub access token found for user", run
    // 52796450683); gitPlatform Hostless is gated ("This feature is not
    // available for this account yet", run 52801978063).
    const uploadSource = nodeKey === "node3" || nodeKey === "node4" || nodeKey === "node5";
    const created = await postJson("/apps", {
      name: node.app,
      projectId: String(projectId),
      ...(uploadSource
        ? { sourceUpload: true }
        : {
            gitPlatform: "Github",
            gitRepo: process.env.GITHUB_REPOSITORY ?? "Mtman1987/ApolloStation",
            gitBranch: process.env.GITHUB_REF_NAME ?? "main",
            gitCommitHash: commit,
          }),
      containerPort: 8000,
      dockerFilePath: "Dockerfile",
      buildSystem: "auto",
      hostlessFilePath: apiCreation.hostlessFilePath,
      webProcess: { minReplicas: 1, maxReplicas: 1, maxCpu: apiCreation.maxCpu, minMemory: apiCreation.minMemory, maxMemory: apiCreation.maxMemory },
    }, `Create ${node.app} through the Hostless API at ${apiCreation.maxCpu} vCPU / ${apiCreation.maxMemory} MB`);
    const createdName = created?.name ?? created?.app?.name ?? node.app;
    const createdId = created?._id ?? created?.id ?? created?.app?._id ?? created?.app?.id ?? "unknown";
    console.log(`Hostless API created ${createdName} (id ${createdId}) at the requested size (${apiCreation.maxCpu} vCPU / ${apiCreation.maxMemory} MB).`);
    const confirmResponse = await request(`/projects/${encodeURIComponent(projectId)}/apps`);
    const confirmApps = rows(confirmResponse, ["apps", "data", "items"]);
    if (!confirmApps || !confirmApps.some((app) => normalize(nameOf(app)) === normalize(node.app))) {
      fail(`Hostless API reported creating ${node.app} but the app does not appear in project ${projectId}; refusing to continue.`);
    }
  } else {
    runCli(
      ["create", "app", node.app, "--project", String(projectId), "--branch", process.env.GITHUB_REF_NAME ?? "main", "--yes", "--wait", "--json"],
      `Create ${node.app}`,
    );
  }
}
if (process.env.APOLLO_CREATE_ONLY === "1") {
  // Create-only mode (bounded diagnostics): the app exists at this point —
  // either it already did, or the creation above just made it. Read it
  // back, report its recorded size fields, and stop: no runtime secrets
  // are synchronized and no deployment is triggered in this mode. The
  // summary is also emitted as a workflow notice so the run's outcome is
  // readable from the check run's annotations.
  const confirmResponse = await request(`/projects/${encodeURIComponent(projectId)}/apps`);
  const confirmApps = rows(confirmResponse, ["apps", "data", "items"]);
  const found = (confirmApps ?? []).filter((app) => normalize(nameOf(app)) === normalize(node.app));
  if (found.length !== 1) fail(`Create-only read-back expected exactly one app named ${node.app} in project ${projectId}; found ${found.length}.`);
  const summary = { createOnly: true, node: nodeKey, app: node.app, appId: idOf(found[0]), createdThisRun: matching.length === 0, sizeFields: sizeFieldsOf(found[0]) };
  console.log(JSON.stringify(summary));
  console.log(`::notice::${JSON.stringify(summary)}`);
  console.log(`Create-only mode: ${node.app} verified in project ${projectId}; no secrets synchronized, no deployment triggered.`);
  process.exit(0);
}
// Preserve existing Nebula tenant/channel/runtime settings when Actions has no replacement values.\n// Runtime sync below only updates explicitly supplied non-empty values.
if (nodeKey === "node2" && !process.env.SPMT_ORIGIN && process.env.APOLLO_SYNC_ONLY !== "1") {
  // Prefer the explicit, workflow-provisioned Node 1 origin. The Hostless app
  // details response may expose both its default and custom domains; treating
  // those as competing origins would incorrectly block a correctly configured
  // Node 2 release. Discovery remains a fallback only when no origin is set.
  const configuredOrigin = process.env.APOLLO_RUNTIME_NODE2_SPMT_ORIGIN?.trim();
  if (configuredOrigin) {
    let parsedOrigin;
    try { parsedOrigin = new URL(configuredOrigin); } catch {
      fail("APOLLO_RUNTIME_NODE2_SPMT_ORIGIN must be a valid HTTPS origin.");
    }
    if (parsedOrigin.protocol !== "https:" || parsedOrigin.pathname !== "/" ||
        parsedOrigin.search || parsedOrigin.hash || parsedOrigin.username || parsedOrigin.password) {
      fail("APOLLO_RUNTIME_NODE2_SPMT_ORIGIN must be a clean HTTPS origin without credentials, path, query, or fragment.");
    }
    let health;
    try {
      health = await fetch(`${parsedOrigin.origin}/health/ready`, {
        headers: { accept: "application/json", "user-agent": "Mozilla/5.0 (ApolloStation deploy)" },
        signal: AbortSignal.timeout(20000),
      });
    } catch (error) {
      fail(`Configured Node 1 origin readiness check failed: ${error?.message || error}`);
    }
    if (!health.ok) fail(`Configured Node 1 origin readiness returned HTTP ${health.status}; Node 2 will not deploy against an unhealthy authority.`);
    process.env.SPMT_ORIGIN = parsedOrigin.origin;
    console.log("Using the configured, healthy Node 1 SPMT origin.");
  } else {
    process.env.SPMT_ORIGIN = await resolveNode1Origin();
  }
}
if (process.env.APOLLO_SYNC_RUNTIME_SECRETS === "1") {
  await syncRuntimeSecrets(projectId, node.app);
} else {
  console.log("Runtime secret synchronization skipped; Hostless environment remains authoritative.");
}
if (process.env.APOLLO_SYNC_ONLY === "1") {
  const response = await request(`/apps/${encodeURIComponent(node.app)}/environment-variables`);
  const variables = rows(response, ["variables", "environmentVariables", "items"]);
  if (!variables) fail("Hostless environment-variable listing returned an unexpected response shape; cannot verify secret migration.");
  const present = new Set(variables.map(item => item?.name ?? item?.key).filter(value => typeof value === "string"));
  const prefix = nodeKey.toUpperCase() + "_";
  const expected = Object.keys(Object.fromEntries(Object.entries(process.env)
    .filter(([key, value]) =>
      (key.startsWith("APOLLO_RUNTIME_SHARED_") || key.startsWith("APOLLO_RUNTIME_" + prefix)) &&
      typeof value === "string" && value.length > 0
    )
    .map(([key, value]) => [key.startsWith("APOLLO_RUNTIME_SHARED_")
      ? key.slice("APOLLO_RUNTIME_SHARED_".length)
      : key.slice("APOLLO_RUNTIME_".length + prefix.length), value])));
  const missing = expected.filter(key => !present.has(key));
  if (missing.length) fail(`Hostless secret migration verification failed for ${node.app}; missing names: ${missing.join(", ")}`);
  console.log(JSON.stringify({ node: nodeKey, app: node.app, verified: true, expectedNames: expected.length, missingNames: [] }));
  process.exit(0);
}
console.log(`Deploying validated ApolloStation commit ${commit} to ${node.app}.`);
// Trigger and wait are separate steps. The trigger is retried on transient
// API/CLI failures; the status poll is retried independently, so one
// api.hostless.cloud timeout no longer fails a deployment that is still building.
const scope = ["--app", node.app, "--project", String(projectId)];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function tryCliJson(args) {
  const result = spawnSync("hostless", args, {
    encoding: "utf8",
    env: process.env,
    maxBuffer: 20 * 1024 * 1024,
    timeout: 30 * 1000,
    killSignal: "SIGTERM",
  });
  if (result.status !== 0 || result.error) {
    return { ok: false, error: result.error?.message ?? result.stderr?.trim() ?? `exit ${result.status}` };
  }
  try {
    return { ok: true, value: JSON.parse(result.stdout || "{}") };
  } catch {
    return { ok: false, error: "non-JSON CLI output" };
  }
}

let trigger;
for (let attempt = 1; attempt <= 3 && !trigger?.ok; attempt++) {
  trigger = tryCliJson(["deploy", "--json", "--yes", ...scope, "--commit", commit]);
  if (!trigger.ok) {
    console.error(`Trigger ${node.app} attempt ${attempt}/3 failed: ${String(trigger.error).slice(0, 300)}`);
    if (attempt < 3) await sleep(10000 * attempt);
  }
}
if (!trigger?.ok) fail(`Hostless deploy trigger for ${node.app} failed after 3 attempts: ${trigger?.error}`);
const deployment = trigger.value;
const deploymentId = deployment?.id ?? deployment?.deployment?.id ?? deployment?.deploymentId ?? null;
if (!deploymentId) fail(`Hostless accepted the deploy trigger for ${node.app} but returned no deployment id: ${JSON.stringify(deployment).slice(0, 300)}`);
console.log(`Triggered Hostless deployment ${deploymentId} for ${node.app}.`);

// Prefer the CLI's structured wait when it returns promptly. If its long-poll
// connection times out or the CLI is temporarily unavailable, verify the exact
// deployment through the authenticated Hostless API instead of treating a lost
// status connection as a failed build.
const waited = spawnSync("hostless", [
  "deploy", "status", String(deploymentId), "--json", "--wait", "--timeout", "60", ...scope,
], {
  encoding: "utf8",
  env: process.env,
  maxBuffer: 20 * 1024 * 1024,
  timeout: 75 * 1000,
  killSignal: "SIGTERM",
});
if (waited.stdout) process.stdout.write(waited.stdout);
if (waited.stderr) process.stderr.write(waited.stderr);
const deploymentEvents = (waited.stdout || "").split(/\r?\n/).filter(Boolean).flatMap((line) => {
  try { return [JSON.parse(line)]; } catch { return []; }
});
const finalDeployment = [...deploymentEvents].reverse().find((event) => event?.type === "deployment" && event?.deployment);
let finalStatus = normalizeHostlessDeploymentStatus(finalDeployment?.deployment?.status ?? "unknown");

if (isHostlessDeploymentFailure(finalStatus)) {
  fail(`Hostless deployment ${deploymentId} for ${node.app} ended as ${finalStatus}.`);
}

if (!isHostlessDeploymentSuccessful(finalStatus)) {
  const cliFailure = waited.error?.message ?? (waited.status === 0 ? "no final deployment event" : `CLI exit ${waited.status}`);
  console.warn(`Hostless CLI wait did not confirm ${deploymentId} for ${node.app} (${String(cliFailure).slice(0, 180)}); checking the exact deployment through the Hostless API.`);
  try {
    const result = await waitForHostlessDeployment({
      api,
      token,
      app: node.app,
      deploymentId: String(deploymentId),
      timeoutMs: 20 * 60 * 1000,
      intervalMs: 10_000,
      onStatus: (status) => console.log(`Hostless API deployment status for ${node.app}: ${status}`),
    });
    finalStatus = result.status;
  } catch (error) {
    fail(`Hostless deployment ${deploymentId} for ${node.app} could not be verified: ${error instanceof Error ? error.message : "status polling failed"}`);
  }
}

if (!isHostlessDeploymentSuccessful(finalStatus)) {
  fail(`Hostless deployment ${deploymentId} for ${node.app} did not reach a success state (last status: ${finalStatus}).`);
}

console.log(`Hostless deployment ${deploymentId} for ${node.app} reached ${finalStatus}.`);
console.log(`Hostless operation completed for ${nodeKey} (${node.app}).`);
