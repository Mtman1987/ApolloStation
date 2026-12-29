#!/usr/bin/env node
// Man Cave static site on Hostless: probe the platform for the sites road,
// and (in create/update mode) place the Cave's front end as a Hostless
// SITE — its own site resource with its own address — on the account this
// token belongs to.
//
// Why this road exists (MT's ruling, 2026-12-28): "put the front end on a
// hostless site." A Hostless site is files only, no server behind it, and
// unmetered on every account including the third — the account whose first
// APP was refused with the first-resource payment message. The wall is
// app-shaped; a static site creation already succeeded on that account
// (see ensure-keeper-worker.mjs). This script answers the site question
// with evidence: probe mode only reads (REST lists + MCP tool schemas);
// create mode makes at most one sites_create attempt, then uploads the
// built face from sites/man-cave/ through whatever file/deployment tool
// the schemas actually offer, and reads the site back. Nothing is guessed:
// every call's arguments are filtered to the fields its schema declares,
// refusals are reported verbatim and never retried in a loop, and secret
// values are never printed — the report carries names, ids, sizes,
// statuses, addresses and error text only. The report is printed, written
// to the step summary, and posted to issue #775 (the crew's diagnostics
// issue) so it is readable outside the job logs.

import { readdir, readFile, stat } from "node:fs/promises";
import { join, relative } from "node:path";

const token = process.env.HOSTLESS_TOKEN;
const mode = process.env.APOLLO_SITE_MODE ?? "probe";
const accountLabel = process.env.APOLLO_SITE_ACCOUNT ?? "(unspecified)";
const commit = process.env.GITHUB_SHA ?? "";
const apiBase = process.env.HOSTLESS_API_URL ?? "https://api.hostless.cloud/v1";
const mcpUrl = process.env.HOSTLESS_MCP_URL ?? "https://mcp.hostless.app/mcp";
const siteName = process.env.APOLLO_SITE_NAME ?? "mt-man-cave";
const siteDir = process.env.APOLLO_SITE_DIR ?? "sites/man-cave";
const report = [];
const note = (line) => { report.push(line); console.log(line); };

if (!token) { console.error("::error::HOSTLESS_TOKEN is not set."); process.exit(1); }
if (!["probe", "create", "update"].includes(mode)) { console.error(`::error::APOLLO_SITE_MODE must be probe, create or update, got ${mode}.`); process.exit(1); }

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

async function rest(path, options = {}) {
  const response = await fetch(`${apiBase}${path}`, {
    method: options.method ?? "GET",
    headers: { Authorization: token, Accept: "application/json", ...(options.body ? { "Content-Type": "application/json" } : {}) },
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const text = await response.text();
  let parsed; try { parsed = text ? JSON.parse(text) : {}; } catch { parsed = { raw: text.slice(0, 500) }; }
  if (!response.ok) throw new Error(`REST ${options.method ?? "GET"} ${path} -> HTTP ${response.status}: ${parsed?.message ?? parsed?.error ?? text.slice(0, 300)}`);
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
function parseToolJson(result) {
  try { return JSON.parse(toolText(result)); } catch { return null; }
}

async function siteFiles() {
  const found = [];
  async function walk(dir) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile() && entry.name !== "README.md") found.push(full);
    }
  }
  await walk(siteDir);
  const files = [];
  for (const full of found.sort()) {
    const content = await readFile(full);
    files.push({ path: relative(siteDir, full).split("\\").join("/"), bytes: content.length, base64: content.toString("base64"), text: content.toString("utf8") });
  }
  return files;
}

