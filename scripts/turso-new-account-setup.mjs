// Slice 21 foundation leg — open MT's NEW Turso account (MT's order, main
// chat 2026-12-28 ~22:02 CST: "TURSO_TOKEN is made whats not made was the
// database i wanted you to use that token to open the account I made and
// set it up"). Run ONLY by .github/workflows/turso-new-account-setup.yml.
//
// What this does, in order:
//   1. Lists the new account's organizations and groups via the Turso
//      Platform API, using the sealed platform token MT made
//      (Actions secret TURSO_TOKEN — the account key; it is never
//      overwritten and never printed).
//   2. Creates the Apollo database ("apollo") in the group whose primary
//      location is iad, unless the account's own groups say otherwise —
//      then it follows the account and the report says so.
//   3. Mints a database auth token for the new database (never printed).
//   4. Copies exactly one table from the OLD database —
//      apollo_recovered_json_stage_v1 — because the existing deploy
//      preflight refuses to deploy unless the shared database holds
//      exactly 5,748 staged documents (16 nebula-legacy-global + 5,732
//      streamweaver). That copy is setup the existing gate itself
//      imposes; it is NOT the live-data migration, which remains behind
//      MT's word on the rebuilt sync's behavior description (standing
//      rule, 2026-12-28 ~21:28 CST). The copy is verified by count on
//      the new database before anything is sealed.
//   5. Seals the pair under the names the existing deploy workflow
//      already maps — TURSO_DATABASE_URL, NODE1_TURSO_AUTH_TOKEN,
//      NODE2_TURSO_AUTH_TOKEN — via the repo-admin road. No new secret
//      names are invented. Values move only inside this run; the log
//      prints names, org, group, location, and counts only.
//
// Sealing the pair does NOT wire any node to the new account by itself:
// no node deploy may dispatch until the rebuilt sync is merged (the
// standing rule forbids the current sync touching the new account).
// This workflow is dispatch-only and idempotent: re-running it reuses
// the existing database and skips a staging copy that already verifies.

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { TursoHttpAdapter } from "../packages/turso-http/index.mjs";

const execFileAsync = promisify(execFile);

const PLATFORM_API = "https://api.turso.tech/v1";
const DATABASE_NAME = "apollo";
const PREFERRED_LOCATION = "iad";
const STAGE_TABLE = "apollo_recovered_json_stage_v1";
const EXPECTED_BY_SOURCE = { "nebula-legacy-global": 16, streamweaver: 5732 };
const EXPECTED_TOTAL = 5748;
const REPO = "Mtman1987/ApolloStation";

