// Slice 21 foundation leg — WIRE THE EXISTING NEW DATABASE TO THE NODES:
// seal a database token for "apollo" with its address under the names
// the deploy workflow already maps (TURSO_DATABASE_URL,
// NODE1_TURSO_AUTH_TOKEN, NODE2_TURSO_AUTH_TOKEN). Run ONLY by
// .github/workflows/turso-seal-apollo-pair.yml.
//
// The database already exists — proven from the account itself by the
// main seat (2026-12-28 23:52 CST): organization "mtman", database
// "apollo", hostname apollo-mtman.aws-us-east-1.turso.io, region
// aws-us-east-1, group "default", reads/writes unblocked, EMPTY (zero
// tables, zero indexes, verified by live query). Creation is DONE and
// is not this road's job: THIS SCRIPT CREATES NOTHING. It contains no
// group-creation and no database-creation call; its only platform POST
// is the database-token mint. If the database is absent, or is not the
// account-proven one, or is not empty, the run stops and reports —
// sealing is the last step and happens only after every check passes.
//
// The platform-token spend goes through the TURSO_TOKEN Actions secret
// (MT's own sealing of his new account's key) inside this run — the one
// place that value can be spent. TURSO_TOKEN itself is never
// overwritten. No token value is printed, written, or logged anywhere:
// the run prints organization, database name, hostname, region, the
// table/index lists, and secret names with their list timestamps only.
//
// Sealing does not wire a node by itself and this leg dispatches no
// deploy and no env-sync: the nodes answer against the new database at
// the first deploy after the rebuilt sync merges and MT has seen its
// behavior description (standing rule, 2026-12-28 ~21:28 CST — the
// unrebuilt sync never touches the new account).

import { TursoHttpAdapter } from "../packages/turso-http/index.mjs";

const PLATFORM_API = "https://api.turso.tech/v1";
const DATABASE_NAME = "apollo";
// The hostname the main seat proved from the account (2026-12-28
// 23:52 CST). The run reads the hostname from the account itself and
// stops if the account disagrees — an unverified address is never
// sealed.
const PROVEN_HOSTNAME = "apollo-mtman.aws-us-east-1.turso.io";
const REPO = "Mtman1987/ApolloStation";

function required(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing required environment value: ${name}`);
  return value;
}

async function platform(path, platformToken, init = {}) {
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

// Direct GitHub API call (bounded, failures name their path and
// status). The seal itself travels this road: runs 52460054406 and
// 52467009288 (2026-12-29) proved every direct-API call in this road
// answers in seconds — the second run's probe read the secrets
// public key with this very token — while the gh CLI, the one opaque
// external process, failed the seal twice (a silent 60-second stall,
// then an error its own output could not state plainly). gh is out of
// this road entirely; the seal is a sealed-box encryption plus a PUT,
// both of which name their own failures here.
async function githubApi(path, token, init = {}) {
  const method = init.method ?? "GET";
  let response;
  try {
    response = await fetch(`https://api.github.com${path}`, {
      ...init,
      signal: AbortSignal.timeout(30_000),
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        ...(init.body ? { "content-type": "application/json" } : {}),
        ...(init.headers ?? {}),
      },
    });
  } catch (error) {
    throw new Error(`GitHub API ${method} ${path} did not answer: ${error instanceof Error ? error.message : String(error)}`);
  }
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`GitHub API ${method} ${path} failed: HTTP ${response.status}: ${text.slice(0, 300)}`);
  }
  return text ? JSON.parse(text) : {};
}

// Seal one value under one existing-or-mapped name, the way the
// GitHub API requires: libsodium sealed-box encryption against the
// repository public key, then a PUT carrying the ciphertext and the
// key id. The plaintext exists only in this process's memory; the
// ciphertext is what travels and it is never printed either.
async function sealViaApi(name, value, sodium, publicKey, adminToken) {
  const keyBytes = sodium.from_base64(publicKey.key, sodium.base64_variants.ORIGINAL);
  const sealed = sodium.crypto_box_seal(sodium.from_string(value), keyBytes);
  const encryptedValue = sodium.to_base64(sealed, sodium.base64_variants.ORIGINAL);
  await githubApi(`/repos/${REPO}/actions/secrets/${name}`, adminToken, {
    method: "PUT",
    body: JSON.stringify({ encrypted_value: encryptedValue, key_id: publicKey.key_id }),
  });
  console.log(`sealed: ${name}`);
}

