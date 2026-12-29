import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { scryptSync } from "node:crypto";
import { SqliteAuthorityStore } from "../packages/authority-sqlite/dist/index.js";
import { SqlitePlatformDataStore } from "../packages/platform-data-sqlite/dist/index.js";
import { SqliteAccountSetupStore } from "../packages/account-recovery-core/dist/index.js";
import { PlatformDataService } from "../packages/platform-data-core/dist/index.js";
import { AuthService } from "../packages/auth-core/dist/index.js";
import { hydrateSpmtFromTurso } from "../apps/spmt-service/dist/turso-hydrate.js";
import { prepareTursoSyncTracking, resolveSpmtTursoAuthToken, syncSpmtToTurso } from "../apps/spmt-service/dist/turso-sync.js";

// Minimal in-memory stand-in for the Turso HTTP (Hrana) endpoint: it stores
// the statements the write-back sends and answers the hydrate's reads, so the
// test proves the full local -> Turso -> local round trip with no network.
function createFakeTurso() {
  const tables = new Map();
  const decode = (v) => !v || v.type === "null" ? null
    : v.type === "integer" ? Number(v.value)
    : v.type === "float" ? v.value
    : v.type === "text" ? v.value
    : Buffer.from(v.base64, "base64");
  const encode = (v) => v === null || v === undefined ? { type: "null" }
    : typeof v === "string" ? { type: "text", value: v }
    : typeof v === "bigint" ? { type: "integer", value: v.toString() }
    : typeof v === "number" ? (Number.isInteger(v) ? { type: "integer", value: String(v) } : { type: "float", value: v })
    : { type: "blob", base64: Buffer.from(v).toString("base64") };
  const ok = (cols, rows, affected = 0) => ({ type: "ok", response: { type: "execute", result: { cols: cols.map((name) => ({ name })), rows, affected_row_count: affected, last_insert_rowid: null } } });
  const splitTopLevel = (text) => {
    const parts = []; let depth = 0, start = 0;
    for (let i = 0; i < text.length; i++) {
      if (text[i] === "(") depth++;
      else if (text[i] === ")") depth--;
      else if (text[i] === "," && depth === 0) { parts.push(text.slice(start, i)); start = i + 1; }
    }
    parts.push(text.slice(start));
    return parts;
  };
  function execute(stmt) {
    const sql = stmt.sql.trim();
    const args = (stmt.args ?? []).map(decode);
    let m;
    if ((m = sql.match(/^CREATE TABLE IF NOT EXISTS "([^"]+)" \(([\s\S]+)\)$/))) {
      if (!tables.has(m[1])) {
        const columns = []; let pkCount = 1;
        for (const def of splitTopLevel(m[2])) {
          const column = def.trim().match(/^"([^"]+)"/);
          if (column) columns.push(column[1]);
          const pk = def.match(/PRIMARY KEY \(([^)]+)\)/i);
          if (pk) pkCount = pk[1].split(",").length;
        }
        tables.set(m[1], { columns, pkCount, rows: new Map() });
      }
      return ok([], []);
    }
    if ((m = sql.match(/^INSERT OR REPLACE INTO "([^"]+)" \(([^)]+)\) VALUES ([\s\S]+)$/))) {
      const table = tables.get(m[1]);
      if (!table) throw new Error(`no such table: ${m[1]}`);
      const cols = m[2].split(",").map((s) => s.trim().replaceAll('"', ""));
      const groups = (m[3].match(/\([^)]*\)/g) ?? []).length;
      for (let g = 0; g < groups; g++) {
        const row = new Map(cols.map((c, i) => [c, args[g * cols.length + i]]));
        table.rows.set(JSON.stringify(cols.slice(0, table.pkCount).map((c) => row.get(c))), row);
      }
      return ok([], [], groups);
    }
    if (/^SELECT 1 FROM sqlite_master/.test(sql)) return ok(["1"], tables.has(args[0]) ? [[encode(1)]] : []);
    if ((m = sql.match(/^PRAGMA table_info\("([^"]+)"\)$/))) {
      const table = tables.get(m[1]);
      return ok(["cid", "name", "type", "notnull", "dflt_value", "pk"], table ? table.columns.map((name, i) => [encode(i), encode(name), encode("TEXT"), encode(0), { type: "null" }, encode(i < table.pkCount ? 1 : 0)]) : []);
    }
    if ((m = sql.match(/^SELECT "([^"]+)" FROM "([^"]+)" WHERE "([^"]+)" IN \(([^)]+)\)$/))) {
      const table = tables.get(m[2]);
      if (!table) throw new Error(`no such table: ${m[2]}`);
      const column = m[3];
      const values = new Set(args.map(String));
      const rows = [...table.rows.values()].filter(row => values.has(String(row.get(column))));
      return ok([m[1]], rows.map(row => [encode(row.get(m[1]) ?? null)]));
    }
    if ((m = sql.match(/^SELECT COUNT\(\*\) FROM "([^"]+)"$/))) {
      const table = tables.get(m[1]);
      if (!table) throw new Error(`no such table: ${m[1]}`);
      return ok(["count"], [[encode(table.rows.size)]]);
    }
    if ((m = sql.match(/^SELECT MIN\(rowid\), MAX\(rowid\), COUNT\(\*\) FROM "([^"]+)"$/))) {
      const table = tables.get(m[1]);
      if (!table) throw new Error(`no such table: ${m[1]}`);
      const count = table.rows.size;
      return ok(["min", "max", "count"], count === 0 ? [[{ type: "null" }, { type: "null" }, encode(0)]] : [[encode(1), encode(count), encode(count)]]);
    }
    if ((m = sql.match(/^SELECT ([\s\S]+?) FROM "([^"]+)" WHERE "([^"]+)" IN \((\?(?:,\s*\?)*)\)$/))) {
      const table = tables.get(m[2]);
      if (!table) throw new Error(`no such table: ${m[2]}`);
      const column = m[3];
      const cols = m[1].split(",").map((c) => c.trim().replaceAll('"', ""));
      const selected = new Set(args.map((value) => String(value)));
      const rows = [...table.rows.values()]
        .filter((row) => selected.has(String(row.get(column) ?? "")))
        .map((row) => cols.map((c) => encode(row.get(c) ?? null)));
      return ok(cols, rows);
    }
    if ((m = sql.match(/^SELECT ([\s\S]+?) FROM "([^"]+)" WHERE ((?:"[^"]+" = \?)(?: AND "[^"]+" = \?)*)$/))) {
      const table = tables.get(m[2]);
      if (!table) throw new Error(`no such table: ${m[2]}`);
      const cols = m[1].split(",").map((c) => c.trim().replaceAll('"', ""));
      const whereCols = [...m[3].matchAll(/"([^"]+)" = \?/g)].map((w) => w[1]);
      const rows = [...table.rows.values()]
        .filter((row) => whereCols.every((c, i) => String(row.get(c) ?? "") === String(args[i] ?? "")))
        .map((row) => cols.map((c) => encode(row.get(c) ?? null)));
      return ok(cols, rows);
    }
    if ((m = sql.match(/^SELECT ([\s\S]+?) FROM "([^"]+)"(?: WHERE rowid > \?(?: AND rowid <= \?)?)?(?: ORDER BY rowid LIMIT (\d+)(?: OFFSET (\d+))?)?$/))) {
      const table = tables.get(m[2]);
      if (!table) throw new Error(`no such table: ${m[2]}`);
      const cols = m[1].split(",").map((s) => s.trim().replaceAll('"', ""));
      // Synthetic rowids follow insertion order, like the real tables.
      let rows = [...table.rows.values()].map((row, i) => ({ row, rowid: i + 1 }));
      if (sql.includes("WHERE rowid >")) rows = rows.filter((entry) => entry.rowid > Number(args[0]));
      if (sql.includes("AND rowid <=")) rows = rows.filter((entry) => entry.rowid <= Number(args[1]));
      if (m[3] !== undefined) rows = rows.slice(Number(m[4] ?? 0), Number(m[4] ?? 0) + Number(m[3]));
      return ok(cols, rows.map(({ row, rowid }) => cols.map((c) => encode(c === "rowid" ? rowid : row.get(c) ?? null))));
    }
    throw new Error(`fake turso: unsupported SQL: ${sql.slice(0, 120)}`);
  }
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body);
    const results = body.requests.map((request) => request.type === "close" ? { type: "ok", response: { type: "close" } } : execute(request.stmt));
    return new Response(JSON.stringify({ baton: null, base_url: null, results }), { status: 200, headers: { "content-type": "application/json" } });
  };
  return { fetchImpl, tables };
}

