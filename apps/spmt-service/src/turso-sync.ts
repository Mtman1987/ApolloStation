/**
 * Incremental local SQLite -> Turso write-back for SPMT authority and platform stores.
 *
 * The Hostless SQLite file is ephemeral. Boot hydrates it from Turso; triggers
 * record only rows changed after hydration. XP hydration can continue in the
 * background, so XP rows already present remotely are checked and discarded
 * without writing them back. This prevents the 180k+ seed-era ledger from
 * being rewritten every minute.
 *
 * Adopted from PR #662's incremental design, with three quota guards added
 * 2026-12-12: tracking self-installs on first sync (no boot wiring needed)
 * and a fresh install marks existing rows dirty so they reconcile against
 * Turso by content comparison instead of rewriting; rows already identical
 * remotely are cleared without a write for every table, not just XP; and a
 * Turso write-quota block backs the whole sync off for 30 minutes instead
 * of hammering DDL every cycle. Local deletes never delete remote rows
 * (revocations/expirations are state inside row bodies); their markers are
 * cleared and counted, not treated as fatal.
 */
import { DatabaseSync } from "node:sqlite";
import { TursoHttpAdapter, type TursoValue } from "@spmt/turso-http";

export type TursoSyncReport = {
  enabled: boolean;
  reason?: string;
  error?: string;
  tables: Record<string, { local: number; written: number; pending?: number; error?: string }>;
  durationMs: number;
  syncedAt?: string;
};

type MirrorTable = {
  local: string;
  remote: string;
  columns: string[];
  keyColumns: string[];
  ddl: string;
};