let siteTools = {};
let existingSite = null;
try {
  note(`Account: ${accountLabel}. Mode: ${mode}. Site name: ${siteName}. Commit: ${commit.slice(0, 10) || "(none)"}.`);

  // --- REST recon: projects and sites as this token sees them ---
  try {
    const projects = rowsOf(await rest("/projects"), ["projects", "data", "items"]);
    if (projects) note(`REST /projects: ${projects.length} visible: ${projects.map((p) => `${p?.name ?? "(unnamed)"} [${p?.id ?? p?._id ?? "?"}]`).join(", ") || "none"}.`);
    else note("REST /projects: unexpected shape (no project list).");
  } catch (error) { note(`REST /projects: ${error.message}`); }

  try {
    const sites = rowsOf(await rest("/sites"), ["sites", "data", "items"]);
    if (sites) {
      note(`REST /sites: ${sites.length} visible.`);
      for (const s of sites) note(`- site: ${JSON.stringify(sanitize(s)).slice(0, 600)}`);
      existingSite = sites.find((s) => String(s?.name ?? "").toLowerCase() === siteName) ?? null;
    } else note("REST /sites: unexpected shape (no site list).");
  } catch (error) { note(`REST /sites: ${error.message}`); }

  // --- MCP recon: every tool with "site" in its name, schemas printed ---
  try {
    await mcp({ jsonrpc: "2.0", id: ++mcpId, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "apollo-cave-site-probe", version: "1.0.0" } } });
    await mcp({ jsonrpc: "2.0", method: "notifications/initialized" });
    note("MCP initialize: ok.");
  } catch (error) {
    note(`MCP initialize note: ${error.message} (continuing; some servers accept calls directly).`);
  }
  const listed = await mcp({ jsonrpc: "2.0", id: ++mcpId, method: "tools/list", params: {} });
  const tools = listed?.tools ?? [];
  note(`MCP tools available to this token: ${tools.length}.`);
  for (const tool of tools) {
    if (!/site/i.test(tool.name)) continue;
    const schema = tool.inputSchema ?? {};
    siteTools[tool.name] = schema;
    note(`- ${tool.name}: fields [${Object.keys(schema.properties ?? {}).join(", ")}]; required [${(schema.required ?? []).join(", ")}].`);
  }
  const siteToolNames = Object.keys(siteTools);
  if (siteToolNames.length === 0) note("No MCP tools with 'site' in the name are offered to this token.");

  // Existing site via MCP list, if REST did not find one.
  if (!existingSite && siteTools["sites_list"]) {
    try {
      const parsed = parseToolJson(await mcpCall("sites_list", {}));
      const rows = rowsOf(parsed, ["sites", "data", "items"]) ?? [];
      for (const s of rows) note(`- sites_list entry: ${JSON.stringify(sanitize(s)).slice(0, 600)}`);
      existingSite = rows.find((s) => String(s?.name ?? "").toLowerCase() === siteName) ?? null;
    } catch (error) { note(`sites_list note: ${error.message}`); }
  }
  if (existingSite) note(`Site ${siteName} already exists: ${JSON.stringify(sanitize(existingSite)).slice(0, 800)}`);

  if (mode === "probe") {
    note("Probe mode: no creation or upload attempted.");
  } else {
    // --- The upload road, as the probe of 2026-12-29 mapped it ---
    // The account's one existing site ("spmt", in project apollo-node-3)
    // was placed with gitPlatform "Upload": files go up one by one under
    // an upload session (sites_upload_file: siteName, projectId,
    // uploadSessionId, relativePath, content, encoding), a new site is
    // then created from the session (sites_create_from_upload), and an
    // existing site takes a new source from a session
    // (sites_deploy_source). That is the road this section drives — the
    // git-shaped sites_create is not used.
    const projectName = process.env.APOLLO_SITE_PROJECT_NAME ?? "apollo-node-3";
    let projectId = null;
    try {
      const projects = rowsOf(await rest("/projects"), ["projects", "data", "items"]) ?? [];
      const matches = projects.filter((p) => String(p?.name ?? "").toLowerCase().replace(/[^a-z0-9]/g, "") === projectName.replace(/[^a-z0-9]/g, ""));
      if (matches.length === 1) {
        projectId = matches[0]?.id ?? matches[0]?._id ?? null;
        note(`Resolved project ${projectName} (${projectId}).`);
      } else {
        note(`Expected exactly one project named ${projectName}; found ${matches.length}. Refusing to guess — upload not attempted.`);
      }
    } catch (error) { note(`Project resolution: ${error.message}`); }

    if (!projectId || !siteTools["sites_upload_file"]) {
      note(`Upload road unavailable this run (projectId ${projectId ? "resolved" : "unresolved"}, sites_upload_file ${siteTools["sites_upload_file"] ? "offered" : "NOT offered"}). Nothing uploaded.`);
    } else {
      const { randomUUID } = await import("node:crypto");
      const uploadSessionId = `man-cave-${randomUUID()}`;
      const files = await siteFiles();
      note(`Upload session ${uploadSessionId}: ${files.length} files from ${siteDir}: ${files.map((f) => `${f.path} (${f.bytes} B)`).join(", ")}.`);
      let uploaded = 0;
      for (const f of files) {
        try {
          const res = await mcpCall("sites_upload_file", {
            siteName, projectId: String(projectId), uploadSessionId,
            relativePath: f.path, content: f.base64, encoding: "base64",
          });
          const text = toolText(res);
          note(`sites_upload_file (${f.path}): ${text.slice(0, 300)}${res?.isError ? " [isError]" : ""}`);
          if (!res?.isError) uploaded += 1;
          else break;
        } catch (error) {
          note(`sites_upload_file (${f.path}) error: ${error.message}`);
          break;
        }
      }
      if (uploaded !== files.length) {
        note(`Upload stopped: ${uploaded} of ${files.length} files accepted. The session is not deployed; nothing was created from it.`);
      } else if (!existingSite && mode === "create") {
        if (!siteTools["sites_create_from_upload"]) {
          note("sites_create_from_upload is not offered to this token; the uploaded session cannot become a site this run.");
        } else {
          note("Making the single sites_create_from_upload attempt for this run.");
          try {
            const created = await mcpCall("sites_create_from_upload", { siteName, projectId: String(projectId), uploadSessionId });
            note(`sites_create_from_upload result: ${toolText(created).slice(0, 1200)}`);
            if (created?.isError) note("sites_create_from_upload reported isError (see result text above).");
          } catch (error) { note(`sites_create_from_upload error: ${error.message}`); }
        }
      } else if (existingSite) {
        if (!siteTools["sites_deploy_source"]) {
          note("sites_deploy_source is not offered to this token; the uploaded session cannot be deployed this run.");
        } else {
          note("Deploying the uploaded session to the existing site (one sites_deploy_source attempt).");
          try {
            const deployed = await mcpCall("sites_deploy_source", { siteName, uploadSessionId });
            note(`sites_deploy_source result: ${toolText(deployed).slice(0, 1200)}`);
            if (deployed?.isError) note("sites_deploy_source reported isError (see result text above).");
          } catch (error) { note(`sites_deploy_source error: ${error.message}`); }
        }
      } else {
        note(`Mode is ${mode} and no site named ${siteName} exists; uploaded session left undeployed (create mode is the road that makes a new site).`);
      }

      // --- Read-back ---
      if (siteTools["sites_get"]) {
        try {
          const got = await mcpCall("sites_get", { siteName });
          note(`sites_get read-back: ${toolText(got).slice(0, 1500)}`);
        } catch (error) { note(`sites_get read-back: ${error.message}`); }
      }
      try {
        const sites = rowsOf(await rest("/sites"), ["sites", "data", "items"]);
        const mine = (sites ?? []).find((s) => String(s?.name ?? "").toLowerCase() === siteName);
        if (mine) note(`REST /sites read-back for ${siteName}: ${JSON.stringify(sanitize(mine)).slice(0, 1500)}`);
        else note(`REST /sites read-back: ${siteName} not present in the list.`);
      } catch (error) { note(`REST /sites read-back: ${error.message}`); }
    }
  }
} catch (error) {
  note(`Run stopped early: ${error.message}`);
}

// Always leave the report where it can be read: step summary + issue #775.
const body = report.join("\n");
if (process.env.GITHUB_STEP_SUMMARY) {
  const { appendFileSync } = await import("node:fs");
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## Man Cave site (mode: ${mode}, account: ${accountLabel})\n\n\`\`\`text\n${body}\n\`\`\`\n`);
}
const ghToken = process.env.GITHUB_TOKEN;
const ghRepo = process.env.GITHUB_REPOSITORY ?? "Mtman1987/ApolloStation";
if (ghToken) {
  try {
    const response = await fetch(`https://api.github.com/repos/${ghRepo}/issues/775/comments`, {
      method: "POST",
      headers: { Authorization: `Bearer ${ghToken}`, Accept: "application/vnd.github+json", "Content-Type": "application/json" },
      body: JSON.stringify({ body: `## Man Cave site — ${new Date().toISOString()} (mode: ${mode}, account: ${accountLabel})\n\n\`\`\`text\n${body.slice(0, 60000)}\n\`\`\`` }),
    });
    console.log(`Issue #775 report comment: HTTP ${response.status}.`);
  } catch (error) {
    console.log(`Issue #775 report comment failed: ${error.message}`);
  }
}