const NOW = "2026-11-25T12:00:00.000Z";

test("the existing shared Turso writer takes precedence over the Node 1 fallback", () => {
  assert.equal(resolveSpmtTursoAuthToken({
    NODE1_TURSO_AUTH_TOKEN: "node1-proven-writer-token",
    TURSO_AUTH_TOKEN: "legacy-shared-fallback-token",
  }), "legacy-shared-fallback-token");
  assert.equal(resolveSpmtTursoAuthToken({
    TURSO_AUTH_TOKEN: "legacy-shared-fallback-token",
  }), "legacy-shared-fallback-token");
  assert.equal(resolveSpmtTursoAuthToken({}), undefined);
});

test("spmt identity state survives a local wipe through the Turso write-back and hydrate", async () => {
  const root = mkdtempSync(join(tmpdir(), "spmt-turso-roundtrip-"));
  const databasePath = join(root, "apollo.sqlite");
  const fake = createFakeTurso();
  // The production spmt_users table was created by the seed import with the
  // recovered export's shape (keyed by user_id, not id). Pre-create that
  // legacy shape so the test proves the write-back adapts to it.
  fake.tables.set("spmt_users", { columns: ["user_id", "body"], pkCount: 1, rows: new Map() });
  const previousUrl = process.env.TURSO_DATABASE_URL, previousToken = process.env.TURSO_AUTH_TOKEN;
  process.env.TURSO_DATABASE_URL = "libsql://fake.turso.local";
  process.env.TURSO_AUTH_TOKEN = "test-token";
  let authority, platform, authority2, platform2;
  try {
    authority = new SqliteAuthorityStore(databasePath);
    platform = new SqlitePlatformDataStore(databasePath);
    prepareTursoSyncTracking({ databasePath });
    authority.putUser({ id: "user_probe", createdAt: NOW });
    authority.putTenant({ id: "tenant_probe", ownerUserId: "user_probe", status: "active", name: "Probe tenant", createdAt: NOW, updatedAt: NOW });
    authority.putWorkspace({ tenantId: "tenant_probe", revision: 7, appearance: { theme: "dark" }, dockSlots: ["app-a", null, "app-c"], ttsSubscriptionIds: ["sub-1"], appThemes: { chat: "midnight" }, updatedAt: NOW });
    authority.putProviderLink({ provider: "discord", providerUserId: "discord-1", userId: "user_probe", linkedAt: NOW });
    platform.putUserProfile({ userId: "user_probe", username: "probeuser", displayName: "Probe User", tenantIds: ["tenant_probe"], createdAt: NOW, updatedAt: NOW });
    platform.putUserCredential("user_probe", "salt123", "hash456");
    authority.appendXp({ id: "xp_probe", tenantId: "tenant_probe", userId: "user_probe", delta: 42, sourceAppId: "spmt", reason: "roundtrip test", idempotencyKey: "xp_probe_key", createdAt: NOW });
    const auth = new AuthService({ store: authority });
    const issued = auth.issueHumanSession({ userId: "user_probe", scopes: ["profile:read"], tenantIds: ["tenant_probe"] });
    assert.ok(issued.accessToken && issued.refreshToken);

    const syncReport = await syncSpmtToTurso({ databasePath, fetchImpl: fake.fetchImpl });
    assert.equal(syncReport.enabled, true);
    for (const [table, stats] of Object.entries(syncReport.tables)) assert.equal(stats.error, undefined, `${table}: ${stats.error}`);
    assert.equal(syncReport.tables.spmt_users.written, 1);
    assert.equal(syncReport.tables.spmt_user_credentials.written, 1);
    assert.equal(syncReport.tables.spmt_access_sessions.written, 1);
    assert.equal(syncReport.tables.spmt_refresh_tokens.written, 1);
    assert.equal(syncReport.tables.spmt_workspace_profiles.written, 1);

    // Simulate the Hostless redeploy: the local database file is wiped.
    authority.close(); platform.close(); authority = platform = undefined;
    rmSync(databasePath, { force: true });
    rmSync(`${databasePath}-wal`, { force: true });
    rmSync(`${databasePath}-shm`, { force: true });

    authority2 = new SqliteAuthorityStore(databasePath);
    platform2 = new SqlitePlatformDataStore(databasePath);
    assert.equal(authority2.getUser("user_probe"), undefined, "fresh store starts empty");

    const hydrateReport = await hydrateSpmtFromTurso({ authority: authority2, platform: platform2, fetchImpl: fake.fetchImpl });
    // The XP ledger now fills in the background; settle it before asserting.
    await hydrateReport.xpFill;
    assert.equal(hydrateReport.enabled, true);
    for (const [table, stats] of Object.entries(hydrateReport.tables)) assert.equal(stats.error, undefined, `${table}: ${stats.error}`);

    assert.deepEqual(authority2.getUser("user_probe"), { id: "user_probe", createdAt: NOW });
    assert.equal(authority2.getTenant("tenant_probe")?.ownerUserId, "user_probe");
    const workspace = authority2.getWorkspace("tenant_probe");
    assert.equal(workspace?.revision, 7);
    assert.deepEqual(workspace?.dockSlots, ["app-a", null, "app-c"], "workspace restores losslessly, dock slots included");
    assert.equal(workspace?.appearance.theme, "dark");
    assert.equal(authority2.getProviderLink("discord", "discord-1")?.userId, "user_probe");
    assert.equal(platform2.getUserProfile("user_probe")?.username, "probeuser");
    assert.deepEqual(platform2.getUserCredential("user_probe"), { salt: "salt123", hash: "hash456" });
    assert.equal(authority2.listXp("tenant_probe", "user_probe").length, 1);

    const auth2 = new AuthService({ store: authority2 });
    const principal = auth2.authenticateAccessToken(issued.accessToken);
    assert.equal(principal?.actorId, "user_probe", "pre-wipe access token still authenticates after the restart");
    const rotated = auth2.rotateHumanRefresh(issued.refreshToken);
    assert.ok(rotated.accessToken, "pre-wipe refresh token still rotates after the restart");
  } finally {
    authority?.close(); platform?.close(); authority2?.close(); platform2?.close();
    if (previousUrl === undefined) delete process.env.TURSO_DATABASE_URL; else process.env.TURSO_DATABASE_URL = previousUrl;
    if (previousToken === undefined) delete process.env.TURSO_AUTH_TOKEN; else process.env.TURSO_AUTH_TOKEN = previousToken;
    rmSync(root, { recursive: true, force: true });
  }
});