const MIRROR_TABLES: MirrorTable[] = [
  { local:"users", remote:"spmt_users", columns:["id","body"], keyColumns:["id"], ddl:'CREATE TABLE IF NOT EXISTS "spmt_users" ("id" TEXT PRIMARY KEY, "body" TEXT NOT NULL)' },
  { local:"tenants", remote:"spmt_tenants", columns:["id","owner_user_id","status","body"], keyColumns:["id"], ddl:'CREATE TABLE IF NOT EXISTS "spmt_tenants" ("id" TEXT PRIMARY KEY, "owner_user_id" TEXT NOT NULL, "status" TEXT NOT NULL, "body" TEXT NOT NULL)' },
  { local:"workspaces", remote:"spmt_workspace_profiles", columns:["tenant_id","revision","body"], keyColumns:["tenant_id"], ddl:'CREATE TABLE IF NOT EXISTS "spmt_workspace_profiles" ("tenant_id" TEXT PRIMARY KEY, "revision" INTEGER NOT NULL, "body" TEXT NOT NULL)' },
  { local:"provider_links", remote:"spmt_provider_links", columns:["provider","provider_user_id","user_id","body"], keyColumns:["provider","provider_user_id"], ddl:'CREATE TABLE IF NOT EXISTS "spmt_provider_links" ("provider" TEXT NOT NULL, "provider_user_id" TEXT NOT NULL, "user_id" TEXT NOT NULL, "body" TEXT NOT NULL, PRIMARY KEY ("provider", "provider_user_id"))' },
  { local:"xp_events", remote:"spmt_xp_ledger", columns:["id","tenant_id","user_id","idempotency_key","delta","body"], keyColumns:["id"], ddl:'CREATE TABLE IF NOT EXISTS "spmt_xp_ledger" ("id" TEXT PRIMARY KEY, "tenant_id" TEXT NOT NULL, "user_id" TEXT NOT NULL, "idempotency_key" TEXT NOT NULL, "delta" INTEGER NOT NULL, "body" TEXT NOT NULL)' },
  { local:"access_sessions", remote:"spmt_access_sessions", columns:["id","token_hash","expires_at","body"], keyColumns:["id"], ddl:'CREATE TABLE IF NOT EXISTS "spmt_access_sessions" ("id" TEXT PRIMARY KEY, "token_hash" TEXT NOT NULL, "expires_at" TEXT NOT NULL, "body" TEXT NOT NULL)' },
  { local:"refresh_tokens", remote:"spmt_refresh_tokens", columns:["id","token_hash","family_id","expires_at","body"], keyColumns:["id"], ddl:'CREATE TABLE IF NOT EXISTS "spmt_refresh_tokens" ("id" TEXT PRIMARY KEY, "token_hash" TEXT NOT NULL, "family_id" TEXT NOT NULL, "expires_at" TEXT NOT NULL, "body" TEXT NOT NULL)' },
  { local:"user_profiles", remote:"spmt_user_profiles", columns:["user_id","username","body"], keyColumns:["user_id"], ddl:'CREATE TABLE IF NOT EXISTS "spmt_user_profiles" ("user_id" TEXT PRIMARY KEY, "username" TEXT NOT NULL, "body" TEXT NOT NULL)' },
  { local:"user_credentials", remote:"spmt_user_credentials", columns:["user_id","salt","password_hash"], keyColumns:["user_id"], ddl:'CREATE TABLE IF NOT EXISTS "spmt_user_credentials" ("user_id" TEXT PRIMARY KEY, "salt" TEXT NOT NULL, "password_hash" TEXT NOT NULL)' },
  // The Twitch bot connection row and the provider credential it points at
  // were the two identity records left out of this mirror: they lived only
  // in the ephemeral local file, so the first Node 1 redeploy after a bot
  // authorization erased them while every mirrored record around them (the
  // broadcaster's provider link included) was hydrated back. They ride the
  // same road now. The credential row carries only sealed (AES-256-GCM)
  // secrets plus its token-free projection body — the same risk class as
  // the password hashes and session token hashes already mirrored above.
  { local:"twitch_bot_connections", remote:"spmt_twitch_bot_connections", columns:["tenant","broadcaster","owner","channel","account","login","role","desired"], keyColumns:["tenant","broadcaster"], ddl:'CREATE TABLE IF NOT EXISTS "spmt_twitch_bot_connections" ("tenant" TEXT NOT NULL, "broadcaster" TEXT NOT NULL, "owner" TEXT NOT NULL, "channel" TEXT NOT NULL, "account" TEXT NOT NULL, "login" TEXT NOT NULL, "role" TEXT NOT NULL, "desired" INTEGER NOT NULL, PRIMARY KEY ("tenant", "broadcaster"))' },
  { local:"provider_credentials", remote:"spmt_provider_credentials", columns:["id","tenant_id","provider","provider_user_id","state","revision","expires_at","refresh_owner","refresh_expires_at","sealed_credentials","updated_at","body"], keyColumns:["id"], ddl:'CREATE TABLE IF NOT EXISTS "spmt_provider_credentials" ("id" TEXT PRIMARY KEY, "tenant_id" TEXT NOT NULL, "provider" TEXT NOT NULL, "provider_user_id" TEXT NOT NULL, "state" TEXT NOT NULL, "revision" INTEGER NOT NULL, "expires_at" TEXT NOT NULL, "refresh_owner" TEXT, "refresh_expires_at" TEXT, "sealed_credentials" TEXT NOT NULL, "updated_at" TEXT NOT NULL, "body" TEXT NOT NULL)' },
];

const DIRTY_TABLE = "spmt_turso_sync_dirty";
const TRACKED_TABLE = "spmt_turso_sync_tracked";
const ROWS_PER_STATEMENT = 100;
const STATEMENTS_PER_PIPELINE = 20;
// Lean cap: syncTable loads every dirty row, its local row and the remote
// copy into heap at once. At 500k, a fresh boot (182,648 hydrated XP rows all
// marked dirty by triggers) OOM-killed spmt-service under its 384MB heap cap
// in a restart loop (2026-12-16). 500/cycle drains gradually without
// starving request traffic on the shared 0.5 vCPU; identical
// rows clear without write quota, so the backlog is reads, not writes.
const MAX_DIRTY_ROWS_PER_TABLE_PER_SYNC = 500;

const env = (name: string) => process.env[name]?.trim() || undefined;
const dbUrl = () => env("TURSO_DATABASE_URL") || env("SHARED_TURSO_DATABASE_URL");
export function resolveSpmtTursoAuthToken(environment: Record<string, string | undefined> = process.env): string | undefined {
  return environment.TURSO_AUTH_TOKEN?.trim() || environment.NODE1_TURSO_AUTH_TOKEN?.trim() || undefined;
}
const authToken = () => resolveSpmtTursoAuthToken(process.env);
const ident = (value: string) => '"' + value.replaceAll('"', '""') + '"';
const literal = (value: string) => "'" + value.replaceAll("'", "''") + "'";

