#!/usr/bin/env node
/**
 * turso-classify.mjs — READ-ONLY stratified classification of the staged
 * recovered JSON documents in apollo_recovered_json_stage_v1
 * (StreamWeaver tenant data + Nebula legacy-global data recovered from
 * the Fly era). This is the gating prep step for any later promotion of
 * staged StreamWeaver state into the four Turso-readable stores
 * (ride-state, bic-state, social-reactions, bot-action-replies).
 *
 * Safety contract (same as turso-recon.mjs):
 * - Every statement sent to Turso passes assertReadOnly(): it must be a
 *   single SELECT or PRAGMA statement. Anything else throws before it
 *   reaches the wire. This script never writes to Turso.
 * - No payload bodies leave this script. Listings carry only tenant_key,
 *   source_path, record_counts_json (top-level key/count metadata the
 *   staging step itself recorded), schema version, payload length, and
 *   boolean marker/shape flags computed in SQL.
 *
 * Inputs (env): TURSO_DATABASE_URL, NODE1_TURSO_AUTH_TOKEN
 * (NODE2_TURSO_AUTH_TOKEN accepted as fallback; the 2026-11-25 recon
 * proved both tokens see the same database).
 *
 * Outputs: turso-classify-report.json (full structured results) and
 * turso-classify-digest.md (complete markdown digest: aggregates plus
 * full path listings for every non-actions file, every marker match,
 * and every payload-shape match).
 */
import { writeFileSync } from "node:fs";
import { TursoHttpAdapter, normalizeTursoUrl } from "../packages/turso-http/index.mjs";

const executedStatements = [];

function assertReadOnly(sql) {
  const trimmed = String(sql).trim().replace(/;\s*$/, "");
  if (trimmed.includes(";")) throw new Error(`Refused multi-statement SQL: ${sql.slice(0, 80)}`);
  if (!/^(SELECT|PRAGMA)\b/i.test(trimmed)) throw new Error(`Refused non-read-only SQL: ${sql.slice(0, 80)}`);
  return trimmed;
}

const STAGE = "apollo_recovered_json_stage_v1";

// Path anatomy (from scripts/stage-recovered-json-to-turso.mjs): the
// StreamWeaver root contained data/runtime/..., so tenant files look like
// data/runtime/tenants/<tenant_key>/<family>/... and tenant_key is the
// segment after runtime/tenants/ (or data/tenants/); everything else was
// staged under tenant_key '__global__'.
const REL = `CASE WHEN tenant_key <> '__global__' AND instr(source_path, '/tenants/' || tenant_key || '/') > 0 THEN substr(source_path, instr(source_path, '/tenants/' || tenant_key || '/') + length('/tenants/' || tenant_key || '/')) ELSE source_path END`;
const FAM = `CASE WHEN instr((${REL}), '/') > 0 THEN substr((${REL}), 1, instr((${REL}), '/') - 1) ELSE '(root-file)' END`;
const SEG2 = `substr(source_path, instr(source_path, '/') + 1)`;
const GFAM = `CASE WHEN instr(source_path, '/') = 0 THEN '(root-file)' ELSE substr(source_path, 1, instr(source_path, '/') - 1) || '/' || CASE WHEN instr((${SEG2}), '/') > 0 THEN substr((${SEG2}), 1, instr((${SEG2}), '/') - 1) ELSE '(file)' END END`;

// Filename marker flags (SQLite LIKE is ASCII case-insensitive).
const M_RIDE = `(source_path LIKE '%ride%')`;
const M_BIC = `(source_path LIKE '%bic%')`;
const M_SOC = `(source_path LIKE '%social%' OR source_path LIKE '%reaction%')`;
const M_BOT = `(source_path LIKE '%bot-action%' OR source_path LIKE '%bot_action%' OR source_path LIKE '%botaction%')`;
const M_ANY = `(${M_RIDE} OR ${M_BIC} OR ${M_SOC} OR ${M_BOT})`;

