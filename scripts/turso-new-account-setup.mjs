// Slice 21 foundation leg — open MT's NEW Turso account and create the
// Apollo database in it, EMPTY. Run ONLY by
// .github/workflows/turso-new-db-setup.yml.
//
// MT's orders, in his words and in order:
//   - 2026-12-28 ~22:02 CST (main chat): "TURSO_TOKEN is made whats not
//     made was the database i wanted you to use that token to open the
//     account I made and set it up I dont know what sql even means."
//   - 2026-12-28 22:47 CST (correction, asked 3 times in 3 channels):
//     the old Turso account is locked and abandoned; create a NEW
//     database in the new account and DO NOT SEED IT — start from
//     scratch. The old ledger does NOT migrate. Finished = the new
//     empty database created, wired, and answering from the live nodes.
//
// The 22:47 correction SUPERSEDES this script's earlier reading that one
// staging table (apollo_recovered_json_stage_v1, 5,748 documents) had to
// be copied from the old database because the deploy preflight demands
// it. That copy was old-account data landing in the new database under
// the name of setup; it is removed, not renamed. The preflight's staging
// check is a gate this crew wrote; it cannot be satisfied against an
// empty database, and it is reported as the named blocker in
// SLICE-21-WALKED-ROADS.md for the main seat's ruling — it is not
// satisfied by seeding. This script therefore never reads the old
// database at all: it takes no old-database input, in any step.
//
// What this does, in order:
//   1. Lists the new account's organizations and groups via the Turso
//      Platform API, using the sealed platform token MT made
//      (Actions secret TURSO_TOKEN — the account key; it is never
//      overwritten and never printed).
//   2. Creates the Apollo database ("apollo") in the account's group,
//      at the location reconciled from the account's own location list
//      (iad ordered; the platform's keys are cloud-region codes — the
//      account's list governs and the choice is printed).
//   3. Mints a database auth token for the new database (never printed).
//   4. Verifies the new database is EMPTY — a data-plane read of its
//      table list against the new database itself. Any table present
//      stops the run before anything is sealed: under MT's order an
//      unexpected table is a stop, not a cleanup job.
//   5. Seals the pair under the names the existing deploy workflow
//      already maps — TURSO_DATABASE_URL, NODE1_TURSO_AUTH_TOKEN,
//      NODE2_TURSO_AUTH_TOKEN — via the repo-admin road. No new secret
//      names are invented. Values move only inside this run; the log
//      prints names, org, group, location, and the table list only.
//
// Sealing the pair does NOT wire any node to the new account by itself:
// no node deploy may dispatch until the rebuilt sync is merged (MT's
// standing rule, 2026-12-28 ~21:28 CST — the current sync never touches
// the new account), and the first deploy after that also faces the
// preflight blocker named above. This workflow is dispatch-only and
// one-shot: a re-run reuses the existing database and re-verifies its
// emptiness before sealing anything.

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { TursoHttpAdapter } from "../packages/turso-http/index.mjs";

const execFileAsync = promisify(execFile);

const PLATFORM_API = "https://api.turso.tech/v1";
const DATABASE_NAME = "apollo";
const PREFERRED_LOCATION = "iad";
const REPO = "Mtman1987/ApolloStation";