async function main() {
  const platformToken = required("TURSO_PLATFORM_TOKEN");

  // 1. The account and the EXISTING database. No creation of anything.
  const orgs = await platform("/organizations", platformToken);
  if (!Array.isArray(orgs) || orgs.length === 0) throw new Error("The new account lists no organizations");
  const org = orgs[0].slug;
  console.log(`organization: ${org} (${orgs.length} listed)`);

  const databasesRaw = await platform(`/organizations/${org}/databases`, platformToken);
  const databases = Array.isArray(databasesRaw) ? databasesRaw : databasesRaw.databases ?? [];
  const database = databases.find((candidate) => candidate.Name === DATABASE_NAME || candidate.name === DATABASE_NAME);
  if (!database) {
    throw new Error(`Database "${DATABASE_NAME}" does not exist in organization ${org}. Creation is not this road's job (it is done, from the account's side); stopping before any sealing.`);
  }
  const hostname = database.Hostname ?? database.hostname;
  const group = database.group ?? database.Group ?? "unknown";
  console.log(`database found: ${DATABASE_NAME} hostname=${hostname} group=${group} block_reads=${database.block_reads ?? database.BlockReads ?? "unknown"} block_writes=${database.block_writes ?? database.BlockWrites ?? "unknown"}`);
  if (hostname !== PROVEN_HOSTNAME) {
    throw new Error(`The account reports hostname ${hostname}, not the account-proven ${PROVEN_HOSTNAME}. Refusing to seal an unverified address.`);
  }
  const url = `libsql://${hostname}`;

  // 2. Mint a database token (the only platform POST; value never printed).
  const minted = await platform(`/organizations/${org}/databases/${DATABASE_NAME}/auth/tokens`, platformToken, {
    method: "POST",
    body: JSON.stringify({}),
  });
  const dbToken = minted.jwt;
  if (!dbToken) throw new Error("The platform API did not return a database token");
  console.log("database token minted (value not printed)");

  // 3. Verify the database is EMPTY, from the database itself, with the
  // freshly minted token — the same read the nodes' pair will make.
  // Zero user tables and zero user indexes is the account-proven state;
  // anything else stops the run before sealing.
  const db = new TursoHttpAdapter({ url, authToken: dbToken });
  const objects = await db.execute(
    "SELECT type, name FROM sqlite_master WHERE type IN ('table','index') ORDER BY type, name",
    [],
    true,
  );
  const userObjects = objects.rows
    .map((row) => ({ type: String(row[0]), name: String(row[1]) }))
    .filter((entry) => !entry.name.startsWith("sqlite_"));
  console.log(`new database objects: ${userObjects.length ? userObjects.map((e) => `${e.type}:${e.name}`).join(", ") : "(none)"}`);
  if (userObjects.length) {
    throw new Error(`The new database is NOT empty — it holds: ${userObjects.map((e) => `${e.type}:${e.name}`).join(", ")}. MT ordered an empty start; refusing to seal. Nothing was written by this run.`);
  }
  console.log("new database verified EMPTY (zero user tables, zero user indexes)");

  // 3.5 Probe the GitHub secrets API road directly (bounded, with the
  // admin token the seals will spend) before any seal depends on it:
  // if this road is broken it names itself here, in seconds, instead
  // of inside an opaque subprocess.
  const adminToken = required("GH_TOKEN");
  const publicKey = await githubApi(`/repos/${REPO}/actions/secrets/public-key`, adminToken);
  if (!publicKey.key_id) throw new Error("The GitHub secrets public-key probe returned no key_id; refusing to seal against an unproven road.");
  console.log(`github secrets road probed: public-key endpoint answered (key_id ${publicKey.key_id})`);

  // 4. Seal the pair under the names the deploy workflow already
  // maps, via the direct API (the workflow installs libsodium-wrappers
  // into scripts/node_modules on the runner; it is never committed).
  // Loaded through its CJS entry on purpose: run 52467688179 proved
  // the package's published ESM entry imports a sibling libsodium.mjs
  // that the published dist does not materialize (ERR_MODULE_NOT_FOUND)
  // — the CJS entry is the package's stable road.
  const { createRequire } = await import("node:module");
  const require = createRequire(import.meta.url);
  const sodium = require("libsodium-wrappers");
  await sodium.ready;
  await sealViaApi("TURSO_DATABASE_URL", url, sodium, publicKey, adminToken);
  await sealViaApi("NODE1_TURSO_AUTH_TOKEN", dbToken, sodium, publicKey, adminToken);
  await sealViaApi("NODE2_TURSO_AUTH_TOKEN", dbToken, sodium, publicKey, adminToken);

  // 5. Read the sealing back by name and timestamp only — including
  // TURSO_TOKEN, whose timestamp must be unchanged (it was spent, not
  // overwritten).
  const list = await githubApi(`/repos/${REPO}/actions/secrets?per_page=100`, adminToken);
  for (const secret of list.secrets ?? []) {
    if (["TURSO_DATABASE_URL", "NODE1_TURSO_AUTH_TOKEN", "NODE2_TURSO_AUTH_TOKEN", "TURSO_TOKEN"].includes(secret.name)) {
      console.log(`secret list: ${secret.name} created=${secret.created_at} updated=${secret.updated_at}`);
    }
  }
  console.log(`wiring complete: database=${DATABASE_NAME} hostname=${hostname} empty=true sealed=TURSO_DATABASE_URL,NODE1_TURSO_AUTH_TOKEN,NODE2_TURSO_AUTH_TOKEN`);
}

await main();