// Payload-shape probes, keyed to the snapshot shapes the four
// Turso-readable stores consume (see scripts/migrate-streamweaver-*.mjs):
// ride-state snapshot {settings[], attempts[], frontSeats[]};
// bic-state snapshot {total, victims{}, blacklist[], operations{}};
// social-reactions records carry deliveryId; bot-action-reply receipts
// carry requestId.
const S_RIDE = `(json_extract(payload_json, '$.settings') IS NOT NULL OR json_extract(payload_json, '$.attempts') IS NOT NULL OR json_extract(payload_json, '$.frontSeats') IS NOT NULL)`;
const S_BIC = `(json_extract(payload_json, '$.victims') IS NOT NULL OR json_extract(payload_json, '$.blacklist') IS NOT NULL OR json_extract(payload_json, '$.operations') IS NOT NULL)`;
const S_SOC = `(json_extract(payload_json, '$.reactions') IS NOT NULL OR json_extract(payload_json, '$[0].deliveryId') IS NOT NULL)`;
const S_BOT = `(json_extract(payload_json, '$.receipts') IS NOT NULL OR json_extract(payload_json, '$[0].requestId') IS NOT NULL)`;
const S_ANY = `(${S_RIDE} OR ${S_BIC} OR ${S_SOC} OR ${S_BOT})`;

const LIST_COLS = `tenant_key, source_path, record_counts_json, COALESCE(source_schema_version, '(null)') AS schema_version, length(payload_json) AS chars, CASE WHEN payload_json LIKE '%[REDACTED]%' THEN 1 ELSE 0 END AS redacted`;

