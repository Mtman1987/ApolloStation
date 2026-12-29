import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  countPendingTursoChanges,
  createTursoSyncDriver,
  describeTursoSyncHealth,
  prepareTursoSyncTracking,
  readTursoSyncState,
  syncSpmtToTurso,
} from "../apps/spmt-service/dist/turso-sync.js";

// Slice 21 rebuilt sync (MT's start word, 2026-12-29): the behaviors the
// rebuild was approved on, proven against a fake Turso HTTP endpoint.
//   - idle makes no remote call at all (change-driven, no timer);
//   - a change drains exactly the marked rows, once;
//   - the first write-refusal ends the pass, the blocked state is persisted
//     (a "restart" — a fresh call with no in-memory state — still honors
//     it and makes no remote attempt), and health reads degraded in its
//     own words;
//   - backoff grows 30m -> 2h -> 8h capped across consecutive refusals,
//     and a successful pass clears the block.

process.env.TURSO_DATABASE_URL = "libsql://fake-rebuilt-sync.invalid";
process.env.TURSO_AUTH_TOKEN = "rebuilt-sync-test-token";

const REFUSAL = "SQL write operations are forbidden (writes are blocked, do you need to upgrade your plan?)";

function createFakeTurso() {
  const state = { calls: 0, statements: [], inserts: 0, tables: new Map(), refuseWrites: false };
  const decode = (v) => !v || v.type === "null" ? null
    : v.type === "integer" ? Number(v.value)
    : v.type === "float" ? v.value
    : v.type === "text" ? v.value
    : Buffer.from(v.base64, "base64");
  const enc = (v) => v === null || v === undefined ? { type: "null" }
    : typeof v === "string" ? { type: "text", value: v }
    : typeof v === "number" ? (Number.isInteger(v) ? { type: "integer", value: String(v) } : { type: "float", value: v })
    : { type: "blob", base64: Buffer.from(v).toString("base64") };
  const ok = (cols, rows, affected = 0) => ({ type: "ok", response: { type: "execute", result: { cols: cols.map((name) => ({ name })), rows, affected_row_count: affected, last_insert_rowid: null } } });
  const splitTop = (text) => {
    const parts = []; let depth = 0, start = 0;
    for (let i = 0; i < text.length; i++) {
      if (text[i] === "(") depth++;
      else if (text[i] === ")") depth--;
      else if (text[i] === "," && depth === 0) { parts.push(text.slice(start, i)); start = i + 1; }
    }
    parts.push(text.slice(start));
    return parts;
  };
  function execStmt(stmt) {
    const sql = stmt.sql.trim();
    const args = (stmt.args ?? []).map(decode);
    state.statements.push(sql);
    let m;
    if ((m = sql.match(/^PRAGMA table_info\("([^"]+)"\)$/))) {
      const t = state.tables.get(m[1]);
      return ok(["cid", "name", "type", "notnull", "dflt_value", "pk"],
        t ? t.columns.map((name, i) => [enc(i), enc(name), enc("TEXT"), enc(0), { type: "null" }, enc(i < t.pkCount ? 1 : 0)]) : []);
    }
    if ((m = sql.match(/^CREATE TABLE IF NOT EXISTS "([^"]+)" \(([\s\S]+)\)$/))) {
      if (!state.tables.has(m[1])) {
        const columns = []; let pkCount = 1;
        for (const def of splitTop(m[2])) {
          const cm = def.trim().match(/^"([^"]+)"/);
          if (cm) columns.push(cm[1]);
          const pk = def.match(/PRIMARY KEY \(([^)]+)\)/i);
          if (pk) pkCount = pk[1].split(",").length;
        }
        state.tables.set(m[1], { columns, pkCount, rows: new Map() });
      }
      return ok([], []);
    }
    if (/^INSERT OR REPLACE INTO/.test(sql)) {
      if (state.refuseWrites) return { type: "error", error: { message: REFUSAL, code: "SQLITE_READONLY" } };
      const im = sql.match(/^INSERT OR REPLACE INTO "([^"]+)" \(([^)]+)\) VALUES ([\s\S]+)$/);
      const t = state.tables.get(im[1]);
      if (!t) throw new Error(`no such table: ${im[1]}`);
      const cols = im[2].split(",").map((s) => s.trim().replaceAll('"', ""));
      const groups = (im[3].match(/\(\?(?:, \?)*\)/g) ?? []).length;
      for (let g = 0; g < groups; g++) {
        const vals = args.slice(g * cols.length, (g + 1) * cols.length);
        const row = cols.map((c, i) => vals[i]);
        const key = JSON.stringify(cols.slice(0, t.pkCount).map((c) => row[cols.indexOf(c)]));
        t.rows.set(key, row);
        state.inserts++;
      }
      return ok([], [], groups);
    }
    if ((m = sql.match(/^SELECT ([\s\S]+?) FROM "([^"]+)" WHERE "([^"]+)" IN \(([\s\S]+)\)$/))) {
      const t = state.tables.get(m[2]);
      if (!t) throw new Error(`no such table: ${m[2]}`);
      const cols = m[1].split(",").map((s) => s.trim().replaceAll('"', ""));
      const keyIdx = t.columns.indexOf(m[3]);
      const wanted = new Set(args.map(String));
      const rows = [...t.rows.values()].filter((r) => wanted.has(String(r[keyIdx])))
        .map((r) => cols.map((c) => enc(r[t.columns.indexOf(c)] ?? null)));
      return ok(cols, rows);
    }
    if ((m = sql.match(/^SELECT ([\s\S]+?) FROM "([^"]+)" WHERE ([\s\S]+)$/))) {
      const t = state.tables.get(m[2]);
      if (!t) throw new Error(`no such table: ${m[2]}`);
      const cols = m[1].split(",").map((s) => s.trim().replaceAll('"', ""));
      const whereCols = [...m[3].matchAll(/"([^"]+)" = \?/g)].map((x) => x[1]);
      const rows = [...t.rows.values()]
        .filter((r) => whereCols.every((c, i) => String(r[t.columns.indexOf(c)] ?? "") === String(args[i] ?? "")))
        .map((r) => cols.map((c) => enc(r[t.columns.indexOf(c)] ?? null)));
      return ok(cols, rows);
    }
    throw new Error(`fake turso: unhandled SQL: ${sql}`);
  }
  const fetchImpl = async (_url, init) => {
    state.calls++;
    const payload = JSON.parse(init.body);
    const results = [];
    for (const req of payload.requests) {
      if (req.type === "close") { results.push({ type: "ok", response: { type: "close" } }); continue; }
      try { results.push(execStmt(req.stmt)); }
      catch (error) { results.push({ type: "error", error: { message: error.message, code: "SQLITE_ERROR" } }); }
    }
    return new Response(JSON.stringify({ baton: null, results }), { status: 200, headers: { "content-type": "application/json" } });
  };
  return { state, fetchImpl };
}