test("hydrate preserves XP eventType and metadata so the sync round trip stays lossless", async () => {
  const root = mkdtempSync(join(tmpdir(), "spmt-turso-xp-meta-"));
  const databasePath = join(root, "apollo.sqlite");
  const fake = createFakeTurso();
  // A mirrored XP row whose body carries the optional facets (seed-era
  // events keep their Discord server/channel context only in metadata).
  const body = JSON.stringify({
    id: "xp_meta", tenantId: "tenant_meta", userId: "user_meta", delta: 10,
    sourceAppId: "discord-stream-hub", reason: "dsh-twitch-message",
    idempotencyKey: "xp_meta_key", createdAt: NOW,
    eventType: "dsh-twitch-message",
    metadata: { schemaVersion: 1, serverId: "server-1", channel: "general" },
  });
  fake.tables.set("spmt_xp_ledger", {
    columns: ["id", "tenant_id", "user_id", "idempotency_key", "delta", "body"],
    pkCount: 1,
    rows: new Map([[JSON.stringify(["xp_meta"]), new Map([
      ["id", "xp_meta"], ["tenant_id", "tenant_meta"], ["user_id", "user_meta"],
      ["idempotency_key", "xp_meta_key"], ["delta", 10], ["body", body],
    ])]]),
  });
  const previousUrl = process.env.TURSO_DATABASE_URL, previousToken = process.env.TURSO_AUTH_TOKEN;
  process.env.TURSO_DATABASE_URL = "libsql://fake-turso.invalid";
  process.env.TURSO_AUTH_TOKEN = "fake-token";
  let authority, platform;
  try {
    authority = new SqliteAuthorityStore(databasePath);
    platform = new SqlitePlatformDataStore(databasePath);
    const hydrateReport = await hydrateSpmtFromTurso({ authority, platform, fetchImpl: fake.fetchImpl });
    await hydrateReport.xpFill;
    assert.equal(hydrateReport.tables.spmt_xp_ledger.inserted, 1);
    prepareTursoSyncTracking({ databasePath });
    const syncReport = await syncSpmtToTurso({ databasePath, fetchImpl: fake.fetchImpl });
    assert.equal(syncReport.tables.spmt_xp_ledger.written, 0, "hydrated XP rows are not rewritten to Turso");
    const events = authority.listXp("tenant_meta", "user_meta");
    assert.equal(events.length, 1);
    assert.equal(events[0].eventType, "dsh-twitch-message");
    assert.deepEqual(events[0].metadata, { schemaVersion: 1, serverId: "server-1", channel: "general" });

    // The remote row remains unchanged; immutable hydrated XP is not re-written.
    const mirrored = JSON.parse(fake.tables.get("spmt_xp_ledger").rows.get(JSON.stringify(["xp_meta"])).get("body"));
    assert.equal(mirrored.eventType, "dsh-twitch-message");
    assert.deepEqual(mirrored.metadata, { schemaVersion: 1, serverId: "server-1", channel: "general" });
  } finally {
    authority?.close(); platform?.close();
    if (previousUrl === undefined) delete process.env.TURSO_DATABASE_URL; else process.env.TURSO_DATABASE_URL = previousUrl;
    if (previousToken === undefined) delete process.env.TURSO_AUTH_TOKEN; else process.env.TURSO_AUTH_TOKEN = previousToken;
    rmSync(root, { recursive: true, force: true });
  }
});

test("turso sync pages large local tables instead of materializing them", async () => {
  const root = mkdtempSync(join(tmpdir(), "spmt-turso-paging-"));
  const databasePath = join(root, "apollo.sqlite");
  const fake = createFakeTurso();
  const previousUrl = process.env.TURSO_DATABASE_URL, previousToken = process.env.TURSO_AUTH_TOKEN;
  process.env.TURSO_DATABASE_URL = "libsql://fake-turso.invalid";
  process.env.TURSO_AUTH_TOKEN = "fake-token";
  let authority, platform;
  try {
    authority = new SqliteAuthorityStore(databasePath);
    platform = new SqlitePlatformDataStore(databasePath);
    prepareTursoSyncTracking({ databasePath });
    authority.putUser({ id: "user_bulk", createdAt: NOW });
    // More than two 2000-row pages: the promoted seed-era XP ledger is
    // ~180k rows, and the sync must stream it in bounded pages.
    const TOTAL = 4500;
    for (let i = 0; i < TOTAL; i++) {
      authority.appendXp({ id: `xp_bulk_${i}`, tenantId: "tenant_bulk", userId: "user_bulk", delta: 1, sourceAppId: "spmt", reason: "bulk", idempotencyKey: `xp_bulk_key_${i}`, createdAt: NOW });
    }
    // Lean cap (2026-12-16): each sync cycle drains at most 500 dirty rows
    // so a fresh boot cannot heap-OOM spmt-service; repeated cycles drain
    // the whole table in bounded pages.
    let writtenTotal = 0;
    for (let cycle = 0; cycle < 20; cycle++) {
      const syncReport = await syncSpmtToTurso({ databasePath, fetchImpl: fake.fetchImpl });
      assert.equal(syncReport.tables.spmt_xp_ledger.error, undefined);
      assert.ok(syncReport.tables.spmt_xp_ledger.local <= 500, "each cycle loads a bounded dirty page");
      assert.ok(syncReport.tables.spmt_xp_ledger.written <= 500);
      writtenTotal += syncReport.tables.spmt_xp_ledger.written;
      if (syncReport.tables.spmt_xp_ledger.pending === 0) break;
    }
    assert.equal(writtenTotal, TOTAL);
    assert.equal(fake.tables.get("spmt_xp_ledger").rows.size, TOTAL);
  } finally {
    authority?.close(); platform?.close();
    if (previousUrl === undefined) delete process.env.TURSO_DATABASE_URL; else process.env.TURSO_DATABASE_URL = previousUrl;
    if (previousToken === undefined) delete process.env.TURSO_AUTH_TOKEN; else process.env.TURSO_AUTH_TOKEN = previousToken;
    rmSync(root, { recursive: true, force: true });
  }
});