function toTursoValue(value: unknown): TursoValue {
  if (value === null || value === undefined) return null;
  if (typeof value === "string" || typeof value === "number" || typeof value === "bigint") return value;
  if (value instanceof Uint8Array) return value;
  return String(value);
}

function safeSyncError(error: unknown, token?: string): string {
  let message = error instanceof Error ? error.message : String(error);
  if (token) message = message.split(token).join("[redacted]");
  return message.replace(/Bearer\s+\S+/gi, "Bearer [redacted]").slice(0, 200);
}

function tableExists(local: DatabaseSync, tableName: string): boolean {
  return Boolean(local.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(tableName));
}

function installTrackingTriggers(local: DatabaseSync, table: MirrorTable): void {
  if (!tableExists(local, table.local)) return;
  const keyExpression = (prefix: "NEW" | "OLD") =>
    "json_array(" + table.keyColumns.map((column) => `CAST(${prefix}.${ident(column)} AS TEXT)`).join(", ") + ")";
  const dirty = ident(DIRTY_TABLE);
  const makeTrigger = (event: "INSERT" | "UPDATE" | "DELETE", operation: "upsert" | "delete", prefix: "NEW" | "OLD") => {
    const name = ident(`apollo_turso_sync_${table.remote}_${event.toLowerCase()}`);
    local.exec(`CREATE TRIGGER IF NOT EXISTS ${name}
      AFTER ${event} ON ${ident(table.local)}
      BEGIN
        INSERT INTO ${dirty}(table_name, row_key, operation, revision)
        VALUES(${literal(table.remote)}, ${keyExpression(prefix)}, ${literal(operation)}, 1)
        ON CONFLICT(table_name, row_key) DO UPDATE
        SET operation = excluded.operation, revision = ${dirty}.revision + 1;
      END;`);
  };
  makeTrigger("INSERT", "upsert", "NEW");
  makeTrigger("UPDATE", "upsert", "NEW");
  makeTrigger("DELETE", "delete", "OLD");
}

/** Install after Turso hydration and before the HTTP server begins accepting writes. */
export function prepareTursoSyncTracking(options: { databasePath: string }): { tables: string[] } {
  const local = new DatabaseSync(options.databasePath, { timeout: 5000 });
  try {
    const freshInstall = !tableExists(local, DIRTY_TABLE);
    local.exec(`CREATE TABLE IF NOT EXISTS ${ident(DIRTY_TABLE)} (
      table_name TEXT NOT NULL,
      row_key TEXT NOT NULL,
      operation TEXT NOT NULL CHECK (operation IN ('upsert','delete')),
      revision INTEGER NOT NULL DEFAULT 1,
      PRIMARY KEY (table_name, row_key)
    ) STRICT;`);
    // Per-table install record: a table added to MIRROR_TABLES later (the
    // Twitch bot connections and provider credentials are the first such
    // additions) must pick up triggers and a first dirty-marking on an
    // install that already tracks the older tables, not only on a fresh
    // install — otherwise its rows would never be marked and never sync.
    local.exec(`CREATE TABLE IF NOT EXISTS ${ident(TRACKED_TABLE)} (
      table_name TEXT PRIMARY KEY
    ) STRICT;`);
    const tables: string[] = [];
    for (const table of MIRROR_TABLES) {
      if (!tableExists(local, table.local)) continue;
      installTrackingTriggers(local, table);
      const tracked = Boolean(local.prepare(`SELECT 1 FROM ${ident(TRACKED_TABLE)} WHERE table_name = ?`).get(table.remote));
      if (freshInstall || !tracked) {
        // Rows already local at first install are mostly hydrated copies of
        // Turso rows, plus anything written before tracking existed. Mark
        // them dirty; the sync compares content remotely and clears
        // identical rows without spending write quota on them.
        const keyExpression = "json_array(" + table.keyColumns.map((column) => `CAST(${ident(column)} AS TEXT)`).join(", ") + ")";
        local.exec(`INSERT OR IGNORE INTO ${ident(DIRTY_TABLE)}(table_name, row_key, operation, revision)
          SELECT ${literal(table.remote)}, ${keyExpression}, 'upsert', 1 FROM ${ident(table.local)};`);
        local.prepare(`INSERT OR IGNORE INTO ${ident(TRACKED_TABLE)}(table_name) VALUES(?)`).run(table.remote);
      }
      tables.push(table.remote);
    }
    return { tables };
  } finally {
    local.close();
  }
}