async function main() {
  const url = process.env.TURSO_DATABASE_URL;
  if (!url) throw new Error("TURSO_DATABASE_URL is not set");
  const token = process.env.NODE1_TURSO_AUTH_TOKEN || process.env.NODE2_TURSO_AUTH_TOKEN;
  if (!token) throw new Error("No Turso auth token available (NODE1_TURSO_AUTH_TOKEN / NODE2_TURSO_AUTH_TOKEN)");
  const db = new TursoHttpAdapter({ url, authToken: token });
  const R = {};
  const run = async (id, sql) => {
    const statement = assertReadOnly(sql);
    executedStatements.push(statement);
    const result = await db.execute(statement, [], true);
    R[id] = result.rows.map((row) => Object.fromEntries(result.columns.map((c, i) => [c, row[i]])));
    return R[id];
  };

  await run("totals", `SELECT source, COUNT(*) AS n, COUNT(DISTINCT tenant_key) AS tenants FROM ${STAGE} GROUP BY source ORDER BY source`);
  await run("sw_tenants", `SELECT tenant_key, COUNT(*) AS n, SUM(CASE WHEN fam = 'actions' THEN 1 ELSE 0 END) AS actions_n, SUM(CASE WHEN fam <> 'actions' THEN 1 ELSE 0 END) AS other_n FROM (SELECT tenant_key, ${FAM} AS fam FROM ${STAGE} WHERE source = 'streamweaver') GROUP BY tenant_key ORDER BY n DESC, tenant_key`);
  await run("sw_families", `SELECT fam, COUNT(*) AS n, COUNT(DISTINCT tenant_key) AS tenants, SUM(length(payload_json)) AS chars, SUM(CASE WHEN payload_json LIKE '%[REDACTED]%' THEN 1 ELSE 0 END) AS redacted FROM (SELECT ${FAM} AS fam, payload_json, tenant_key FROM ${STAGE} WHERE source = 'streamweaver' AND tenant_key <> '__global__') GROUP BY fam ORDER BY n DESC LIMIT 120`);
  await run("sw_global_families", `SELECT fam, COUNT(*) AS n, SUM(length(payload_json)) AS chars, SUM(CASE WHEN payload_json LIKE '%[REDACTED]%' THEN 1 ELSE 0 END) AS redacted FROM (SELECT ${GFAM} AS fam, payload_json FROM ${STAGE} WHERE source = 'streamweaver' AND tenant_key = '__global__') GROUP BY fam ORDER BY n DESC LIMIT 120`);
  await run("sw_actions_signature", `SELECT sig, COUNT(*) AS n FROM (SELECT CASE WHEN record_counts_json LIKE '%"triggers"%' THEN 'flow-definition' WHEN record_counts_json = '{}' THEN 'empty-counts' ELSE 'other' END AS sig FROM (SELECT record_counts_json, ${FAM} AS fam FROM ${STAGE} WHERE source = 'streamweaver') WHERE fam = 'actions') GROUP BY sig ORDER BY n DESC`);
  await run("sw_markers", `SELECT zone, SUM(CASE WHEN ${M_RIDE} THEN 1 ELSE 0 END) AS ride, SUM(CASE WHEN ${M_BIC} THEN 1 ELSE 0 END) AS bic, SUM(CASE WHEN ${M_SOC} THEN 1 ELSE 0 END) AS social, SUM(CASE WHEN ${M_BOT} THEN 1 ELSE 0 END) AS bot_action, SUM(CASE WHEN ${M_ANY} THEN 1 ELSE 0 END) AS any_marker, COUNT(*) AS total FROM (SELECT source_path, ${FAM} AS fam, CASE WHEN ${FAM} = 'actions' THEN 'in actions/' ELSE 'outside actions/' END AS zone FROM ${STAGE} WHERE source = 'streamweaver') GROUP BY zone`);
  await run("sw_shapes", `SELECT zone, SUM(CASE WHEN ${S_RIDE} THEN 1 ELSE 0 END) AS ride_shape, SUM(CASE WHEN ${S_BIC} THEN 1 ELSE 0 END) AS bic_shape, SUM(CASE WHEN ${S_SOC} THEN 1 ELSE 0 END) AS social_shape, SUM(CASE WHEN ${S_BOT} THEN 1 ELSE 0 END) AS bot_shape, SUM(CASE WHEN ${S_ANY} THEN 1 ELSE 0 END) AS any_shape, COUNT(*) AS total FROM (SELECT payload_json, CASE WHEN ${FAM} = 'actions' THEN 'in actions/' ELSE 'outside actions/' END AS zone FROM ${STAGE} WHERE source = 'streamweaver') GROUP BY zone`);
  await run("sw_schema_versions", `SELECT COALESCE(source_schema_version, '(null)') AS v, COUNT(*) AS n FROM ${STAGE} WHERE source = 'streamweaver' GROUP BY v ORDER BY n DESC LIMIT 20`);
  await run("count_non_actions", `SELECT COUNT(*) AS n FROM (SELECT ${FAM} AS fam FROM ${STAGE} WHERE source = 'streamweaver') WHERE fam <> 'actions'`);
  await run("listing_non_actions", `SELECT ${LIST_COLS} FROM (SELECT tenant_key, source_path, record_counts_json, source_schema_version, payload_json, ${FAM} AS fam FROM ${STAGE} WHERE source = 'streamweaver') WHERE fam <> 'actions' ORDER BY tenant_key, source_path LIMIT 4000`);
  await run("count_markers", `SELECT COUNT(*) AS n FROM ${STAGE} WHERE source = 'streamweaver' AND ${M_ANY}`);
  await run("listing_markers", `SELECT ${LIST_COLS}, CASE WHEN ${M_RIDE} THEN 1 ELSE 0 END AS f_ride, CASE WHEN ${M_BIC} THEN 1 ELSE 0 END AS f_bic, CASE WHEN ${M_SOC} THEN 1 ELSE 0 END AS f_social, CASE WHEN ${M_BOT} THEN 1 ELSE 0 END AS f_bot FROM ${STAGE} WHERE source = 'streamweaver' AND ${M_ANY} ORDER BY tenant_key, source_path LIMIT 800`);
  await run("count_shapes", `SELECT COUNT(*) AS n FROM ${STAGE} WHERE source = 'streamweaver' AND ${S_ANY}`);
  await run("listing_shapes", `SELECT ${LIST_COLS}, CASE WHEN ${S_RIDE} THEN 1 ELSE 0 END AS f_ride, CASE WHEN ${S_BIC} THEN 1 ELSE 0 END AS f_bic, CASE WHEN ${S_SOC} THEN 1 ELSE 0 END AS f_social, CASE WHEN ${S_BOT} THEN 1 ELSE 0 END AS f_bot FROM ${STAGE} WHERE source = 'streamweaver' AND ${S_ANY} ORDER BY tenant_key, source_path LIMIT 800`);
  await run("nebula_listing", `SELECT ${LIST_COLS} FROM ${STAGE} WHERE source = 'nebula-legacy-global' ORDER BY source_path LIMIT 100`);
  await run("nebula_tag_probe", `SELECT json_type(payload_json, '$.tagPlayers') AS tag_players_type, json_extract(record_counts_json, '$.tagPlayers') AS tag_players_count FROM ${STAGE} WHERE source = 'nebula-legacy-global' AND source_path = 'data/app-state.json'`);
  await run("duplicates", `SELECT source, COUNT(*) AS files, COUNT(DISTINCT payload_sha256) AS distinct_payloads, COUNT(DISTINCT source_sha256) AS distinct_sources FROM ${STAGE} GROUP BY source ORDER BY source`);
  await run("duplicate_groups", `SELECT source, COUNT(*) AS dup_groups, SUM(c) AS files_in_dup_groups FROM (SELECT source, payload_sha256, COUNT(*) AS c FROM ${STAGE} GROUP BY source, payload_sha256 HAVING COUNT(*) > 1) GROUP BY source ORDER BY source`);
  await run("destinations", `SELECT namespace, COUNT(*) AS records, COUNT(DISTINCT tenant_id) AS tenants FROM apollo_async_json_records_v1 GROUP BY namespace ORDER BY namespace LIMIT 100`);

  const report = {
    generatedAt: new Date().toISOString(),
    endpointHost: new URL(normalizeTursoUrl(url)).host,
    executedStatements: executedStatements.length,
    statementKinds: [...new Set(executedStatements.map((s) => s.trimStart().split(/\s+/)[0].toUpperCase()))],
    results: R,
  };
  writeFileSync("turso-classify-report.json", JSON.stringify(report, null, 2));
  writeFileSync("turso-classify-digest.md", digestMarkdown(report));
  console.log("===TURSO_CLASSIFY_JSON_BEGIN===");
  console.log(JSON.stringify({ generatedAt: report.generatedAt, statements: report.executedStatements, totals: R.totals }));
  console.log("===TURSO_CLASSIFY_JSON_END===");
}