test("turso hydrate pages large remote tables instead of fetching them whole", async () => {
  const root = mkdtempSync(join(tmpdir(), "spmt-turso-hydrate-paging-"));
  const databasePath = join(root, "apollo.sqlite");
  const fake = createFakeTurso();
  // More than two 2000-row pages: the promoted seed-era XP ledger is ~182k
  // rows in one remote table, and the boot hydrate used to fetch it in a
  // single ~110 MB response before the service ever listened.
  const TOTAL = 4500;
  const rows = new Map();
  for (let i = 0; i < TOTAL; i++) {
    const body = JSON.stringify({
      id: `xp_page_${i}`, tenantId: "tenant_bulk", userId: "user_bulk", delta: 1,
      sourceAppId: "spmt", reason: "bulk", idempotencyKey: `xp_page_key_${i}`, createdAt: NOW,
    });
    rows.set(JSON.stringify([`xp_page_${i}`]), new Map([
      ["id", `xp_page_${i}`], ["tenant_id", "tenant_bulk"], ["user_id", "user_bulk"],
      ["idempotency_key", `xp_page_key_${i}`], ["delta", 1], ["body", body],
    ]));
  }
  fake.tables.set("spmt_xp_ledger", {
    columns: ["id", "tenant_id", "user_id", "idempotency_key", "delta", "body"],
    pkCount: 1, rows,
  });
  const previousUrl = process.env.TURSO_DATABASE_URL, previousToken = process.env.TURSO_AUTH_TOKEN;
  process.env.TURSO_DATABASE_URL = "libsql://fake-turso.invalid";
  process.env.TURSO_AUTH_TOKEN = "fake-token";
  let authority, platform;
  try {
    authority = new SqliteAuthorityStore(databasePath);
    platform = new SqlitePlatformDataStore(databasePath);
    const hydrateReport = await hydrateSpmtFromTurso({ authority, platform, fetchImpl: fake.fetchImpl, pageSize: 2000 });
    assert.equal(hydrateReport.tables.spmt_xp_ledger.remote, TOTAL);
    assert.equal(hydrateReport.tables.spmt_xp_ledger.inserted, TOTAL);
    const events = authority.listXp("tenant_bulk", "user_bulk");
    assert.equal(events.length, TOTAL);
    assert.equal(events[TOTAL - 1].id, `xp_page_${TOTAL - 1}`);
  } finally {
    authority?.close(); platform?.close();
    if (previousUrl === undefined) delete process.env.TURSO_DATABASE_URL; else process.env.TURSO_DATABASE_URL = previousUrl;
    if (previousToken === undefined) delete process.env.TURSO_AUTH_TOKEN; else process.env.TURSO_AUTH_TOKEN = previousToken;
    rmSync(root, { recursive: true, force: true });
  }
});

test("turso hydrate retries a failed page fetch instead of aborting the boot", async () => {
  const root = mkdtempSync(join(tmpdir(), "spmt-turso-hydrate-retry-"));
  const databasePath = join(root, "apollo.sqlite");
  const fake = createFakeTurso();
  // Two boots of the promoted ledger died with "[spmt] turso hydrate failed:
  // fetch failed" after fetching most of the table: one stale keep-alive
  // connection aborting a single page must not abort the whole hydrate.
  const TOTAL = 4500;
  const rows = new Map();
  for (let i = 0; i < TOTAL; i++) {
    const body = JSON.stringify({
      id: `xp_retry_${i}`, tenantId: "tenant_bulk", userId: "user_bulk", delta: 1,
      sourceAppId: "spmt", reason: "bulk", idempotencyKey: `xp_retry_key_${i}`, createdAt: NOW,
    });
    rows.set(JSON.stringify([`xp_retry_${i}`]), new Map([
      ["id", `xp_retry_${i}`], ["tenant_id", "tenant_bulk"], ["user_id", "user_bulk"],
      ["idempotency_key", `xp_retry_key_${i}`], ["delta", 1], ["body", body],
    ]));
  }
  fake.tables.set("spmt_xp_ledger", {
    columns: ["id", "tenant_id", "user_id", "idempotency_key", "delta", "body"],
    pkCount: 1, rows,
  });
  let failedPageAttempts = 0;
  const flakyFetch = async (url, init) => {
    const stmt = JSON.parse(init.body).requests?.[0]?.stmt;
    const sql = stmt?.sql ?? "";
    // The second page is the first cursor fetch (rowid > 2000 at pageSize 2000).
    if (sql.includes("WHERE rowid >") && stmt?.args?.[0]?.value === "2000" && failedPageAttempts < 2) {
      failedPageAttempts++;
      throw new TypeError("fetch failed");
    }
    return fake.fetchImpl(url, init);
  };
  const previousUrl = process.env.TURSO_DATABASE_URL, previousToken = process.env.TURSO_AUTH_TOKEN;
  process.env.TURSO_DATABASE_URL = "libsql://fake-turso.invalid";
  process.env.TURSO_AUTH_TOKEN = "fake-token";
  let authority, platform;
  try {
    authority = new SqliteAuthorityStore(databasePath);
    platform = new SqlitePlatformDataStore(databasePath);
    const hydrateReport = await hydrateSpmtFromTurso({ authority, platform, fetchImpl: flakyFetch, pageSize: 2000 });
    // Install incremental tracking after hydration so imported rows are not re-marked dirty.
    prepareTursoSyncTracking({ databasePath });
    assert.equal(failedPageAttempts, 2, "the middle page's fetch fails twice before succeeding");
    assert.equal(hydrateReport.tables.spmt_xp_ledger.remote, TOTAL);
    assert.equal(hydrateReport.tables.spmt_xp_ledger.inserted, TOTAL);
    assert.equal(authority.listXp("tenant_bulk", "user_bulk").length, TOTAL);
    // Reconcile drains in bounded 500-row cycles (lean cap); hydrated rows
    // are identical remotely, so no cycle ever writes them back.
    for (let cycle = 0; cycle < 20; cycle++) {
      const syncReport = await syncSpmtToTurso({ databasePath, fetchImpl: fake.fetchImpl });
      assert.equal(syncReport.tables.spmt_xp_ledger.error, undefined);
      assert.equal(syncReport.tables.spmt_xp_ledger.written, 0, "background-hydrated XP rows are already durable remotely");
      if (syncReport.tables.spmt_xp_ledger.pending === 0) break;
      assert.ok(cycle < 19, "reconcile must drain to zero pending");
    }
  } finally {
    authority?.close(); platform?.close();
    if (previousUrl === undefined) delete process.env.TURSO_DATABASE_URL; else process.env.TURSO_DATABASE_URL = previousUrl;
    if (previousToken === undefined) delete process.env.TURSO_AUTH_TOKEN; else process.env.TURSO_AUTH_TOKEN = previousToken;
    rmSync(root, { recursive: true, force: true });
  }
});