type DirtyRow = { row_key: string; operation: string; revision: number };
type PendingUpsert = { marker: DirtyRow; keyValues: string[]; row: Record<string, unknown> };
type WriteBatch = { sql: string; args: TursoValue[]; markers: DirtyRow[]; rows: number };

function chunks<T>(items: T[], size: number): T[][] {
  const result: T[][] = [];
  for (let offset = 0; offset < items.length; offset += size) result.push(items.slice(offset, offset + size));
  return result;
}

async function syncTable(local: DatabaseSync, remote: TursoHttpAdapter, table: MirrorTable): Promise<{ local: number; written: number; pending: number; error?: string }> {
  if (!tableExists(local, table.local)) return { local:0, written:0, pending:0 };
  // DDL counts against write quota, PRAGMA reads do not: check the remote
  // schema with a read and only CREATE when the table is actually missing,
  // instead of CREATE IF NOT EXISTS on every cycle.
  const pragma = await remote.execute(`PRAGMA table_info(${ident(table.remote)})`, [], true);
  let remoteColumns = new Set(pragma.rows.map((row) => String(row[1] ?? "")));
  if (!remoteColumns.size) {
    await remote.execute(table.ddl);
    const created = await remote.execute(`PRAGMA table_info(${ident(table.remote)})`, [], true);
    remoteColumns = new Set(created.rows.map((row) => String(row[1] ?? "")));
  }
  const pairs = table.columns
    .map((column) => ({ local:column, remote:column === "id" && !remoteColumns.has("id") && remoteColumns.has("user_id") ? "user_id" : column }))
    .filter((pair) => remoteColumns.has(pair.remote));
  if (!pairs.length) throw new Error(`remote table ${table.remote} has none of the expected columns`);
  const remoteForLocal = new Map(pairs.map((pair) => [pair.local, pair.remote]));
  const keyPairs = table.keyColumns.map((column) => ({ local:column, remote:remoteForLocal.get(column) ?? column }));
  for (const pair of keyPairs) if (!remoteColumns.has(pair.remote)) throw new Error(`remote table ${table.remote} is missing key column ${pair.remote}`);

  const dirtyRows = local.prepare(`SELECT row_key, operation, revision FROM ${ident(DIRTY_TABLE)} WHERE table_name = ? ORDER BY rowid LIMIT ?`)
    .all(table.remote, MAX_DIRTY_ROWS_PER_TABLE_PER_SYNC) as DirtyRow[];
  if (!dirtyRows.length) {
    const count = local.prepare(`SELECT COUNT(*) AS count FROM ${ident(DIRTY_TABLE)} WHERE table_name = ?`).get(table.remote) as { count:number };
    return { local:0, written:0, pending:Number(count?.count ?? 0) };
  }

  const selectLocal = local.prepare(`SELECT ${table.columns.map(ident).join(", ")} FROM ${ident(table.local)} WHERE ${table.keyColumns.map((column) => `${ident(column)} = ?`).join(" AND ")}`);
  const upserts: PendingUpsert[] = [];
  const deletes: DirtyRow[] = [];
  for (const marker of dirtyRows) {
    let keyValues: string[];
    try {
      const parsed = JSON.parse(marker.row_key);
      if (!Array.isArray(parsed) || parsed.length !== table.keyColumns.length) throw new Error("invalid key shape");
      keyValues = parsed.map((value) => String(value));
    } catch {
      throw new Error(`invalid incremental sync key for ${table.remote}`);
    }
    if (marker.operation === "delete") {
      deletes.push(marker);
      continue;
    }
    if (upserts.length % 100 === 99) await new Promise((resolve) => setImmediate(resolve));
    const row = selectLocal.get(...keyValues) as Record<string, unknown> | undefined;
    // A concurrent delete/update changes the marker revision. Leave this
    // marker for the next pass instead of clearing or replaying stale data.
    if (!row) continue;
    upserts.push({ marker, keyValues, row });
  }
  if (deletes.length) {
    // Sync never deletes remote rows: expirations and revocations are state
    // inside row bodies and hydrate skips dead rows. Clear the markers so a
    // local cleanup cannot wedge the table's sync forever.
    const clearDelete = local.prepare(`DELETE FROM ${ident(DIRTY_TABLE)} WHERE table_name = ? AND row_key = ? AND revision = ?`);
    for (const marker of deletes) clearDelete.run(table.remote, marker.row_key, marker.revision);
  }

  // Rows that are already identical in Turso must not be rewritten: the XP
  // background hydrate and the fresh-install reconcile both surface rows
  // Turso already holds. Read the dirty keys back in bounded batches and
  // clear markers whose remote content matches local exactly, without
  // charging write quota. Reads are the cheap axis; writes are not.
  const identicalRemote = new Set<string>();
  if (upserts.length) {
    const remoteColumnList = pairs.map((pair) => ident(pair.remote)).join(", ");
    const keyWhere = keyPairs.map((pair) => `${ident(pair.remote)} = ?`).join(" AND ");
    const remoteByKey = new Map<string, unknown[]>();
    if (keyPairs.length === 1) {
      const keyColumn = ident(keyPairs[0]!.remote);
      const ids = upserts.map((item) => item.keyValues[0]).filter((value): value is string => typeof value === "string");
      for (const group of chunks(ids, ROWS_PER_STATEMENT)) {
        const placeholders = group.map(() => "?").join(", ");
        const response = await remote.execute(`SELECT ${remoteColumnList} FROM ${ident(table.remote)} WHERE ${keyColumn} IN (${placeholders})`, group, true);
        for (const row of response.rows) remoteByKey.set(JSON.stringify([String(row[pairs.findIndex((pair) => pair.local === table.keyColumns[0])] ?? "")]), row);
      }
    } else {
      for (const item of upserts) {
        const response = await remote.execute(`SELECT ${remoteColumnList} FROM ${ident(table.remote)} WHERE ${keyWhere}`, item.keyValues, true);
        if (response.rows[0]) remoteByKey.set(JSON.stringify(item.keyValues), response.rows[0]);
      }
    }
    for (const item of upserts) {
      const remoteRow = remoteByKey.get(JSON.stringify(item.keyValues));
      if (!remoteRow) continue;
      const identical = pairs.every((pair, index) => {
        const localValue = toTursoValue(item.row[pair.local]);
        const remoteValue = remoteRow[index];
        if (localValue === null || remoteValue === null || remoteValue === undefined) return localValue === null && (remoteValue === null || remoteValue === undefined);
        return String(localValue) === String(remoteValue);
      });
      if (identical) identicalRemote.add(item.marker.row_key);
    }
  }

  const isAlreadyRemote = (item: PendingUpsert) => identicalRemote.has(item.marker.row_key);
  const processedWithoutWrite = upserts.filter(isAlreadyRemote);
  const rowsToWrite = upserts.filter((item) => !isAlreadyRemote(item));
  const clearMarker = local.prepare(`DELETE FROM ${ident(DIRTY_TABLE)} WHERE table_name = ? AND row_key = ? AND revision = ?`);
  for (const item of processedWithoutWrite) clearMarker.run(table.remote, item.marker.row_key, item.marker.revision);

  const writeBatches: WriteBatch[] = [];
  const columnList = pairs.map((pair) => ident(pair.remote)).join(", ");
  for (const group of chunks(rowsToWrite, ROWS_PER_STATEMENT)) {
    const placeholders = group.map(() => `(${pairs.map(() => "?").join(", ")})`).join(", ");
    writeBatches.push({
      sql: `INSERT OR REPLACE INTO ${ident(table.remote)} (${columnList}) VALUES ${placeholders}`,
      args: group.flatMap((item) => pairs.map((pair) => toTursoValue(item.row[pair.local]))),
      markers: group.map((item) => item.marker),
      rows: group.length,
    });
  }

  let written = 0;
  for (const batchGroup of chunks(writeBatches, STATEMENTS_PER_PIPELINE)) {
    await remote.pipeline(batchGroup.map(({ sql, args }) => ({ sql, args })));
    for (const batch of batchGroup) {
      for (const marker of batch.markers) clearMarker.run(table.remote, marker.row_key, marker.revision);
      written += batch.rows;
    }
  }
  const count = local.prepare(`SELECT COUNT(*) AS count FROM ${ident(DIRTY_TABLE)} WHERE table_name = ?`).get(table.remote) as { count:number };
  return { local:dirtyRows.length, written, pending:Number(count?.count ?? 0) };
}