function makeDb() {
  const dir = mkdtempSync(join(tmpdir(), "s21-sync-"));
  const databasePath = join(dir, "spmt.sqlite");
  const db = new DatabaseSync(databasePath);
  db.exec(`CREATE TABLE users (id TEXT PRIMARY KEY, body TEXT NOT NULL) STRICT;`);
  db.exec(`CREATE TABLE tenants (id TEXT PRIMARY KEY, owner_user_id TEXT NOT NULL, status TEXT NOT NULL, body TEXT NOT NULL) STRICT;`);
  db.close();
  prepareTursoSyncTracking({ databasePath });
  return { dir, databasePath };
}

function insertUser(databasePath, id) {
  const db = new DatabaseSync(databasePath);
  db.prepare("INSERT INTO users (id, body) VALUES (?, ?)").run(id, JSON.stringify({ id }));
  db.close();
}

function insertTenant(databasePath, id) {
  const db = new DatabaseSync(databasePath);
  db.prepare("INSERT INTO tenants (id, owner_user_id, status, body) VALUES (?, ?, ?, ?)").run(id, "owner-1", "active", JSON.stringify({ id }));
  db.close();
}

function expireBlock(databasePath) {
  const db = new DatabaseSync(databasePath);
  db.prepare("UPDATE spmt_turso_sync_state SET blocked_until = 0 WHERE id = 1").run();
  db.close();
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(20);
  }
  throw new Error("waitFor timed out");
}

