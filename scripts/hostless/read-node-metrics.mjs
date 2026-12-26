#!/usr/bin/env node
// Read the two Apollo nodes' real resource use from the Hostless metrics
// API and report it where the crew can read it (issue #775 + step summary).
//
// Why (2026-12-26): the Lounge keeper's armed home falls back to Account 2
// beside Node 2, and Node 2 may only be trimmed by what its measured peak
// proves it does not use — never by a guess. The metrics API is the only
// measurement road (the runtime-log diagnostics comments carried no metrics
// sections in their recent runs). This script reads the last WINDOW_HOURS
// of memory and CPU series for both node apps with each account's own
// token, plus each app's recorded webProcess size, and reports peak,
// average, latest, and point counts. Names and numbers only; no secret
// values are ever printed.

const apiBase = process.env.HOSTLESS_API_URL ?? "https://api.hostless.cloud/v1";
const windowHours = Number(process.env.WINDOW_HOURS ?? "168");
const report = [];
const note = (line) => { report.push(line); console.log(line); };

const targets = [
  { key: "node1", app: "apollo-node-1", token: process.env.HOSTLESS_NODE1_TOKEN },
  { key: "node2", app: "apollo-node-2", token: process.env.HOSTLESS_NODE2_TOKEN },
];

async function getJson(token, path) {
  const response = await fetch(`${apiBase}${path}`, { headers: { Authorization: token, Accept: "application/json" } });
  const text = await response.text();
  let parsed; try { parsed = text ? JSON.parse(text) : {}; } catch { parsed = { raw: text.slice(0, 400) }; }
  if (!response.ok) throw new Error(`GET ${path} -> HTTP ${response.status}: ${parsed?.message ?? parsed?.error ?? text.slice(0, 200)}`);
  return parsed;
}

// Collect every numeric time series in a metrics response, whatever exact
// nesting Hostless uses: arrays of {timestamp|t|time, value|v} objects or
// [timestamp, value] pairs, at any depth.
function collectSeries(value, out = [], depth = 0) {
  if (!value || depth > 8) return out;
  if (Array.isArray(value)) {
    const points = [];
    for (const item of value) {
      if (Array.isArray(item) && item.length >= 2 && typeof item[1] === "number") points.push(item[1]);
      else if (item && typeof item === "object") {
        const v = item.value ?? item.v ?? item.usage ?? item.amount;
        if (typeof v === "number") points.push(v);
      }
    }
    if (points.length >= 2) out.push(points);
    for (const item of value) if (item && typeof item === "object" && !Array.isArray(item)) collectSeries(item, out, depth + 1);
    return out;
  }
  if (typeof value === "object") for (const item of Object.values(value)) collectSeries(item, out, depth + 1);
  return out;
}

function stats(points) {
  const sorted = [...points].sort((a, b) => a - b);
  const sum = points.reduce((a, b) => a + b, 0);
  return {
    count: points.length,
    peak: sorted[sorted.length - 1],
    p95: sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))],
    average: Math.round((sum / points.length) * 100) / 100,
    latest: points[points.length - 1],
  };
}

const end = Math.floor(Date.now() / 1000);
const start = end - windowHours * 3600;
note(`Window: last ${windowHours} hours (start ${new Date(start * 1000).toISOString()}, end ${new Date(end * 1000).toISOString()}), step 300s.`);

for (const target of targets) {
  if (!target.token) { note(`${target.key} (${target.app}): token not supplied; skipped.`); continue; }
  try {
    const app = await getJson(target.token, `/apps/${encodeURIComponent(target.app)}`);
    const wp = app?.webProcess ?? app?.app?.webProcess ?? null;
    note(`${target.key} (${target.app}): recorded webProcess ${wp ? JSON.stringify(wp) : "(not present in the app record)"}.`);
  } catch (error) {
    note(`${target.key} (${target.app}): app record read failed: ${error.message}`);
  }
  for (const metric of ["memory-usage", "cpu-usage"]) {
    try {
      const data = await getJson(target.token, `/apps/${encodeURIComponent(target.app)}/metrics/${metric}?start=${start}&end=${end}&step=300`);
      const series = collectSeries(data);
      if (series.length === 0) {
        note(`${target.key} ${metric}: no numeric series found; raw head: ${JSON.stringify(data).slice(0, 400)}`);
        continue;
      }
      series.forEach((points, i) => {
        const s = stats(points);
        note(`${target.key} ${metric} series ${i + 1}: ${s.count} points, peak ${s.peak}, p95 ${s.p95}, average ${s.average}, latest ${s.latest}.`);
      });
    } catch (error) {
      note(`${target.key} ${metric}: ${error.message}`);
    }
  }
}

const body = report.join("\n");
if (process.env.GITHUB_STEP_SUMMARY) {
  const { appendFileSync } = await import("node:fs");
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## Node metrics read\n\n\`\`\`text\n${body}\n\`\`\`\n`);
}
const ghToken = process.env.GITHUB_TOKEN;
const ghRepo = process.env.GITHUB_REPOSITORY ?? "Mtman1987/ApolloStation";
if (ghToken) {
  try {
    const response = await fetch(`https://api.github.com/repos/${ghRepo}/issues/775/comments`, {
      method: "POST",
      headers: { Authorization: `Bearer ${ghToken}`, Accept: "application/vnd.github+json", "Content-Type": "application/json" },
      body: JSON.stringify({ body: `## Node metrics read — ${new Date().toISOString()}\n\n\`\`\`text\n${body.slice(0, 60000)}\n\`\`\`` }),
    });
    console.log(`Issue #775 report comment: HTTP ${response.status}.`);
  } catch (error) {
    console.log(`Issue #775 report comment failed: ${error.message}`);
  }
}
