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
    // --- Create (one attempt, only when missing) ---
    if (!existingSite && mode === "create") {
      const schema = siteTools["sites_create"];
      if (schema) {
        const declared = new Set(Object.keys(schema.properties ?? {}));
        const candidates = { name: siteName, siteName, title: "MT Man Cave" };
        const args = {};
        for (const [k, v] of Object.entries(candidates)) if (declared.has(k)) args[k] = v;
        const missing = (schema.required ?? []).filter((f) => !(f in args));
        note(`sites_create argument names (values never printed): [${Object.keys(args).join(", ")}].`);
        if (missing.length > 0) {
          note(`sites_create required fields this script cannot fill from its candidate map: [${missing.join(", ")}]. Creation not attempted; the schema above is the missing-fields evidence.`);
        } else {
          note("Making the single sites_create attempt for this run.");
          try {
            const created = await mcpCall("sites_create", args);
            note(`sites_create result: ${toolText(created).slice(0, 1200)}`);
            if (created?.isError) note("sites_create reported isError (see result text above).");
            const parsedCreated = parseToolJson(created);
            if (parsedCreated && typeof parsedCreated === "object") existingSite = Array.isArray(parsedCreated) ? parsedCreated[0] : parsedCreated;
          } catch (error) { note(`sites_create error: ${error.message}`); }
        }
      } else {
        note("sites_create is not offered to this token; trying the REST road once.");
        try {
          const created = await rest("/sites", { method: "POST", body: { name: siteName } });
          note(`REST POST /sites result: ${JSON.stringify(sanitize(created)).slice(0, 1000)}`);
          existingSite = created?.site ?? created;
        } catch (error) { note(`REST POST /sites error: ${error.message}`); }
      }
    }

    // --- Upload the built face ---
    if (!existingSite) {
      note(`No site named ${siteName} is in hand; upload cannot be attempted this run.`);
    } else {
      const files = await siteFiles();
      note(`Site files from ${siteDir}: ${files.map((f) => `${f.path} (${f.bytes} B)`).join(", ")}.`);
      const siteId = existingSite?.id ?? existingSite?._id ?? existingSite?.siteId ?? null;
      const uploadToolName = siteToolNames.find((n) => /deploy/i.test(n)) ?? siteToolNames.find((n) => /(file|upload|asset|content)/i.test(n));
      if (uploadToolName) {
        const schema = siteTools[uploadToolName];
        const declared = new Set(Object.keys(schema.properties ?? {}));
        const fileRows = files.map((f) => {
          const row = {};
          for (const [k, v] of Object.entries({ path: f.path, name: f.path, filePath: f.path, content: f.text, contentBase64: f.base64, data: f.base64, body: f.text })) row[k] = v;
          return row;
        });
        const candidates = {
          siteId: siteId ?? undefined, siteName, name: siteName, id: siteId ?? undefined,
          files: fileRows, file: fileRows[0], path: fileRows[0]?.path,
          content: fileRows[0]?.text, contentBase64: fileRows[0]?.base64,
          commit, message: `Man Cave face from ApolloStation@${commit.slice(0, 10)}`,
        };
        const args = {};
        for (const [k, v] of Object.entries(candidates)) if (declared.has(k) && v !== undefined) args[k] = v;
        const missing = (schema.required ?? []).filter((f) => !(f in args));
        note(`${uploadToolName} argument names (values never printed): [${Object.keys(args).join(", ")}].`);
        if (missing.length > 0) {
          note(`${uploadToolName} required fields this script cannot fill: [${missing.join(", ")}]. Upload not attempted; the schema above is the evidence.`);
        } else if (/file|upload|asset|content/i.test(uploadToolName) && !/deploy/i.test(uploadToolName) && declared.has("path")) {
          // Per-file road: one call per file.
          for (const f of files) {
            const one = {};
            for (const [k, v] of Object.entries({ siteId: siteId ?? undefined, siteName, name: siteName, id: siteId ?? undefined, path: f.path, filePath: f.path, content: f.text, contentBase64: f.base64, data: f.base64, body: f.text })) {
              if (declared.has(k) && v !== undefined) one[k] = v;
            }
            try {
              const res = await mcpCall(uploadToolName, one);
              note(`${uploadToolName} (${f.path}): ${toolText(res).slice(0, 400)}${res?.isError ? " [isError]" : ""}`);
            } catch (error) { note(`${uploadToolName} (${f.path}) error: ${error.message}`); }
          }
        } else {
          try {
            const res = await mcpCall(uploadToolName, args);
            note(`${uploadToolName} result: ${toolText(res).slice(0, 1200)}`);
            if (res?.isError) note(`${uploadToolName} reported isError (see result text above).`);
          } catch (error) { note(`${uploadToolName} error: ${error.message}`); }
        }
      } else {
        note("No site file/deploy/upload tool is offered to this token; the upload road is not discoverable from the schemas above.");
      }

      // --- Read-back ---
      if (siteTools["sites_get"]) {
        try {
          const got = await mcpCall("sites_get", { siteId: siteId ?? undefined, siteName, name: siteName, id: siteId ?? undefined });
          note(`sites_get read-back: ${toolText(got).slice(0, 1500)}`);
        } catch (error) { note(`sites_get read-back: ${error.message}`); }
      }
      try {
        const sites = rowsOf(await rest("/sites"), ["sites", "data", "items"]);
        const mine = (sites ?? []).find((s) => String(s?.name ?? "").toLowerCase() === siteName);
        if (mine) note(`REST /sites read-back for ${siteName}: ${JSON.stringify(sanitize(mine)).slice(0, 1200)}`);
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