test("turso hydrate defers the XP ledger to a background fill by default", async () => {
  const root = mkdtempSync(join(tmpdir(), "spmt-turso-hydrate-lazy-"));
  const databasePath = join(root, "apollo.sqlite");
  const fake = createFakeTurso();
  // 26,000 rows: above the 5,000-row page size. The default (no explicit
  // pageSize) hydrate must NOT page the ledger inline — the boot pass that
  // listen() waits on kept losing to Hostless's ~15-minute retirement of
  // unready containers. Instead the boot pass records the ledger as
  // deferred (with its probed size) and the sequential keyset scan fills
  // it in the background; the fill has no fuse because by then the
  // container is already the live one.
  const TOTAL = 26000;
  const rows = new Map();
  for (let i = 0; i < TOTAL; i++) {
    const body = JSON.stringify({
      id: `xp_lazy_${i}`, tenantId: "tenant_bulk", userId: "user_bulk", delta: 1,
      sourceAppId: "spmt", reason: "bulk", idempotencyKey: `xp_lazy_key_${i}`, createdAt: NOW,
    });
    rows.set(JSON.stringify([`xp_lazy_${i}`]), new Map([
      ["id", `xp_lazy_${i}`], ["tenant_id", "tenant_bulk"], ["user_id", "user_bulk"],
      ["idempotency_key", `xp_lazy_key_${i}`], ["delta", 1], ["body", body],
    ]));
  }
  fake.tables.set("spmt_xp_ledger", {
    columns: ["id", "tenant_id", "user_id", "idempotency_key", "delta", "body"],
    pkCount: 1, rows,
  });
  const laneQueries = [];
  let spanProbes = 0;
  const slowLedgerFetch = async (url, init) => {
    const stmt = JSON.parse(init.body).requests?.[0]?.stmt;
    const sql = stmt?.sql ?? "";
    if (sql.startsWith("SELECT MIN(rowid)")) spanProbes++;
    if (sql.includes("AND rowid <=")) laneQueries.push(sql);
    // Slow only the ledger page fetches: at hydrate return the background
    // fill cannot have landed its first page yet, which is what makes the
    // "the boot pass did not wait for the ledger" assertion deterministic.
    if (sql.includes('FROM "spmt_xp_ledger"') && sql.includes("ORDER BY rowid")) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return fake.fetchImpl(url, init);
  };
  const previousUrl = process.env.TURSO_DATABASE_URL, previousToken = process.env.TURSO_AUTH_TOKEN;
  process.env.TURSO_DATABASE_URL = "libsql://fake-turso.invalid";
  process.env.TURSO_AUTH_TOKEN = "fake-token";
  let authority, platform;
  try {
    authority = new SqliteAuthorityStore(databasePath);
    platform = new SqlitePlatformDataStore(databasePath);
    const hydrateReport = await hydrateSpmtFromTurso({ authority, platform, fetchImpl: slowLedgerFetch });
    // The service installs triggers after the initial hydrate returns while
    // the large XP ledger continues filling in the background.
    prepareTursoSyncTracking({ databasePath });
    const atReturn = hydrateReport.tables.spmt_xp_ledger;
    assert.equal(atReturn.deferred, true, "the boot pass defers the ledger instead of paging it inline");
    assert.equal(atReturn.remote, TOTAL, "the boot pass probes the ledger size for the report");
    assert.equal(authority.listXp("tenant_bulk", "user_bulk").length, 0, "no ledger rows are local yet when the boot pass returns");
    assert.equal(spanProbes, 0, "the retired parallel rowid-span probe is gone");
    assert.equal(laneQueries.length, 0, "the background fill pages sequentially, not in rowid-range lanes");
    await hydrateReport.xpFill;
    const settled = hydrateReport.tables.spmt_xp_ledger;
    assert.equal(settled.deferred, false);
    assert.equal(settled.error, undefined);
    assert.equal(settled.remote, TOTAL);
    assert.equal(settled.inserted, TOTAL);
    assert.equal(settled.skipped, 0);
    const events = authority.listXp("tenant_bulk", "user_bulk");
    assert.equal(events.length, TOTAL);
    assert.equal(new Set(events.map((event) => event.id)).size, TOTAL, "every row lands exactly once");

    // A second hydrate against the same stores: the fill is fill-missing,
    // so it converges without duplicating a single event.
    const secondReport = await hydrateSpmtFromTurso({ authority, platform, fetchImpl: fake.fetchImpl });
    await secondReport.xpFill;
    assert.equal(secondReport.tables.spmt_xp_ledger.inserted, 0);
    assert.equal(secondReport.tables.spmt_xp_ledger.skipped, TOTAL);
    assert.equal(authority.listXp("tenant_bulk", "user_bulk").length, TOTAL);
  } finally {
    authority?.close(); platform?.close();
    if (previousUrl === undefined) delete process.env.TURSO_DATABASE_URL; else process.env.TURSO_DATABASE_URL = previousUrl;
    if (previousToken === undefined) delete process.env.TURSO_AUTH_TOKEN; else process.env.TURSO_AUTH_TOKEN = previousToken;
    rmSync(root, { recursive: true, force: true });
  }
});

test("turso hydrate logs page progress so a slow boot is visible in the runtime logs", async () => {
  const root = mkdtempSync(join(tmpdir(), "spmt-turso-hydrate-progress-"));
  const databasePath = join(root, "apollo.sqlite");
  const fake = createFakeTurso();
  // Six 2000-row pages: progress must be logged mid-scan (page 5), not only
  // when the whole hydrate finishes — a boot that paged ~92 ledger pages
  // used to log nothing at all, so a hung boot looked identical to a dead
  // container in the Hostless runtime logs.
  const TOTAL = 11000;
  const rows = new Map();
  for (let i = 0; i < TOTAL; i++) {
    const body = JSON.stringify({
      id: `xp_progress_${i}`, tenantId: "tenant_bulk", userId: "user_bulk", delta: 1,
      sourceAppId: "spmt", reason: "bulk", idempotencyKey: `xp_progress_key_${i}`, createdAt: NOW,
    });
    rows.set(JSON.stringify([`xp_progress_${i}`]), new Map([
      ["id", `xp_progress_${i}`], ["tenant_id", "tenant_bulk"], ["user_id", "user_bulk"],
      ["idempotency_key", `xp_progress_key_${i}`], ["delta", 1], ["body", body],
    ]));
  }
  fake.tables.set("spmt_xp_ledger", {
    columns: ["id", "tenant_id", "user_id", "idempotency_key", "delta", "body"],
    pkCount: 1, rows,
  });
  const previousUrl = process.env.TURSO_DATABASE_URL, previousToken = process.env.TURSO_AUTH_TOKEN;
  process.env.TURSO_DATABASE_URL = "libsql://fake-turso.invalid";
  process.env.TURSO_AUTH_TOKEN = "fake-token";
  const logged = [];
  const originalLog = console.log;
  console.log = (...args) => { logged.push(args.join(" ")); };
  let authority, platform;
  try {
    authority = new SqliteAuthorityStore(databasePath);
    platform = new SqlitePlatformDataStore(databasePath);
    const hydrateReport = await hydrateSpmtFromTurso({ authority, platform, fetchImpl: fake.fetchImpl, pageSize: 2000 });
    assert.equal(hydrateReport.tables.spmt_xp_ledger.remote, TOTAL);
    assert.equal(hydrateReport.tables.spmt_xp_ledger.inserted, TOTAL);
  } finally {
    console.log = originalLog;
    authority?.close(); platform?.close();
    if (previousUrl === undefined) delete process.env.TURSO_DATABASE_URL; else process.env.TURSO_DATABASE_URL = previousUrl;
    if (previousToken === undefined) delete process.env.TURSO_AUTH_TOKEN; else process.env.TURSO_AUTH_TOKEN = previousToken;
    rmSync(root, { recursive: true, force: true });
  }
  const progress = logged.filter((line) => line.includes("turso hydrate progress"));
  assert.equal(progress.length, 1);
  assert.match(progress[0], /table=spmt_xp_ledger pages=5 rows=10000/);
  const complete = logged.filter((line) => line.includes("turso hydrate scan complete"));
  assert.equal(complete.length, 1);
  assert.match(complete[0], /table=spmt_xp_ledger pages=6 rows=11000/);
});

test("turso sync and hydrate stay disabled without credentials", async () => {
  const previousUrl = process.env.TURSO_DATABASE_URL, previousToken = process.env.TURSO_AUTH_TOKEN;
  const previousShared = process.env.SHARED_TURSO_DATABASE_URL, previousNode = process.env.NODE1_TURSO_AUTH_TOKEN;
  delete process.env.TURSO_DATABASE_URL; delete process.env.TURSO_AUTH_TOKEN;
  delete process.env.SHARED_TURSO_DATABASE_URL; delete process.env.NODE1_TURSO_AUTH_TOKEN;
  try {
    const syncReport = await syncSpmtToTurso({ databasePath: join(tmpdir(), "never-opened.sqlite") });
    assert.equal(syncReport.enabled, false);
    const hydrateReport = await hydrateSpmtFromTurso({ authority: {}, platform: {} });
    assert.equal(hydrateReport.enabled, false);
  } finally {
    if (previousUrl !== undefined) process.env.TURSO_DATABASE_URL = previousUrl;
    if (previousToken !== undefined) process.env.TURSO_AUTH_TOKEN = previousToken;
    if (previousShared !== undefined) process.env.SHARED_TURSO_DATABASE_URL = previousShared;
    if (previousNode !== undefined) process.env.NODE1_TURSO_AUTH_TOKEN = previousNode;
  }
});