let writeBlockBackoffUntil = 0;
const WRITE_BLOCK_BACKOFF_MS = 30 * 60 * 1000;

// The health board's reading of a sync report. A report that carries a
// reason attempted nothing — during the write-block backoff the sync
// returns early with the reason set and every table untouched — so it
// must never be summarised as a successful sync ("synced in 0ms, 0 rows
// written" is what /health/ready showed throughout the December write
// block while every write was being refused). The donor's readiness
// reported its storage state plainly; this is the same standard on the
// mirror road: blocked reads as blocked, with the reason and the
// per-table errors on the board.
export function describeTursoSyncHealth(report: TursoSyncReport): { state: "ready" | "degraded"; detail: string } {
  if (report.reason) return { state: "degraded", detail: report.reason };
  if (report.error) return { state: "degraded", detail: `sync failed: ${report.error}` };
  const failed = Object.entries(report.tables).filter(([, stats]) => stats.error);
  const written = Object.values(report.tables).reduce((total, stats) => total + stats.written, 0);
  const detail = `synced in ${report.durationMs}ms, ${written} rows written${failed.length ? `; errors: ${failed.map(([name, stats]) => `${name}: ${stats.error}`).join(", ")}` : ""}`;
  return { state: failed.length ? "degraded" : "ready", detail };
}