function required(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing required environment value: ${name}`);
  return value;
}

async function platform(path, platformToken, init = {}) {
  const response = await fetch(`${PLATFORM_API}${path}`, {
    ...init,
    headers: {
      authorization: `Bearer ${platformToken}`,
      "content-type": "application/json",
      ...(init.headers ?? {}),
    },
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`Turso Platform API ${init.method ?? "GET"} ${path} failed: HTTP ${response.status}: ${text.slice(0, 300)}`);
  }
  return text ? JSON.parse(text) : {};
}

async function sealSecret(name, value) {
  await execFileAsync("gh", ["secret", "set", name, "--repo", REPO], { input: value });
  console.log(`sealed: ${name}`);
}

async function main() {
  const platformToken = required("TURSO_PLATFORM_TOKEN");
  const oldUrl = required("EXISTING_TURSO_DATABASE_URL");
  const oldToken = required("EXISTING_NODE1_TURSO_AUTH_TOKEN");

  // 1. Organizations and groups.
  const orgs = await platform("/organizations", platformToken);
  if (!Array.isArray(orgs) || orgs.length === 0) throw new Error("The new account lists no organizations");
  const org = orgs[0].slug;
  console.log(`organization: ${org} (${orgs.length} listed)`);

  // Location naming is the account's own: MT ordered iad to match the old
  // database, but the platform's location keys are its cloud-region codes
  // (the old database's hostname carries aws-us-east-1, and a literal
  // "iad" is refused as an invalid location — run 52451129109). Ask the
  // account for its location list and reconcile: a literal iad if the
  // account offers one, else the old database's own region code, else
  // the account's first location — the choice is printed either way.
  const locationsRaw = await platform("/locations", platformToken);
  const locationCodes = (Array.isArray(locationsRaw) ? locationsRaw : locationsRaw.locations ?? []).map((entry) =>
    typeof entry === "string" ? entry : entry.code ?? entry.name ?? "",
  ).filter(Boolean);
  console.log(`account locations: ${locationCodes.join(", ")}`);
  const oldRegion = /libsql:\/\/[^/]*?\.([a-z]{3}-[a-z]+-\d)\.turso\.io/.exec(oldUrl)?.[1] ?? null;
  const chosenLocation =
    locationCodes.find((code) => code === PREFERRED_LOCATION) ??
    locationCodes.find((code) => code === oldRegion) ??
    locationCodes.find((code) => code.endsWith("us-east-1")) ??
    locationCodes[0];
  if (!chosenLocation) throw new Error("The account lists no locations to create a group in");
  console.log(`chosen location: ${chosenLocation} (ordered: ${PREFERRED_LOCATION}; old database region: ${oldRegion ?? "unknown"})`);

  const groupsRaw = await platform(`/organizations/${org}/groups`, platformToken);
  const groups = Array.isArray(groupsRaw) ? groupsRaw : groupsRaw.groups ?? [];
  if (groups.length === 0) {
    // A fresh account can have no groups at all (first run of this setup,
    // 2026-12-29: org listed, zero groups). The account has no default to
    // follow, so create the default group at the reconciled location.
    const createdGroup = await platform(`/organizations/${org}/groups`, platformToken, {
      method: "POST",
      body: JSON.stringify({ name: "default", location: chosenLocation }),
    });
    const groupObject = createdGroup.group ?? createdGroup;
    groups.push(groupObject);
    console.log(`group created: default (location ${chosenLocation})`);
  }
  for (const group of groups) {
    console.log(`group: ${group.name} primary=${group.primary ?? "unknown"} locations=${(group.locations ?? []).join(",")}`);
  }
  const group =
    groups.find((candidate) => candidate.primary === chosenLocation) ??
    groups.find((candidate) => candidate.name === "default") ??
    groups[0];
  console.log(`chosen group: ${group.name} (primary location ${group.primary ?? "unknown"})`);

  // 2. The database: reuse if present, else create in the chosen group.
  const databases = await platform(`/organizations/${org}/databases`, platformToken);
  const listed = Array.isArray(databases) ? databases : databases.databases ?? [];
  let database = listed.find((candidate) => candidate.Name === DATABASE_NAME || candidate.name === DATABASE_NAME);
  if (database) {
    console.log(`database exists: ${DATABASE_NAME} (reusing)`);
  } else {
    const created = await platform(`/organizations/${org}/databases`, platformToken, {
      method: "POST",
      body: JSON.stringify({ name: DATABASE_NAME, group: group.name }),
    });
    database = created.database ?? created;
    console.log(`database created: ${DATABASE_NAME} in group ${group.name}`);
  }
  const hostname = database.Hostname ?? database.hostname;
  if (!hostname) throw new Error("The platform API did not return a hostname for the new database");
  const newUrl = `libsql://${hostname}`;

  // 3. A database auth token for the new database (value never printed).
  const minted = await platform(`/organizations/${org}/databases/${DATABASE_NAME}/auth/tokens`, platformToken, {
    method: "POST",
    body: JSON.stringify({}),
  });
  const newToken = minted.jwt;
  if (!newToken) throw new Error("The platform API did not return a database token");
  console.log("database token minted (value not printed)");

  // 4. The staging-table copy the existing deploy gate imposes.
  const oldDb = new TursoHttpAdapter({ url: oldUrl, authToken: oldToken });
  const newDb = new TursoHttpAdapter({ url: newUrl, authToken: newToken });
  const ddlRows = await oldDb.execute(
    "SELECT sql FROM sqlite_master WHERE type='table' AND name=?",
    [STAGE_TABLE],
    true,
  );
  if (!ddlRows.rows.length) throw new Error(`The old database has no ${STAGE_TABLE} table; the gate's premise is wrong, stopping`);
  const ddl = String(ddlRows.rows[0][0]);
  const columnsResult = await oldDb.execute(`PRAGMA table_info(${STAGE_TABLE})`, [], true);
  const columns = columnsResult.rows.map((row) => String(row[1]));
  if (!columns.includes("source")) throw new Error(`The staging table has no source column; columns seen: ${columns.join(",")}`);
  console.log(`staging table columns: ${columns.join(", ")}`);

  const existingTable = await newDb.execute(
    "SELECT name FROM sqlite_master WHERE type='table' AND name=?",
    [STAGE_TABLE],
    true,
  );
  if (!existingTable.rows.length) {
    await newDb.execute(ddl);
    console.log("staging table created on the new database");
  }
  const countBefore = await newDb.execute(`SELECT COUNT(*) FROM ${STAGE_TABLE}`, [], true);
  const alreadyThere = Number(countBefore.rows[0]?.[0] ?? 0);
  if (alreadyThere === 0) {
    const pageSize = 250;
    const insertSql = `INSERT INTO ${STAGE_TABLE} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`;
    let copied = 0;
    for (let offset = 0; ; offset += pageSize) {
      const page = await oldDb.execute(
        `SELECT ${columns.join(", ")} FROM ${STAGE_TABLE} ORDER BY rowid LIMIT ${pageSize} OFFSET ${offset}`,
        [],
        true,
      );
      if (!page.rows.length) break;
      for (let i = 0; i < page.rows.length; i += 100) {
        const batch = page.rows.slice(i, i + 100);
        await newDb.pipeline(batch.map((row) => ({ sql: insertSql, args: row, wantRows: false })));
      }
      copied += page.rows.length;
      console.log(`staging copy progress: ${copied}`);
      if (page.rows.length < pageSize) break;
    }
    console.log(`staging copy complete: ${copied} rows`);
  } else {
    console.log(`staging table already holds ${alreadyThere} rows on the new database; copy skipped`);
  }

  // Verify on the NEW database, from the new database itself.
  const verifyCount = await newDb.execute(`SELECT COUNT(*) FROM ${STAGE_TABLE}`, [], true);
  const verifyBySource = await newDb.execute(`SELECT source, COUNT(*) FROM ${STAGE_TABLE} GROUP BY source`, [], true);
  const total = Number(verifyCount.rows[0]?.[0] ?? 0);
  const bySource = Object.fromEntries(verifyBySource.rows.map((row) => [String(row[0]), Number(row[1])]));
  console.log(`new database staging verification: total=${total} bySource=${JSON.stringify(bySource)}`);
  if (
    total !== EXPECTED_TOTAL ||
    bySource["nebula-legacy-global"] !== EXPECTED_BY_SOURCE["nebula-legacy-global"] ||
    bySource.streamweaver !== EXPECTED_BY_SOURCE.streamweaver ||
    Object.keys(bySource).length !== 2
  ) {
    throw new Error("The new database's staging state does not match the gate's expected 5,748 (16 + 5,732); refusing to seal");
  }

  // 5. Seal the pair under the names the deploy workflow already maps.
  await sealSecret("TURSO_DATABASE_URL", newUrl);
  await sealSecret("NODE1_TURSO_AUTH_TOKEN", newToken);
  await sealSecret("NODE2_TURSO_AUTH_TOKEN", newToken);
  console.log(`setup complete: database=${DATABASE_NAME} group=${group.name} location=${group.primary ?? chosenLocation}`);
}

await main();