test("incremental Turso sync writes only changed rows and becomes idle after a successful flush", async () => {
  const root = mkdtempSync(join(tmpdir(), "spmt-turso-incremental-"));
  const databasePath = join(root, "apollo.sqlite");
  const fake = createFakeTurso();
  const previousUrl = process.env.TURSO_DATABASE_URL, previousToken = process.env.TURSO_AUTH_TOKEN;
  process.env.TURSO_DATABASE_URL = "libsql://fake-turso.invalid";
  process.env.TURSO_AUTH_TOKEN = "fake-token";
  let authority, platform;
  try {
    authority = new SqliteAuthorityStore(databasePath);
    platform = new SqlitePlatformDataStore(databasePath);
    prepareTursoSyncTracking({ databasePath });
    authority.putUser({ id:"user_incremental", createdAt:NOW });
    authority.appendXp({ id:"xp_incremental", tenantId:"tenant_incremental", userId:"user_incremental", delta:1, sourceAppId:"spmt", reason:"initial", idempotencyKey:"xp_incremental", createdAt:NOW });
    const first = await syncSpmtToTurso({ databasePath, fetchImpl:fake.fetchImpl });
    assert.equal(first.tables.spmt_users.written, 1);
    assert.equal(first.tables.spmt_xp_ledger.written, 1);
    const idle = await syncSpmtToTurso({ databasePath, fetchImpl:fake.fetchImpl });
    assert.equal(idle.tables.spmt_users.written, 0);
    assert.equal(idle.tables.spmt_xp_ledger.written, 0);
    // Authority users are intentionally immutable (putUser uses DO NOTHING).
    // Exercise change tracking with a mutable provider-link row instead.
    authority.putProviderLink({ provider:"discord", providerUserId:"provider_incremental", userId:"user_incremental", linkedAt:NOW });
    const linkSeed = await syncSpmtToTurso({ databasePath, fetchImpl:fake.fetchImpl });
    assert.equal(linkSeed.tables.spmt_provider_links.written, 1);
    const linkSeedIdle = await syncSpmtToTurso({ databasePath, fetchImpl:fake.fetchImpl });
    assert.equal(linkSeedIdle.tables.spmt_provider_links.written, 0);
    authority.putProviderLink({ provider:"discord", providerUserId:"provider_incremental", userId:"user_incremental", linkedAt:"2026-11-26T12:00:00.000Z" });
    const changed = await syncSpmtToTurso({ databasePath, fetchImpl:fake.fetchImpl });
    assert.equal(changed.tables.spmt_provider_links.written, 1);
    assert.equal(changed.tables.spmt_xp_ledger.written, 0);
    const remoteLink = JSON.parse(fake.tables.get("spmt_provider_links").rows.get(JSON.stringify(["discord","provider_incremental"])).get("body"));
    assert.equal(remoteLink.linkedAt, "2026-11-26T12:00:00.000Z");
    const idleAgain = await syncSpmtToTurso({ databasePath, fetchImpl:fake.fetchImpl });
    assert.equal(idleAgain.tables.spmt_provider_links.written, 0);
    assert.equal(idleAgain.tables.spmt_xp_ledger.written, 0);
  } finally {
    authority?.close(); platform?.close();
    if (previousUrl === undefined) delete process.env.TURSO_DATABASE_URL; else process.env.TURSO_DATABASE_URL = previousUrl;
    if (previousToken === undefined) delete process.env.TURSO_AUTH_TOKEN; else process.env.TURSO_AUTH_TOKEN = previousToken;
    rmSync(root, { recursive:true, force:true });
  }
});


test("twitch bot connections and provider credentials survive a local wipe through the Turso write-back and hydrate", async () => {
  const root = mkdtempSync(join(tmpdir(), "spmt-turso-bot-"));
  const databasePath = join(root, "apollo.sqlite");
  const fake = createFakeTurso();
  const previousUrl = process.env.TURSO_DATABASE_URL, previousToken = process.env.TURSO_AUTH_TOKEN;
  process.env.TURSO_DATABASE_URL = "libsql://fake.turso.local";
  process.env.TURSO_AUTH_TOKEN = "test-token";
  let authority, platform;
  try {
    authority = new SqliteAuthorityStore(databasePath);
    platform = new SqlitePlatformDataStore(databasePath);
    // The two tables TwitchBotApi and the provider credential authority
    // own, in their production shapes, sharing the one SPMT database file.
    // Until this test they were the only identity records the mirror left
    // behind: a Node 1 redeploy erased a bot authorization while the
    // broadcaster's provider link in the same file was restored.
    const seed = new DatabaseSync(databasePath);
    seed.exec(`CREATE TABLE IF NOT EXISTS twitch_bot_connections(tenant TEXT NOT NULL,broadcaster TEXT NOT NULL,owner TEXT NOT NULL,channel TEXT NOT NULL,account TEXT NOT NULL,login TEXT NOT NULL,role TEXT NOT NULL,desired INTEGER NOT NULL,PRIMARY KEY(tenant,broadcaster));
    CREATE TABLE IF NOT EXISTS provider_credentials(id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, provider TEXT NOT NULL, provider_user_id TEXT NOT NULL, state TEXT NOT NULL, revision INTEGER NOT NULL, expires_at TEXT NOT NULL, refresh_owner TEXT, refresh_expires_at TEXT, sealed_credentials TEXT NOT NULL, updated_at TEXT NOT NULL, body TEXT NOT NULL, UNIQUE(tenant_id,provider,provider_user_id)) STRICT;`);
    seed.prepare("INSERT INTO twitch_bot_connections VALUES(?,?,?,?,?,?,?,?)").run("tenant_bot", "100", "user_bot", "broadcaster", "200", "testbot", "bot", 1);
    seed.prepare("INSERT INTO provider_credentials VALUES(?,?,?,?,?,?,?,?,?,?,?,?)").run("tenant_bot:twitch:200", "tenant_bot", "twitch", "200", "ready", 3, "2027-01-01T00:00:00.000Z", null, null, "sealed-test-blob", "2026-12-27T00:00:00.000Z", JSON.stringify({ schemaVersion: 1, tenantId: "tenant_bot", provider: "twitch", providerUserId: "200", state: "ready", revision: 3, metadata: { username: "testbot", botOwner: "user_bot", roleId: "bot" }, scopes: ["chat:read", "chat:edit"], expiresAt: "2027-01-01T00:00:00.000Z", allowedAppIds: ["chat-gateway"], allowedCapabilities: ["provider-chat"] }));
    seed.close();

    prepareTursoSyncTracking({ databasePath });
    const syncReport = await syncSpmtToTurso({ databasePath, fetchImpl: fake.fetchImpl });
    assert.equal(syncReport.enabled, true);
    for (const [table, stats] of Object.entries(syncReport.tables)) assert.equal(stats.error, undefined, `${table}: ${stats.error}`);
    assert.equal(syncReport.tables.spmt_twitch_bot_connections.written, 1);
    assert.equal(syncReport.tables.spmt_provider_credentials.written, 1);

    // Simulate the Hostless redeploy: the local database file is wiped.
    authority.close(); platform.close(); authority = platform = undefined;
    rmSync(databasePath, { force: true });
    rmSync(`${databasePath}-wal`, { force: true });
    rmSync(`${databasePath}-shm`, { force: true });

    authority = new SqliteAuthorityStore(databasePath);
    platform = new SqlitePlatformDataStore(databasePath);
    const hydrateReport = await hydrateSpmtFromTurso({ authority, platform, databasePath, fetchImpl: fake.fetchImpl });
    await hydrateReport.xpFill;
    assert.equal(hydrateReport.enabled, true);
    assert.equal(hydrateReport.tables.spmt_twitch_bot_connections.inserted, 1);
    assert.equal(hydrateReport.tables.spmt_provider_credentials.inserted, 1);

    const restored = new DatabaseSync(databasePath, { readOnly: true });
    const connection = restored.prepare("SELECT * FROM twitch_bot_connections WHERE tenant=? AND broadcaster=?").get("tenant_bot", "100");
    assert.equal(connection.login, "testbot");
    assert.equal(connection.account, "200");
    assert.equal(connection.desired, 1);
    const credential = restored.prepare("SELECT * FROM provider_credentials WHERE id=?").get("tenant_bot:twitch:200");
    assert.equal(credential.state, "ready");
    assert.equal(credential.sealed_credentials, "sealed-test-blob");
    assert.equal(JSON.parse(credential.body).metadata.username, "testbot");
    restored.close();
  } finally {
    authority?.close(); platform?.close();
    if (previousUrl === undefined) delete process.env.TURSO_DATABASE_URL; else process.env.TURSO_DATABASE_URL = previousUrl;
    if (previousToken === undefined) delete process.env.TURSO_AUTH_TOKEN; else process.env.TURSO_AUTH_TOKEN = previousToken;
    rmSync(root, { recursive: true, force: true });
  }
});