export async function syncSpmtToTurso(options: { databasePath: string; fetchImpl?: typeof fetch }): Promise<TursoSyncReport> {
  const started = Date.now();
  const report: TursoSyncReport = { enabled:false, tables:{}, durationMs:0 };
  if (Date.now() < writeBlockBackoffUntil) {
    report.enabled = true;
    report.reason = `Turso writes blocked (quota); sync backing off until ${new Date(writeBlockBackoffUntil).toISOString()}`;
    report.durationMs = Date.now() - started;
    report.syncedAt = new Date().toISOString();
    return report;
  }
  const url = dbUrl(), token = authToken();
  if (!url || !token) {
    report.reason = "TURSO_DATABASE_URL / TURSO_AUTH_TOKEN (or NODE1_TURSO_AUTH_TOKEN fallback) not set; local SQLite only";
    console.warn("[spmt] Turso sync is disabled:", report.reason);
    report.durationMs = Date.now() - started;
    return report;
  }
  report.enabled = true;
  const remote = new TursoHttpAdapter({ url, authToken:token, ...(options.fetchImpl ? { fetchImpl:options.fetchImpl } : {}) });
  let local: DatabaseSync | undefined;
  try {
    // Idempotent and cheap; run every cycle so a table newly added to
    // MIRROR_TABLES gets its triggers and first dirty-marking on an
    // existing install too, not only when tracking was never installed.
    prepareTursoSyncTracking({ databasePath: options.databasePath });
    local = new DatabaseSync(options.databasePath, { timeout:5000 });
    for (const table of MIRROR_TABLES) {
      try {
        report.tables[table.remote] = await syncTable(local, remote, table);
      } catch (error) {
        const message = safeSyncError(error, token);
        if (/write operations are forbidden/i.test(message)) {
          writeBlockBackoffUntil = Date.now() + WRITE_BLOCK_BACKOFF_MS;
        }
        const pending = tableExists(local, DIRTY_TABLE)
          ? Number((local.prepare(`SELECT COUNT(*) AS count FROM ${ident(DIRTY_TABLE)} WHERE table_name = ?`).get(table.remote) as { count:number } | undefined)?.count ?? 0)
          : 0;
        report.tables[table.remote] = { local:0, written:0, pending, error:message };
        console.error(`[spmt] Turso sync failed for ${table.remote}: ${message}`);
      }
    }
  } catch (error) {
    report.error = safeSyncError(error, token);
    console.error("[spmt] Turso sync could not open the local database:", report.error);
  } finally {
    local?.close();
  }
  report.durationMs = Date.now() - started;
  report.syncedAt = new Date().toISOString();
  return report;
}