function required(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing required environment value: ${name}`);
  return value;
}

async function platform(path, platformToken, init = {}) {
  // Every platform call is bounded: run 52453699412 hung for eight
  // minutes on one of these calls (bare fetch, no timeout) and had to
  // be cancelled blind. A call that cannot answer in 30 seconds now
  // fails with its own path named, in the run's posted output.
  let response;
  try {
    response = await fetch(`${PLATFORM_API}${path}`, {
      ...init,
      signal: AbortSignal.timeout(30_000),
      headers: {
        authorization: `Bearer ${platformToken}`,
        "content-type": "application/json",
        ...(init.headers ?? {}),
      },
    });
  } catch (error) {
    throw new Error(`Turso Platform API ${init.method ?? "GET"} ${path} did not answer: ${error instanceof Error ? error.message : String(error)}`);
  }
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`Turso Platform API ${init.method ?? "GET"} ${path} failed: HTTP ${response.status}: ${text.slice(0, 300)}`);
  }
  return text ? JSON.parse(text) : {};
}

async function sealSecret(name, value) {
  await execFileAsync("gh", ["secret", "set", name, "--repo", REPO], { input: value, timeout: 60_000 });
  console.log(`sealed: ${name}`);
}

async function main() {
  const platformToken = required("TURSO_PLATFORM_TOKEN");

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
  // account offers one, else an aws-us-east-1 code (the old database's
  // region, named in MT's order as the match target), else the account's
  // first location — the choice is printed either way. This reads only
  // the NEW account's own metadata; nothing is read from the old account.
  const locationsRaw = await platform("/locations", platformToken);
  // The platform's answer shape is its own: run 52453508004 proved the
  // /v1/locations response is neither a bare array nor an object with an
  // array under .locations — the value under .locations is an OBJECT
  // keyed by location code, and the inherited parser died on .map.
  // Normalize all three shapes (bare array, array under .locations,
  // object keyed by code) instead of assuming one.
  const locationsValue = locationsRaw?.locations ?? locationsRaw;
  const locationCodes = Array.isArray(locationsValue)
    ? locationsValue
        .map((entry) => (typeof entry === "string" ? entry : (entry?.code ?? entry?.name ?? "")))
        .filter(Boolean)
    : locationsValue && typeof locationsValue === "object"
      ? Object.keys(locationsValue)
      : [];
  console.log(`account locations: ${locationCodes.join(", ")}`);
  const chosenLocation =
    locationCodes.find((code) => code === PREFERRED_LOCATION) ??
    locationCodes.find((code) => code.endsWith("us-east-1")) ??
    locationCodes[0];
  if (!chosenLocation) throw new Error("The account lists no locations to create a group in");
  console.log(`chosen location: ${chosenLocation} (ordered: ${PREFERRED_LOCATION})`);

  const groupsRaw = await platform(`/organizations/${org}/groups`, platformToken);
  const groups = Array.isArray(groupsRaw) ? groupsRaw : groupsRaw.groups ?? [];
  if (groups.length === 0) {
    // A fresh account can have no groups at all (first runs of this
    // setup, 2026-12-29: org listed, zero groups). The account has no
    // default to follow, so create the default group at the reconciled
    // location.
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
  // Creation makes an EMPTY database — no seed, no schema, no data is
  // applied here or anywhere else in this run (MT, 2026-12-28 22:47 CST).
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

  // 4. Verify the new database is EMPTY, from the new database itself.
  // Under MT's no-seed order the expected user-table list is empty
  // (SQLite internal tables, sqlite_%, are not user data and are listed
  // apart). Anything else stops the run before sealing — the state is
  // reported, never cleaned up silently.
  const newDb = new TursoHttpAdapter({ url: newUrl, authToken: newToken });
  const tablesResult = await newDb.execute(
    "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name",
    [],
    true,
  );
  const allTables = tablesResult.rows.map((row) => String(row[0]));
  const userTables = allTables.filter((name) => !name.startsWith("sqlite_"));
  console.log(`new database tables: ${allTables.length ? allTables.join(", ") : "(none)"}`);
  if (userTables.length) {
    throw new Error(
      `The new database is NOT empty — it holds table(s): ${userTables.join(", ")}. MT ordered an empty start (2026-12-28 22:47 CST); refusing to seal. Nothing was written by this run.`,
    );
  }
  console.log("new database verified EMPTY (no user tables)");

  // 5. Seal the pair under the names the deploy workflow already maps.
  await sealSecret("TURSO_DATABASE_URL", newUrl);
  await sealSecret("NODE1_TURSO_AUTH_TOKEN", newToken);
  await sealSecret("NODE2_TURSO_AUTH_TOKEN", newToken);
  console.log(`setup complete: database=${DATABASE_NAME} group=${group.name} location=${group.primary ?? chosenLocation} tables=0 (empty, as ordered)`);
}

await main();
