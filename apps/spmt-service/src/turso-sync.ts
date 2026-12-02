/**
 * Incremental local SQLite -> Turso write-back for SPMT authority and platform stores.
 *
 * The Hostless SQLite file is ephemeral. Boot hydrates it from Turso; triggers
 * record only rows changed after hydration. XP hydration can continue in the
 * background, so XP rows already present remotely are checked and discarded
 * without writing them back. This prevents the 180k+ seed-era ledger from
 * being rewritten every minute.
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
];

const DIRTY_TABLE = "spmt_turso_sync_dirty";
const ROWS_PER_STATEMENT = 100;
const STATEMENTS_PER_PIPELINE = 20;
const MAX_DIRTY_ROWS_PER_TABLE_PER_SYNC = 500_000;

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
    local.exec(`CREATE TABLE IF NOT EXISTS ${ident(DIRTY_TABLE)} (
      table_name TEXT NOT NULL,
      row_key TEXT NOT NULL,
      operation TEXT NOT NULL CHECK (operation IN ('upsert','delete')),
      revision INTEGER NOT NULL DEFAULT 1,
      PRIMARY KEY (table_name, row_key)
    ) STRICT;`);
    const tables: string[] = [];
    for (const table of MIRROR_TABLES) {
      if (!tableExists(local, table.local)) continue;
      installTrackingTriggers(local, table);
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
  await remote.execute(table.ddl);
  const pragma = await remote.execute(`PRAGMA table_info(${ident(table.remote)})`, [], true);
  const remoteColumns = new Set(pragma.rows.map((row) => String(row[1] ?? "")));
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
    const row = selectLocal.get(...keyValues) as Record<string, unknown> | undefined;
    // A concurrent delete/update changes the marker revision. Leave this
    // marker for the next pass instead of clearing or replaying stale data.
    if (!row) continue;
    upserts.push({ marker, keyValues, row });
  }
  if (deletes.length) {
    throw new Error(`local deletes detected in ${table.remote}; remote tombstone policy must be reviewed before removing durable rows`);
  }

  // The XP ledger is append-only. Its background hydrate may continue after
  // the web server starts, so triggers can observe rows that are already in
  // Turso. Read those IDs in bounded batches and clear their markers without
  // charging a write or replacing the existing immutable event.
  const alreadyRemote = new Set<string>();
  if (table.local === "xp_events" && upserts.length) {
    const keyPair = keyPairs[0];
    if (!keyPair) throw new Error("XP ledger sync key is not configured");
    const keyColumn = ident(keyPair.remote);
    const xpIds = upserts.map((item) => item.keyValues[0]).filter((value): value is string => typeof value === "string");
    for (const group of chunks(xpIds, ROWS_PER_STATEMENT)) {
      const placeholders = group.map(() => "?").join(", ");
      const response = await remote.execute(`SELECT ${keyColumn} FROM ${ident(table.remote)} WHERE ${keyColumn} IN (${placeholders})`, group, true);
      for (const row of response.rows) alreadyRemote.add(String(row[0] ?? ""));
    }
  }

  const isAlreadyRemote = (item: PendingUpsert) => {
    const key = item.keyValues[0];
    return table.local === "xp_events" && typeof key === "string" && alreadyRemote.has(key);
  };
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

export async function syncSpmtToTurso(options: { databasePath: string; fetchImpl?: typeof fetch }): Promise<TursoSyncReport> {
  const started = Date.now();
  const report: TursoSyncReport = { enabled:false, tables:{}, durationMs:0 };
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
    local = new DatabaseSync(options.databasePath, { timeout:5000 });
    if (!tableExists(local, DIRTY_TABLE)) throw new Error("incremental Turso sync tracking was not installed after hydrate");
    for (const table of MIRROR_TABLES) {
      try {
        report.tables[table.remote] = await syncTable(local, remote, table);
      } catch (error) {
        const message = safeSyncError(error, token);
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