test("turso write-back logs per-table failures without leaking the auth token", async () => {
  const root = mkdtempSync(join(tmpdir(), "spmt-turso-write-error-"));
  const databasePath = join(root, "apollo.sqlite");
  const token = "unit-test-token-not-secret";
  const previousUrl = process.env.TURSO_DATABASE_URL, previousToken = process.env.TURSO_AUTH_TOKEN;
  const errors = [];
  const originalError = console.error;
  console.error = (...values) => errors.push(values.join(" "));
  process.env.TURSO_DATABASE_URL = "libsql://fake-turso.invalid";
  process.env.TURSO_AUTH_TOKEN = token;
  let authority, platform;
  try {
    authority = new SqliteAuthorityStore(databasePath);
    platform = new SqlitePlatformDataStore(databasePath);
    prepareTursoSyncTracking({ databasePath });
    authority.putUser({ id: "sync-write-probe", createdAt: NOW });
    const fetchImpl = async () => new Response(JSON.stringify({
      error: { message: "SQL write operations are forbidden; Authorization: Bearer " + token },
    }), { status: 403, headers: { "content-type": "application/json" } });
    const report = await syncSpmtToTurso({ databasePath, fetchImpl });
    assert.match(report.tables.spmt_users.error, /SQL write operations are forbidden/);
    assert.ok(errors.some(line => line.includes("spmt_users") && line.includes("SQL write operations are forbidden")));
    assert.doesNotMatch(JSON.stringify(report) + errors.join("\\n"), new RegExp(token));
  } finally {
    console.error = originalError;
    authority?.close(); platform?.close();
    if (previousUrl === undefined) delete process.env.TURSO_DATABASE_URL; else process.env.TURSO_DATABASE_URL = previousUrl;
    if (previousToken === undefined) delete process.env.TURSO_AUTH_TOKEN; else process.env.TURSO_AUTH_TOKEN = previousToken;
    rmSync(root, { recursive: true, force: true });
  }
});
test("account setup / recovery tickets survive a local wipe through the Turso write-back and hydrate", async () => {
  const root = mkdtempSync(join(tmpdir(), "spmt-turso-ticket-roundtrip-"));
  const databasePath = join(root, "apollo.sqlite");
  const fake = createFakeTurso();
  const previousUrl = process.env.TURSO_DATABASE_URL, previousToken = process.env.TURSO_AUTH_TOKEN;
  process.env.TURSO_DATABASE_URL = "https://fake-turso.invalid/db";
  process.env.TURSO_AUTH_TOKEN = "fake-token";
  let authority, platform, setup, authority2, platform2, setup2;
  try {
    authority = new SqliteAuthorityStore(databasePath);
    platform = new SqlitePlatformDataStore(databasePath);
    setup = new SqliteAccountSetupStore(databasePath);
    prepareTursoSyncTracking({ databasePath });
    const ticket = {
      tokenHash: "a".repeat(64), purpose: "linked-provider-password-reset",
      userId: "user_probe", tenantId: "tenant_probe", sourceAppId: "spmt",
      twitchUserId: "twitch-1", twitchVerifiedAt: NOW, oauthStateHash: "b".repeat(64),
      createdAt: NOW, expiresAt: "2999-01-01T00:00:00.000Z",
    };
    setup.putTicket(ticket);
    let syncReport = await syncSpmtToTurso({ databasePath, fetchImpl: fake.fetchImpl });
    assert.equal(syncReport.tables.spmt_account_setup_tickets.error, undefined);
    assert.equal(syncReport.tables.spmt_account_setup_tickets.written, 1, "the ticket drains to Turso");

    // Consume it locally: the used state is account state too and must drain,
    // or a restart could resurrect a spent recovery ticket.
    const consumed = setup.consumeTicket(ticket.tokenHash, "linked-provider-password-reset", "2026-11-25T12:05:00.000Z");
    assert.ok(consumed?.usedAt);
    syncReport = await syncSpmtToTurso({ databasePath, fetchImpl: fake.fetchImpl });
    assert.equal(syncReport.tables.spmt_account_setup_tickets.written, 1, "the consumption drains to Turso");

    // Simulate the Hostless redeploy: the local database file is wiped.
    authority.close(); platform.close(); setup.close(); authority = platform = setup = undefined;
    rmSync(databasePath, { force: true });
    rmSync(`${databasePath}-wal`, { force: true });
    rmSync(`${databasePath}-shm`, { force: true });

    authority2 = new SqliteAuthorityStore(databasePath);
    platform2 = new SqlitePlatformDataStore(databasePath);
    setup2 = new SqliteAccountSetupStore(databasePath);
    const hydrateReport = await hydrateSpmtFromTurso({ authority: authority2, platform: platform2, databasePath, fetchImpl: fake.fetchImpl });
    await hydrateReport.xpFill;
    assert.equal(hydrateReport.tables.spmt_account_setup_tickets.error, undefined, hydrateReport.tables.spmt_account_setup_tickets.error);
    assert.equal(hydrateReport.tables.spmt_account_setup_tickets.inserted, 1, "the ticket restores from Turso");
    const restored = setup2.getTicket(ticket.tokenHash);
    assert.equal(restored?.usedAt, "2026-11-25T12:05:00.000Z", "the consumed state survives the restart");
    assert.equal(setup2.consumeTicket(ticket.tokenHash, "linked-provider-password-reset", "2026-11-25T12:06:00.000Z"), undefined, "a restored consumed ticket cannot be spent twice");
  } finally {
    authority?.close(); platform?.close(); setup?.close(); authority2?.close(); platform2?.close(); setup2?.close();
    if (previousUrl === undefined) delete process.env.TURSO_DATABASE_URL; else process.env.TURSO_DATABASE_URL = previousUrl;
    if (previousToken === undefined) delete process.env.TURSO_AUTH_TOKEN; else process.env.TURSO_AUTH_TOKEN = previousToken;
    rmSync(root, { recursive: true, force: true });
  }
});