test("idle: the driver makes no remote call while nothing changed", async () => {
  const { dir, databasePath } = makeDb();
  const fake = createFakeTurso();
  const driver = createTursoSyncDriver({ databasePath, fetchImpl: fake.fetchImpl, pollMs: 20, debounceMs: 5, sweepMs: 40 });
  try {
    driver.start();
    await sleep(250);
    assert.equal(fake.state.calls, 0);
    assert.equal(driver.pendingCount(), 0);
  } finally {
    await driver.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a change drains exactly the marked rows, once", async () => {
  const { dir, databasePath } = makeDb();
  const fake = createFakeTurso();
  const driver = createTursoSyncDriver({ databasePath, fetchImpl: fake.fetchImpl, pollMs: 20, debounceMs: 5, sweepMs: 60_000 });
  try {
    driver.start();
    insertUser(databasePath, "usr_1");
    await waitFor(() => fake.state.inserts === 1);
    assert.equal(countPendingTursoChanges(databasePath), 0);
    const remoteUsers = fake.state.tables.get("spmt_users");
    assert.ok(remoteUsers, "spmt_users exists remotely");
    assert.equal(remoteUsers.rows.size, 1);
    const statementsAfterDrain = fake.state.statements.length;
    await sleep(200);
    assert.equal(fake.state.inserts, 1);
    assert.equal(fake.state.statements.filter((s) => s.startsWith("INSERT OR REPLACE")).length, 1);
    assert.ok(statementsAfterDrain > 0);
  } finally {
    await driver.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a refusal ends the pass, persists across a restart, and health reads degraded in its own words", async () => {
  const { dir, databasePath } = makeDb();
  const fake = createFakeTurso();
  fake.state.refuseWrites = true;
  try {
    insertUser(databasePath, "usr_1");
    insertTenant(databasePath, "tenant_1");
    const before = Date.now();
    const report = await syncSpmtToTurso({ databasePath, fetchImpl: fake.fetchImpl });
    // The refusal is on the report, in words, with the block window.
    assert.ok(report.reason?.includes("blocked"), `reason names the block: ${report.reason}`);
    assert.ok(report.blocked, "blocked state is on the report");
    const untilMs = new Date(report.blocked.until).getTime();
    assert.ok(untilMs - before >= 29 * 60_000 && untilMs - before <= 31 * 60_000, `first backoff is ~30m (got ${(untilMs - before) / 60000}m)`);
    // The pass ended at the refusing table: tenants (later in the mirror
    // order) was never attempted remotely.
    assert.ok(fake.state.statements.some((s) => s.includes("spmt_users")), "users was attempted");
    assert.ok(!fake.state.statements.some((s) => s.includes("spmt_tenants")), "tenants was NOT attempted after the refusal");
    assert.equal(fake.state.inserts, 0);
    // Persisted: a fresh call (the restart case — no in-memory state is
    // carried between these calls) honors the block and makes no remote
    // attempt at all.
    const state = readTursoSyncState(databasePath);
    assert.ok(state.blockedUntil > Date.now());
    assert.equal(state.consecutiveRefusals, 1);
    const callsWhileBlocked = fake.state.calls;
    const blockedReport = await syncSpmtToTurso({ databasePath, fetchImpl: fake.fetchImpl });
    assert.equal(fake.state.calls, callsWhileBlocked, "no remote call while blocked");
    assert.ok(blockedReport.reason?.includes("blocked since"));
    const health = describeTursoSyncHealth(blockedReport);
    assert.equal(health.state, "degraded");
    assert.ok(health.detail.includes("blocked"), `health detail names the block: ${health.detail}`);
    assert.ok(!health.detail.includes("rows written"), "a refusal is never summarised as a sync");
    // The driver also refuses to drain while blocked.
    const driver = createTursoSyncDriver({ databasePath, fetchImpl: fake.fetchImpl, pollMs: 20, debounceMs: 5, sweepMs: 40 });
    try {
      driver.start();
      await sleep(200);
      assert.equal(fake.state.calls, callsWhileBlocked, "driver made no remote call while blocked");
    } finally {
      await driver.stop();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("backoff grows 30m -> 2h -> 8h capped, and a successful pass clears the block", async () => {
  const { dir, databasePath } = makeDb();
  const fake = createFakeTurso();
  fake.state.refuseWrites = true;
  try {
    insertUser(databasePath, "usr_1");
    const windows = [[29, 31], [119, 121], [479, 481], [479, 481]];
    for (const [lo, hi] of windows) {
      const before = Date.now();
      const report = await syncSpmtToTurso({ databasePath, fetchImpl: fake.fetchImpl });
      assert.ok(report.blocked, "pass refused and blocked");
      const minutes = (new Date(report.blocked.until).getTime() - before) / 60_000;
      assert.ok(minutes >= lo && minutes <= hi, `backoff window ${lo}-${hi}m (got ${minutes.toFixed(1)}m)`);
      expireBlock(databasePath);
    }
    assert.equal(readTursoSyncState(databasePath).consecutiveRefusals, 4);
    // Writes resume: the accumulated change drains and the block clears.
    fake.state.refuseWrites = false;
    const report = await syncSpmtToTurso({ databasePath, fetchImpl: fake.fetchImpl });
    assert.equal(report.reason, undefined);
    assert.equal(fake.state.inserts, 1);
    const state = readTursoSyncState(databasePath);
    assert.equal(state.blockedUntil, 0);
    assert.equal(state.consecutiveRefusals, 0);
    assert.equal(state.lastPassWritten, 1);
    const health = describeTursoSyncHealth(report);
    assert.equal(health.state, "ready");
    assert.ok(health.detail.includes("1 rows written"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fresh store: the driver alone bootstraps tracking and drains pre-existing rows", async () => {
  // The step-5 defect (Slice 21, ~04:40 CST): on a fresh store the driver
  // gated draining on counting a dirty table that only a drain creates —
  // no table -> no pending -> no drain -> no table, forever. Every other
  // test in this file calls prepareTursoSyncTracking by hand (makeDb),
  // which is why they missed it. This test never does: the rows exist
  // before any tracking, and start() alone must install tracking, mark
  // them, and drain them.
  const dir = mkdtempSync(join(tmpdir(), "s21-sync-fresh-"));
  const databasePath = join(dir, "spmt.sqlite");
  const db = new DatabaseSync(databasePath);
  db.exec(`CREATE TABLE users (id TEXT PRIMARY KEY, body TEXT NOT NULL) STRICT;`);
  db.exec(`CREATE TABLE tenants (id TEXT PRIMARY KEY, owner_user_id TEXT NOT NULL, status TEXT NOT NULL, body TEXT NOT NULL) STRICT;`);
  db.close();
  insertUser(databasePath, "usr_preexisting");
  insertTenant(databasePath, "tenant_preexisting");
  assert.equal(countPendingTursoChanges(databasePath), 0, "no tracking exists yet, so the gate reads zero");
  const fake = createFakeTurso();
  const driver = createTursoSyncDriver({ databasePath, fetchImpl: fake.fetchImpl, pollMs: 20, debounceMs: 5, sweepMs: 60_000 });
  try {
    driver.start();
    await waitFor(() => fake.state.inserts === 2);
    assert.equal(countPendingTursoChanges(databasePath), 0, "both pre-existing rows drained");
    assert.equal(fake.state.tables.get("spmt_users")?.rows.size, 1);
    assert.equal(fake.state.tables.get("spmt_tenants")?.rows.size, 1);
    // And once drained, the fresh store goes idle like any other.
    const callsAfterDrain = fake.state.calls;
    await sleep(200);
    assert.equal(fake.state.calls, callsAfterDrain, "no remote calls once the fresh store is drained and idle");
  } finally {
    await driver.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a clean zero-write pass reads as idle, not as a bare zero", async () => {
  const { dir, databasePath } = makeDb();
  const fake = createFakeTurso();
  try {
    const report = await syncSpmtToTurso({ databasePath, fetchImpl: fake.fetchImpl });
    const health = describeTursoSyncHealth(report);
    assert.equal(health.state, "ready");
    assert.ok(health.detail.includes("idle"), `idle is named: ${health.detail}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