function listingLines(rows, flagKeys) {
  return rows.map((r) => {
    let counts = String(r.record_counts_json ?? "");
    if (counts.length > 380) counts = `${counts.slice(0, 380)}…`;
    let flags = "";
    if (flagKeys) {
      const on = flagKeys.filter((k) => Number(r[k.f]) === 1).map((k) => k.label);
      flags = ` flags=${on.length ? on.join(",") : "none"}`;
    }
    return `- \`${r.tenant_key}\` \`${r.source_path}\` counts=${counts} v=${r.schema_version} chars=${r.chars} redacted=${r.redacted}${flags}`;
  });
}

function digestMarkdown(report) {
  const R = report.results;
  const L = [];
  L.push(`# Staged recovered-JSON classification — ${report.generatedAt}`);
  L.push("");
  L.push(`Endpoint host: \`${report.endpointHost}\`. Statements executed: ${report.executedStatements.length}, kinds: ${report.statementKinds.join(", ")} (SELECT/PRAGMA only; payload bodies never selected).`);
  L.push("");
  L.push("## Totals by source");
  for (const r of R.totals) L.push(`- ${r.source}: ${r.n} files, ${r.tenants} tenant_keys`);
  L.push("");
  L.push("## StreamWeaver per-tenant counts (tenant_key | total | actions/ | other)");
  for (const r of R.sw_tenants) L.push(`- ${r.tenant_key}: ${r.n} | ${r.actions_n} | ${r.other_n}`);
  L.push("");
  L.push("## StreamWeaver tenant-scoped path families (family | files | tenants | payload chars | redacted)");
  for (const r of R.sw_families) L.push(`- ${r.fam}: ${r.n} | ${r.tenants} | ${r.chars} | ${r.redacted}`);
  L.push("");
  L.push("## StreamWeaver __global__ path families (first two segments | files | payload chars | redacted)");
  for (const r of R.sw_global_families) L.push(`- ${r.fam}: ${r.n} | ${r.chars} | ${r.redacted}`);
  L.push("");
  L.push("## StreamWeaver actions/ record-count signatures");
  for (const r of R.sw_actions_signature) L.push(`- ${r.sig}: ${r.n}`);
  L.push("");
  L.push("## StreamWeaver filename markers by zone (ride | bic | social/reaction | bot-action | any | zone total)");
  for (const r of R.sw_markers) L.push(`- ${r.zone}: ${r.ride} | ${r.bic} | ${r.social} | ${r.bot_action} | ${r.any_marker} | ${r.total}`);
  L.push("");
  L.push("## StreamWeaver payload-shape probes by zone (ride | bic | social | bot | any | zone total)");
  for (const r of R.sw_shapes) L.push(`- ${r.zone}: ${r.ride_shape} | ${r.bic_shape} | ${r.social_shape} | ${r.bot_shape} | ${r.any_shape} | ${r.total}`);
  L.push("");
  L.push("## StreamWeaver source_schema_version distribution");
  for (const r of R.sw_schema_versions) L.push(`- ${r.v}: ${r.n}`);
  L.push("");
  L.push(`## LISTING: every StreamWeaver file outside actions/ (${R.listing_non_actions.length} of ${R.count_non_actions[0]?.n ?? "?"} rows)`);
  L.push(...listingLines(R.listing_non_actions));
  L.push("");
  L.push(`## LISTING: every StreamWeaver filename-marker match (${R.listing_markers.length} of ${R.count_markers[0]?.n ?? "?"} rows)`);
  L.push(...listingLines(R.listing_markers, [{ f: "f_ride", label: "ride" }, { f: "f_bic", label: "bic" }, { f: "f_social", label: "social" }, { f: "f_bot", label: "bot-action" }]));
  L.push("");
  L.push(`## LISTING: every StreamWeaver payload-shape match (${R.listing_shapes.length} of ${R.count_shapes[0]?.n ?? "?"} rows)`);
  L.push(...listingLines(R.listing_shapes, [{ f: "f_ride", label: "ride-shape" }, { f: "f_bic", label: "bic-shape" }, { f: "f_social", label: "social-shape" }, { f: "f_bot", label: "bot-shape" }]));
  L.push("");
  L.push("## LISTING: all nebula-legacy-global files");
  L.push(...listingLines(R.nebula_listing));
  L.push("");
  L.push("## Nebula Tag probe (data/app-state.json)");
  for (const r of R.nebula_tag_probe) L.push(`- tagPlayers type: ${r.tag_players_type}, tagPlayers count (from record_counts): ${r.tag_players_count}`);
  L.push("");
  L.push("## Duplicate payloads (source | files | distinct payload_sha256 | distinct source_sha256)");
  for (const r of R.duplicates) L.push(`- ${r.source}: ${r.files} | ${r.distinct_payloads} | ${r.distinct_sources}`);
  L.push("");
  L.push("## Duplicate groups (source | payload groups with >1 file | files in those groups)");
  for (const r of R.duplicate_groups) L.push(`- ${r.source}: ${r.dup_groups} | ${r.files_in_dup_groups}`);
  L.push("");
  L.push("## Destination table apollo_async_json_records_v1 (namespace | records | tenants)");
  for (const r of R.destinations) L.push(`- ${r.namespace}: ${r.records} | ${r.tenants}`);
  return L.join("\n");
}

main().catch((error) => {
  process.stderr.write(`Staged classification failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