test("registerProfileOnly creates a profile with no credential; the holder-set password is the first credential", async () => {
  const root = mkdtempSync(join(tmpdir(), "spmt-profile-only-"));
  const databasePath = join(root, "apollo.sqlite");
  const platform = new SqlitePlatformDataStore(databasePath);
  const authority = new SqliteAuthorityStore(databasePath);
  try {
    const auth = new AuthService({ store: authority });
    const data = new PlatformDataService({ store: platform, auth, webhookKey: new Uint8Array(32).fill(7) });
    const profile = data.registerProfileOnly({ userId: "usr_owner_probe", username: "ownerprobe", displayName: "Owner Probe", tenantIds: ["tenant_probe"] });
    assert.equal(profile.username, "ownerprobe");
    assert.equal(platform.getUserCredential("usr_owner_probe"), undefined, "no placeholder credential is fabricated");
    assert.throws(() => data.login("ownerprobe", "any-password-12345", ["profile:read"]), /Invalid credentials/, "password login stays closed while no credential exists");
    // The linked-provider recovery road is what writes the first credential:
    // a salt+hash of a password the account holder chose, stored through the
    // same put the recovery service uses (scrypt, 32-byte hex).
    const salt = "probe-salt";
    platform.putUserCredential("usr_owner_probe", salt, scryptSync("the-holder-chosen-password", salt, 32).toString("hex"));
    const session = data.login("ownerprobe", "the-holder-chosen-password", ["profile:read"]);
    assert.equal(session.profile.userId, "usr_owner_probe", "the holder-set password signs in");
    assert.ok(session.tokens.accessToken);
  } finally {
    authority.close(); platform.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("commlink conversations, messages and the live-chat window survive a local wipe through the Turso write-back and hydrate (Foundation Batch 2)", async () => {
  const root = mkdtempSync(join(tmpdir(), "spmt-turso-commlink-roundtrip-"));
  const databasePath = join(root, "apollo.sqlite");
  const fake = createFakeTurso();
  const previousUrl = process.env.TURSO_DATABASE_URL, previousToken = process.env.TURSO_AUTH_TOKEN;
  process.env.TURSO_DATABASE_URL = "https://fake-turso.invalid";
  process.env.TURSO_AUTH_TOKEN = "fake-token";
  let authority, platform, authority2, platform2;
  try {
    authority = new SqliteAuthorityStore(databasePath);
    platform = new SqlitePlatformDataStore(databasePath);
    const local = new DatabaseSync(databasePath, { timeout: 5000 });
    // The live-chat table is commlink-core's own DDL, verbatim; the
    // store that owns it in production is constructed on this same
    // file by the service composition.
    local.exec(`CREATE TABLE IF NOT EXISTS commlink_live_chat (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      provider TEXT NOT NULL,
      connection_id TEXT NOT NULL,
      channel_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      occurred_at TEXT NOT NULL,
      text TEXT NOT NULL,
      provider_user_id TEXT NOT NULL,
      canonical_user_id TEXT,
      username TEXT NOT NULL,
      body TEXT NOT NULL
    ) STRICT;`);
    prepareTursoSyncTracking({ databasePath });
    const conversation = {
      id: "conv_batch2", tenantId: "tenant_probe", participantUserIds: ["user_probe", "user_other"],
      createdAt: NOW, updatedAt: NOW,
    };
    platform.putConversation(conversation);
    platform.putMessage({
      id: "msg_batch2", tenantId: "tenant_probe", conversationId: "conv_batch2",
      senderUserId: "user_probe", recipientUserIds: ["user_other"], text: "the mail must survive the flip",
      createdAt: NOW,
    });
    local.prepare("INSERT INTO commlink_live_chat(id, tenant_id, provider, connection_id, channel_id, message_id, occurred_at, text, provider_user_id, canonical_user_id, username, body) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)")
      .run("live_batch2", "tenant_probe", "twitch", "conn-1", "mtman1987", "tw-msg-1", NOW, "!cover", "94371378", null, "streamweaverbot", JSON.stringify({ id: "live_batch2", text: "!cover" }));
    local.close();
    const syncReport = await syncSpmtToTurso({ databasePath, fetchImpl: fake.fetchImpl });
    assert.equal(syncReport.tables.spmt_commlink_conversations.error, undefined, syncReport.tables.spmt_commlink_conversations.error);
    assert.equal(syncReport.tables.spmt_commlink_conversations.written, 1, "the conversation drains to Turso");
    assert.equal(syncReport.tables.spmt_commlink_messages.error, undefined, syncReport.tables.spmt_commlink_messages.error);
    assert.equal(syncReport.tables.spmt_commlink_messages.written, 1, "the message drains to Turso");
    assert.equal(syncReport.tables.spmt_commlink_live_chat.error, undefined, syncReport.tables.spmt_commlink_live_chat.error);
    assert.equal(syncReport.tables.spmt_commlink_live_chat.written, 1, "the live-chat window drains to Turso (continuity, not archive)");

    // Simulate the Hostless redeploy: the local database file is wiped.
    authority.close(); platform.close(); authority = platform = undefined;
    rmSync(databasePath, { force: true });
    rmSync(`${databasePath}-wal`, { force: true });
    rmSync(`${databasePath}-shm`, { force: true });

    authority2 = new SqliteAuthorityStore(databasePath);
    platform2 = new SqlitePlatformDataStore(databasePath);
    const hydrateReport = await hydrateSpmtFromTurso({ authority: authority2, platform: platform2, databasePath, fetchImpl: fake.fetchImpl });
    await hydrateReport.xpFill;
    assert.equal(hydrateReport.tables.spmt_commlink_conversations.error, undefined, hydrateReport.tables.spmt_commlink_conversations.error);
    assert.equal(hydrateReport.tables.spmt_commlink_conversations.inserted, 1, "the conversation restores from Turso");
    assert.equal(hydrateReport.tables.spmt_commlink_messages.inserted, 1, "the message restores from Turso");
    assert.equal(hydrateReport.tables.spmt_commlink_live_chat.inserted, 1, "the live-chat window restores from Turso");
    const restoredConversation = platform2.getConversation("conv_batch2");
    assert.equal(restoredConversation?.tenantId, "tenant_probe");
    const restoredMessages = platform2.listMessages("tenant_probe", "conv_batch2");
    assert.equal(restoredMessages.length, 1);
    assert.equal(restoredMessages[0].text, "the mail must survive the flip");
    const check = new DatabaseSync(databasePath, { timeout: 5000, readOnly: true });
    const liveRow = check.prepare("SELECT text, username FROM commlink_live_chat WHERE id = ?").get("live_batch2");
    check.close();
    assert.equal(liveRow?.text, "!cover", "the window's rows are back for the live lane to read");
    assert.equal(liveRow?.username, "streamweaverbot");
  } finally {
    authority?.close(); platform?.close(); authority2?.close(); platform2?.close();
    if (previousUrl === undefined) delete process.env.TURSO_DATABASE_URL; else process.env.TURSO_DATABASE_URL = previousUrl;
    if (previousToken === undefined) delete process.env.TURSO_AUTH_TOKEN; else process.env.TURSO_AUTH_TOKEN = previousToken;
    rmSync(root, { recursive: true, force: true });
  }
});
