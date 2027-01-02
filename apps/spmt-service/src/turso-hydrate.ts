/**
 * Turso -> local SQLite hydrate for SPMT authority and platform stores.
 * Only fills missing local rows; never writes to Turso or replaces existing accounts.
 * The reverse direction (local writes reaching Turso) lives in turso-sync.ts.
 */
import { DatabaseSync } from "node:sqlite";
import { TursoHttpAdapter } from "@spmt/turso-http";

export type TursoHydrateReport = {
  enabled: boolean;
  reason?: string;
  tables: Record<string, { remote: number; inserted: number; skipped: number; error?: string; deferred?: boolean }>;
  durationMs: number;
  // When the XP ledger fill is deferred (the production default), this
  // promise resolves once the background fill settles — success or final
  // failure. It never rejects. Absent when the ledger was filled inline
  // (an explicit page size, the test seam) or there was nothing to fill.
  xpFill?: Promise<void>;
};

type AuthorityLike = {
  getUser(id: string): { id: string } | undefined;
  putUser(user: { id: string; createdAt: string }): void;
  getWorkspace(id: string): { tenantId: string; revision: number } | undefined;
  putWorkspace(profile: Record<string, unknown>): void;
  appendXp?(event: { id: string; tenantId: string; userId: string; delta: number; sourceAppId: string; reason: string; idempotencyKey: string; createdAt: string; eventType?: string; metadata?: Record<string, unknown> }): void;
  appendXpBatch?(events: Array<{ id: string; tenantId: string; userId: string; delta: number; sourceAppId: string; reason: string; idempotencyKey: string; createdAt: string; eventType?: string; metadata?: Record<string, unknown> }>): number;
  getAuthorityMeta?(key: string): string | undefined;
  setAuthorityMeta?(key: string, value: string): void;
  getTenant?(id: string): { id: string } | undefined;
  putTenant?(tenant: Record<string, unknown>): void;
  getProviderLink?(provider: string, providerUserId: string): unknown;
  putProviderLink?(link: Record<string, unknown>): void;
  getAccessSessionByTokenHash?(tokenHash: string): unknown;
  putAccessSession?(session: Record<string, unknown>): void;
  getRefreshTokenByTokenHash?(tokenHash: string): unknown;
  putRefreshToken?(token: Record<string, unknown>): void;
};
type PlatformLike = {
  getUserProfile(id: string): unknown | undefined;
  getUserProfileByUsername?(name: string): unknown | undefined;
  putUserProfile(profile: { userId: string; username: string; displayName: string; tenantIds: string[]; createdAt: string; updatedAt: string }): void;
  getUserCredential?(userId: string): unknown | undefined;
  putUserCredential?(userId: string, salt: string, hash: string): void;
};

const env = (name: string) => process.env[name]?.trim() || undefined;
const dbUrl = () => env("TURSO_DATABASE_URL") || env("SHARED_TURSO_DATABASE_URL");
const authToken = () => env("TURSO_AUTH_TOKEN") || env("NODE1_TURSO_AUTH_TOKEN");
const parseBody = (value: unknown): Record<string, unknown> | undefined => {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  if (typeof value === "string") try { const parsed = JSON.parse(value); if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed; } catch {}
  return undefined;
};
const ident = (value: string) => '"' + value.replaceAll('"', '""') + '"';

// Turso's HTTP adapter returns a whole result set in one JSON response, so a
// full-table read of a large table (the promoted XP ledger is ~182k rows,
// ~110 MB) can spike the boot process's memory before it ever listens. Page
// the big reads so only one page is in flight at a time; the caller still
// sees every row, in rowid order, and the per-table totals are unchanged.
//
// Pages are fetched by rowid cursor (keyset), not OFFSET: the production
// boot logs showed OFFSET page latency growing with depth (~1s/page early,
// ~48s/page by page 25 of the ledger) because Turso must scan and discard
// every skipped row server-side — the whole scan is O(rows^2) in row visits.
// A cursor page is an index range scan of one page, at any depth. Callers
// pass a select whose first column is rowid; the helper consumes it as the
// cursor and hands the full row through.
const HYDRATE_PAGE_SIZE = 250; // lean: small pages + yield between them; spmt-service heap-OOM looped at 2000-row pages under its 384MB cap (2026-12-16), and again at ~30k rows/boot 2026-12-18 even batched
// Chunked fill: pause + GC every 5k rows so per-page allocations are
// collected instead of accumulating to the heap limit mid-scan.
const HYDRATE_CHUNK_PAGES = 20;
const HYDRATE_CHUNK_PAUSE_MS = 5_000;
// The XP ledger is the one huge scan (182,648 promoted rows), and it is no
// longer a boot gate. Run inline, the scan kept losing to Hostless's
// ~15-minute retirement of unready containers: per-request Turso latency
// from the node container swings between sub-second and ~100s, so the
// sequential scan died mid-flight and restarted from zero (best boot:
// 68.5% in ~12 min); fatter pages backfired (a 25,000-row page is ~15 MB
// and cannot finish transferring inside a slow window); parallel rowid
// lanes never confirmed a single landed row. The binding constraint is
// per-request COMPLETION against a hard fuse — and the scan only has a
// fuse at all because listen() waits for hydrate to return. So the boot
// pass loads every small table, records the ledger's size, starts the
// sequential keyset scan as an in-process background fill, and returns,
// letting the service listen and turn ready. The fill then has no fuse —
// the container is already the live one — and pages the whole ledger in
// behind traffic, updating its report entry as it goes. Inserts keep the
// fill-missing semantics (conflicts skip), so the fill is idempotent and
// safe to rerun after a failure. A user whose events have not landed yet
// simply sees them arrive as the fill reaches them; users who never show
// up cost the boot nothing.
const HYDRATE_XP_FILL_RETRY_DELAY_MS = 60_000;
const HYDRATE_PAGE_ATTEMPTS = 3;
const HYDRATE_PROGRESS_EVERY_PAGES = 5;
type HydrateRow = Awaited<ReturnType<TursoHttpAdapter["execute"]>>["rows"][number];
async function forEachHydratePage(db: TursoHttpAdapter, select: string, label: string, onRow: (row: HydrateRow) => void, pageSize: number = HYDRATE_PAGE_SIZE, range?: { after: number; through: number }, onChunk?: (lastRowid: number, total: number) => boolean): Promise<number> {
  let total = 0, pages = 0, lastRowid: number | null = range ? range.after : null;
  const started = Date.now();
  for (;;) {
    // One failed page fetch used to abort the whole boot hydrate: the paged
    // reads make many sequential requests, and a single stale keep-alive
    // connection (undici surfaces it as "fetch failed") killed two boots
    // after they had already fetched most of the ledger. Retry each page in
    // place; rows already fetched are never repeated.
    const sql = range
      ? `${select} WHERE rowid > ? AND rowid <= ? ORDER BY rowid LIMIT ${pageSize}`
      : lastRowid === null
        ? `${select} ORDER BY rowid LIMIT ${pageSize}`
        : `${select} WHERE rowid > ? ORDER BY rowid LIMIT ${pageSize}`;
    const args = range ? [lastRowid ?? range.after, range.through] : lastRowid === null ? [] : [lastRowid];
    let page: Awaited<ReturnType<TursoHttpAdapter["execute"]>> | undefined;
    for (let attempt = 1; attempt <= HYDRATE_PAGE_ATTEMPTS; attempt++) {
      try {
        page = await db.execute(sql, args, true);
        break;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (attempt === HYDRATE_PAGE_ATTEMPTS) throw error;
        console.warn(`[spmt] turso hydrate page retry afterRowid=${lastRowid ?? 0} attempt=${attempt} error=${message}`);
        await new Promise((resolve) => setTimeout(resolve, 500 * attempt));
      }
    }
    if (!page) throw new Error("turso hydrate page fetch returned no result");
    pages++;
    total += page.rows.length;
    const lastRow = page.rows[page.rows.length - 1];
    if (lastRow) lastRowid = Number(lastRow[0] ?? 0);
    for (const row of page.rows) onRow(row);
    // Yield so request traffic and GC interleave with the fill instead of
    // the synchronous insert loop monopolizing the event loop and heap.
    await new Promise((resolve) => setImmediate(resolve));
    // Progress logging: a boot that pages a large table used to log nothing
    // until the whole hydrate finished, so a slow or hung boot was
    // indistinguishable from a dead one in the runtime logs. Speak every
    // few pages and once at the end.
    if (pages % HYDRATE_PROGRESS_EVERY_PAGES === 0) {
      console.log(`[spmt] turso hydrate progress table=${label} pages=${pages} rows=${total} elapsedMs=${Date.now() - started}`);
    }
    if (pages % HYDRATE_CHUNK_PAGES === 0) {
      (globalThis as { gc?: () => void }).gc?.();
      await new Promise((resolve) => setTimeout(resolve, HYDRATE_CHUNK_PAUSE_MS));
      (globalThis as { gc?: () => void }).gc?.();
      // Heap guard: fill must never OOM-kill SPMT again (2026-12-18 loop).
      // Stop this boot's scan, persist cursor, node keeps serving; next
      // boot resumes where this one stopped.
      const heapMb = Math.round(process.memoryUsage().heapUsed / 1048576);
      if (heapMb > 280) {
        console.warn(`[spmt] turso hydrate heap guard stop table=${label} rows=${total} heapMb=${heapMb} lastRowid=${lastRowid ?? 0}`);
        if (onChunk && lastRowid !== null) onChunk(lastRowid, total);
        break;
      }
      if (onChunk && lastRowid !== null && onChunk(lastRowid, total) === false) break;
    }
    if (page.rows.length < pageSize) break;
    if (range && lastRowid !== null && lastRowid >= range.through) break;
  }
  console.log(`[spmt] turso hydrate scan complete table=${label} pages=${pages} rows=${total} elapsedMs=${Date.now() - started}`);
  return total;
}

async function exists(db: TursoHttpAdapter, table: string) {
  const r = await db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name=? LIMIT 1", [table], true);
  return r.rows.length > 0;
}
async function columns(db: TursoHttpAdapter, table: string) {
  const r = await db.execute(`PRAGMA table_info(${ident(table)})`, [], true);
  return r.rows.map(row => String(row[1] ?? ""));
}

function toSqlValue(value: unknown): string | number | bigint | Uint8Array | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string" || typeof value === "number" || typeof value === "bigint") return value;
  if (value instanceof Uint8Array) return value;
  return String(value);
}

// Fill-missing restore for a mirrored table whose rows have no store-level
// put method: copy remote rows the local table does not already hold,
// verbatim, keyed by the table's primary key (INSERT OR IGNORE). Revoked
// and disconnected rows come back in their recorded state, exactly like the
// store-restored tables above — a restart must never resurrect a revoked
// credential or a disconnected bot.
async function fillLocalTable(db: TursoHttpAdapter, local: DatabaseSync, report: TursoHydrateReport, remoteName: string, localName: string, keyColumns: string[], localDdl: string): Promise<void> {
  if (!(await exists(db, remoteName))) return;
  const remoteCols = await columns(db, remoteName);
  // The fill owns the local table's existence: after a full local wipe the
  // table's owner may not have constructed on the fresh file yet when the
  // boot hydrate runs, and a restore that silently skips a missing table
  // is how the bot authorization was lost. The DDL is the owner's own
  // production CREATE statement, so the shape cannot drift from it.
  local.exec(localDdl);
  const localInfo = local.prepare(`PRAGMA table_info(${ident(localName)})`).all() as Array<{ name: string }>;
  if (!localInfo.length) return;
  const localCols = new Set(localInfo.map((row) => String(row.name)));
  const shared = remoteCols.filter((column) => localCols.has(column));
  if (!shared.length || !keyColumns.every((column) => shared.includes(column))) {
    report.tables[remoteName] = { remote: 0, inserted: 0, skipped: 0, error: "expected key columns" };
    return;
  }
  const result = await db.execute(`SELECT ${shared.map(ident).join(", ")} FROM ${ident(remoteName)}`, [], true);
  const insert = local.prepare(`INSERT OR IGNORE INTO ${ident(localName)} (${shared.map(ident).join(", ")}) VALUES (${shared.map(() => "?").join(", ")})`);
  let inserted = 0, skipped = 0;
  for (const row of result.rows) {
    const change = insert.run(...shared.map((_, index) => toSqlValue(row[index])));
    if (Number(change.changes) > 0) inserted++; else skipped++;
  }
  report.tables[remoteName] = { remote: result.rows.length, inserted, skipped };
}

export async function hydrateSpmtFromTurso(options: { authority: AuthorityLike; platform: PlatformLike; databasePath?: string; now?: () => string; fetchImpl?: typeof fetch; pageSize?: number }): Promise<TursoHydrateReport> {
  const started = Date.now();
  const report: TursoHydrateReport = { enabled: false, tables: {}, durationMs: 0 };
  const url = dbUrl(), token = authToken();
  if (!url || !token) {
    report.reason = "TURSO_DATABASE_URL / TURSO_AUTH_TOKEN not set; local SQLite only";
    report.durationMs = Date.now() - started;
    return report;
  }
  report.enabled = true;
  const db = new TursoHttpAdapter({ url, authToken: token, ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}) });
  const now = options.now ?? (() => new Date().toISOString());
  // Seed-era user bodies may carry profile fields (see the fallback at the
  // end); keep them while the users table is being read.
  const profileHints = new Map<string, Record<string, unknown>>();

  for (const table of ["spmt_users", "users"]) {
    if (!(await exists(db, table))) continue;
    const cols = await columns(db, table), idCol = cols.includes("id") ? "id" : cols.includes("user_id") ? "user_id" : undefined;
    if (!idCol) { report.tables[table] = { remote: 0, inserted: 0, skipped: 0, error: "no user id column" }; continue; }
    const hasBody = cols.includes("body");
    let inserted = 0, skipped = 0;
    const remote = await forEachHydratePage(db, `SELECT rowid, ${ident(idCol)}${hasBody ? ", body" : ""} FROM ${ident(table)}`, table, (row) => {
      const id = String(row[1] ?? "");
      if (!id) return;
      const body = hasBody ? parseBody(row[2]) : undefined;
      if (body && typeof body.username === "string" && body.username.trim()) profileHints.set(id, body);
      if (options.authority.getUser(id)) { skipped++; return; }
      options.authority.putUser({ id, createdAt: typeof body?.createdAt === "string" ? body.createdAt : now() });
      inserted++;
    }, options.pageSize);
    report.tables[table] = { remote, inserted, skipped };
    break;
  }

  if (options.authority.getTenant && options.authority.putTenant) for (const table of ["spmt_tenants", "tenants"]) {
    if (!(await exists(db, table))) continue;
    const cols = await columns(db, table);
    if (!cols.includes("id") || !cols.includes("body")) { report.tables[table] = { remote: 0, inserted: 0, skipped: 0, error: "expected id + body" }; continue; }
    const result = await db.execute(`SELECT id, body FROM ${ident(table)}`, [], true);
    let inserted = 0, skipped = 0;
    for (const row of result.rows) {
      const id = String(row[0] ?? "");
      const body = parseBody(row[1]);
      if (!id || !body || body.id !== id) { skipped++; continue; }
      if (options.authority.getTenant(id)) { skipped++; continue; }
      options.authority.putTenant(body);
      inserted++;
    }
    report.tables[table] = { remote: result.rows.length, inserted, skipped };
    break;
  }

  if (options.authority.getProviderLink && options.authority.putProviderLink) for (const table of ["spmt_provider_links", "provider_links"]) {
    if (!(await exists(db, table))) continue;
    const cols = await columns(db, table);
    if (!cols.includes("provider") || !cols.includes("provider_user_id") || !cols.includes("body")) { report.tables[table] = { remote: 0, inserted: 0, skipped: 0, error: "expected provider + provider_user_id + body" }; continue; }
    const result = await db.execute(`SELECT provider, provider_user_id, body FROM ${ident(table)}`, [], true);
    let inserted = 0, skipped = 0;
    for (const row of result.rows) {
      const provider = String(row[0] ?? ""), providerUserId = String(row[1] ?? "");
      const body = parseBody(row[2]);
      if (!provider || !providerUserId || !body) { skipped++; continue; }
      if (options.authority.getProviderLink(provider, providerUserId)) { skipped++; continue; }
      options.authority.putProviderLink(body);
      inserted++;
    }
    report.tables[table] = { remote: result.rows.length, inserted, skipped };
    break;
  }

  for (const table of ["spmt_workspace_profiles", "workspaces", "workspace_profiles"]) {
    if (!(await exists(db, table))) continue;
    const cols = await columns(db, table), tenantCol = cols.includes("tenant_id") ? "tenant_id" : cols.includes("tenantId") ? "tenantId" : undefined;
    if (!tenantCol) { report.tables[table] = { remote: 0, inserted: 0, skipped: 0, error: "no tenant column" }; continue; }
    const hasBody = cols.includes("body"), hasRevision = cols.includes("revision");
    const select = `SELECT ${ident(tenantCol)}${hasRevision ? ", revision" : ""}${hasBody ? (hasRevision ? ", body" : ", body") : ""} FROM ${ident(table)}`;
    const result = await db.execute(select, [], true);
    let inserted = 0, skipped = 0;
    for (const row of result.rows) {
      const tenantId = String(row[0] ?? "");
      if (!tenantId) continue;
      if (options.authority.getWorkspace(tenantId)) { skipped++; continue; }
      let revision = hasRevision ? Number(row[1] ?? 1) || 1 : 1;
      const body = hasBody ? parseBody(row[hasRevision ? 2 : 1]) : undefined;
      if (typeof body?.revision === "number" && !hasRevision) revision = body.revision;
      // Rows mirrored by turso-sync carry the complete workspace profile;
      // restore those verbatim instead of rebuilding the reduced seed shape.
      if (body && body.tenantId === tenantId && Array.isArray(body.dockSlots) && body.appearance && typeof body.appearance === "object") {
        options.authority.putWorkspace({ ...body, tenantId, revision });
        inserted++;
        continue;
      }
      const appearance = body?.appearance && typeof body.appearance === "object" ? body.appearance as Record<string, unknown> : {};
      options.authority.putWorkspace({
        tenantId, revision, appearance: { theme: String(appearance.theme ?? "system") },
        dockSlots: [null, null, null],
        ttsSubscriptionIds: Array.isArray(body?.ttsSubscriptionIds) ? body.ttsSubscriptionIds : [],
        appThemes: body?.appThemes && typeof body.appThemes === "object" ? body.appThemes : {},
        updatedAt: typeof body?.updatedAt === "string" ? body.updatedAt : now(),
      });
      inserted++;
    }
    report.tables[table] = { remote: result.rows.length, inserted, skipped };
    break;
  }

  if (options.authority.appendXp) for (const table of ["spmt_xp_ledger", "xp_events", "xp_ledger"]) {
    if (!(await exists(db, table))) continue;
    const cols = await columns(db, table);
    if (!cols.includes("id")) { report.tables[table] = { remote: 0, inserted: 0, skipped: 0, error: "no id column" }; continue; }
    const hasBody = cols.includes("body");
    // Legacy Turso ledgers are not schema-uniform. Some tables named
    // spmt_xp_ledger/xp_events are unrelated or predate the tenant columns.
    // Do not let one incompatible candidate abort the entire authority hydrate;
    // report it and continue looking for a compatible ledger table.
    const requiredColumns = ["tenant_id", "user_id", "delta", "idempotency_key"];
    const missingColumns = hasBody ? [] : requiredColumns.filter(column => !cols.includes(column));
    if (missingColumns.length) {
      report.tables[table] = { remote: 0, inserted: 0, skipped: 0, error: `missing columns: ${missingColumns.join(", ")}` };
      continue;
    }
    // Capture the optional method while the outer `if (options.authority.appendXp)`
    // guard still narrows it: the page callback is a separate closure, so the
    // guard's narrowing does not reach inside it. Bind it: the store method
    // reads this.db, so an unbound capture would throw on every event.
    const appendXp = options.authority.appendXp.bind(options.authority);
    const appendXpBatch = options.authority.appendXpBatch?.bind(options.authority);
    // Batch per page: per-row appendXp prepared 3 statements + journal +
    // dirty trigger per row and heap-OOMed at ~30k rows under the 384MB
    // cap every boot (2026-12-18). One prepared insert, one transaction.
    const pending: Array<Parameters<typeof appendXp>[0]> = [];
    const flushXp = () => {
      if (!pending.length) return;
      if (appendXpBatch) {
        const batch = pending.splice(0);
        try { const inserted = appendXpBatch(batch); counters.inserted += inserted; counters.skipped += batch.length - inserted; }
        catch { counters.skipped += batch.length; }
      } else {
        for (const event of pending.splice(0)) { try { appendXp(event); counters.inserted++; } catch { counters.skipped++; } }
      }
    };
    const xpSelect = hasBody ? `SELECT rowid, id, body FROM ${ident(table)}` : `SELECT rowid, id, tenant_id, user_id, delta, idempotency_key FROM ${ident(table)}`;
    const counters = { fetched: 0, inserted: 0, skipped: 0 };
    const onXpRow = (row: HydrateRow) => {
      counters.fetched++;
      const id = String(row[1] ?? "");
      if (!id) return;
      let event: { id: string; tenantId: string; userId: string; delta: number; sourceAppId: string; reason: string; idempotencyKey: string; createdAt: string; eventType?: string; metadata?: Record<string, unknown> };
      if (hasBody) {
        const body = parseBody(row[2]);
        if (!body) { counters.skipped++; return; }
        event = { id, tenantId: String(body.tenantId ?? body.tenant_id ?? ""), userId: String(body.userId ?? body.user_id ?? ""), delta: Number(body.delta ?? 0), sourceAppId: String(body.sourceAppId ?? body.source_app_id ?? "spmt"), reason: String(body.reason ?? "imported"), idempotencyKey: String(body.idempotencyKey ?? body.idempotency_key ?? id), createdAt: String(body.createdAt ?? body.created_at ?? now()) };
        // Carry the optional event facets through the round trip: the local
        // store persists the whole event as its body and turso-sync mirrors
        // it back, so dropping them here would silently strip them from the
        // Turso copy on the next sync (seed-era events keep their Discord
        // server/channel context only in metadata).
        if (typeof body.eventType === "string" && body.eventType) event.eventType = body.eventType;
        if (body.metadata && typeof body.metadata === "object" && !Array.isArray(body.metadata)) event.metadata = body.metadata as Record<string, unknown>;
      } else {
        event = { id, tenantId: String(row[2] ?? ""), userId: String(row[3] ?? ""), delta: Number(row[4] ?? 0), sourceAppId: "spmt", reason: "imported", idempotencyKey: String(row[5] ?? id), createdAt: now() };
      }
      if (!event.tenantId || !event.userId) { counters.skipped++; return; }
      pending.push(event);
      if (pending.length >= HYDRATE_PAGE_SIZE) flushXp();
    };
    // An explicit page size (tests pin the sequential helper's behavior)
    // keeps the plain inline sequential scan.
    if (options.pageSize !== undefined) {
      const remote = await forEachHydratePage(db, xpSelect, table, onXpRow, options.pageSize);
      flushXp();
      report.tables[table] = { remote, inserted: counters.inserted, skipped: counters.skipped };
      break;
    }
    // Production: the ledger is not a boot gate (see the note at
    // HYDRATE_PAGE_SIZE). Probe its size with a single cheap request so the
    // report — and the health summary listen() builds from it — shows the
    // real denominator from the moment the service starts listening, then
    // start the sequential keyset scan as a background fill and move on.
    // The fill keeps updating this same entry object, which the caller
    // holds as its hydrate report, so progress stays observable.
    let probedTotal = 0;
    try {
      const probe = await db.execute(`SELECT COUNT(*) FROM ${ident(table)}`, [], true);
      probedTotal = Number(probe.rows[0]?.[0] ?? 0) || 0;
    } catch { /* observability only — the fill reports the true total as it pages */ }
    const entry: TursoHydrateReport["tables"][string] = { remote: probedTotal, inserted: 0, skipped: 0, deferred: true };
    report.tables[table] = entry;
    const fillStarted = Date.now();
    const cursorKey = `xp-fill-cursor:${table}`;
    const startAfter = Number(options.authority.getAuthorityMeta?.(cursorKey) ?? 0) || 0;
    const runFill = async () => {
      const remote = await forEachHydratePage(db, xpSelect, table, (row) => {
        onXpRow(row);
        entry.remote = Math.max(entry.remote, counters.fetched);
        entry.inserted = counters.inserted;
        entry.skipped = counters.skipped;
      }, HYDRATE_PAGE_SIZE, startAfter > 0 ? { after: startAfter, through: Number.MAX_SAFE_INTEGER } : undefined, (lastRowid) => {
        try { options.authority.setAuthorityMeta?.(cursorKey, String(lastRowid)); } catch {}
        return true;
      });
      flushXp();
      entry.remote = Math.max(probedTotal, remote);
      entry.inserted = counters.inserted;
      entry.skipped = counters.skipped;
      entry.deferred = false;
      console.log(`[spmt] turso hydrate xp background fill complete table=${table} rows=${remote} inserted=${counters.inserted} skipped=${counters.skipped} elapsedMs=${Date.now() - fillStarted}`);
    };
    report.xpFill = (async () => {
      try {
        await runFill();
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        entry.error = `background fill failed: ${message}`.slice(0, 200);
        console.error(`[spmt] turso hydrate xp background fill failed table=${table}: ${message}; retrying once in ${HYDRATE_XP_FILL_RETRY_DELAY_MS}ms`);
        // One delayed retry. A rerun re-pages the ledger, but every
        // already-local row conflict-skips at insert, so it converges
        // without duplicating a single event.
        const timer = setTimeout(() => {
          runFill().then(() => { delete entry.error; }).catch((retryError) => {
            const retryMessage = retryError instanceof Error ? retryError.message : String(retryError);
            entry.error = `background fill failed after retry: ${retryMessage}`.slice(0, 200);
            console.error(`[spmt] turso hydrate xp background fill failed after retry table=${table}: ${retryMessage}`);
          });
        }, HYDRATE_XP_FILL_RETRY_DELAY_MS);
        timer.unref();
      }
    })();
    break;
  }

  for (const table of ["spmt_user_profiles", "user_profiles"]) {
    if (!(await exists(db, table))) continue;
    const cols = await columns(db, table), userCol = cols.includes("user_id") ? "user_id" : cols.includes("userId") ? "userId" : undefined;
    if (!cols.includes("body") || !userCol) { report.tables[table] = { remote: 0, inserted: 0, skipped: 0, error: "expected user id + body" }; continue; }
    const hasUsername = cols.includes("username");
    const result = await db.execute(`SELECT ${ident(userCol)}${hasUsername ? ", username" : ""}, body FROM ${ident(table)}`, [], true);
    let inserted = 0, skipped = 0;
    for (const row of result.rows) {
      const userId = String(row[0] ?? "");
      if (!userId) continue;
      if (options.platform.getUserProfile(userId)) { skipped++; continue; }
      const body = parseBody(row[hasUsername ? 2 : 1]);
      if (!body) { skipped++; continue; }
      const username = String(hasUsername ? row[1] : body.username ?? "").trim().toLowerCase();
      if (!username || options.platform.getUserProfileByUsername?.(username)) { skipped++; continue; }
      options.platform.putUserProfile({ userId, username, displayName: String(body.displayName ?? username).slice(0, 120), tenantIds: Array.isArray(body.tenantIds) ? body.tenantIds.map(String) : [], createdAt: String(body.createdAt ?? now()), updatedAt: String(body.updatedAt ?? now()) });
      inserted++;
    }
    report.tables[table] = { remote: result.rows.length, inserted, skipped };
    break;
  }

  if (options.platform.getUserCredential && options.platform.putUserCredential) for (const table of ["spmt_user_credentials", "user_credentials"]) {
    if (!(await exists(db, table))) continue;
    const cols = await columns(db, table);
    if (!cols.includes("user_id") || !cols.includes("salt") || !cols.includes("password_hash")) { report.tables[table] = { remote: 0, inserted: 0, skipped: 0, error: "expected user_id + salt + password_hash" }; continue; }
    const result = await db.execute(`SELECT user_id, salt, password_hash FROM ${ident(table)}`, [], true);
    let inserted = 0, skipped = 0;
    for (const row of result.rows) {
      const userId = String(row[0] ?? ""), salt = String(row[1] ?? ""), hash = String(row[2] ?? "");
      if (!userId || !salt || !hash) { skipped++; continue; }
      if (options.platform.getUserCredential(userId)) { skipped++; continue; }
      options.platform.putUserCredential(userId, salt, hash);
      inserted++;
    }
    report.tables[table] = { remote: result.rows.length, inserted, skipped };
    break;
  }

  if (options.authority.getAccessSessionByTokenHash && options.authority.putAccessSession) for (const table of ["spmt_access_sessions", "access_sessions"]) {
    if (!(await exists(db, table))) continue;
    const cols = await columns(db, table);
    if (!cols.includes("id") || !cols.includes("body")) { report.tables[table] = { remote: 0, inserted: 0, skipped: 0, error: "expected id + body" }; continue; }
    const result = await db.execute(`SELECT id, body FROM ${ident(table)}`, [], true);
    let inserted = 0, skipped = 0;
    for (const row of result.rows) {
      const body = parseBody(row[1]);
      // Expired rows are useless, but revoked rows must come back: a logout
      // recorded only in the mirrored row must stay revoked after a restart.
      if (!body || typeof body.tokenHash !== "string" || typeof body.expiresAt !== "string" || body.expiresAt <= now()) { skipped++; continue; }
      if (options.authority.getAccessSessionByTokenHash(body.tokenHash)) { skipped++; continue; }
      options.authority.putAccessSession(body);
      inserted++;
    }
    report.tables[table] = { remote: result.rows.length, inserted, skipped };
    break;
  }

  if (options.authority.getRefreshTokenByTokenHash && options.authority.putRefreshToken) for (const table of ["spmt_refresh_tokens", "refresh_tokens"]) {
    if (!(await exists(db, table))) continue;
    const cols = await columns(db, table);
    if (!cols.includes("id") || !cols.includes("body")) { report.tables[table] = { remote: 0, inserted: 0, skipped: 0, error: "expected id + body" }; continue; }
    const result = await db.execute(`SELECT id, body FROM ${ident(table)}`, [], true);
    let inserted = 0, skipped = 0;
    for (const row of result.rows) {
      const body = parseBody(row[1]);
      if (!body || typeof body.tokenHash !== "string" || typeof body.expiresAt !== "string" || body.expiresAt <= now()) { skipped++; continue; }
      if (options.authority.getRefreshTokenByTokenHash(body.tokenHash)) { skipped++; continue; }
      options.authority.putRefreshToken(body);
      inserted++;
    }
    report.tables[table] = { remote: result.rows.length, inserted, skipped };
    break;
  }

  // The Twitch bot connections and the provider credentials they point at
  // restore by direct fill: neither table has a store-level put method.
  // Without this, the boot hydrate brought back the broadcaster's provider
  // link but never the bot connection the link exists to authorize, so the
  // first redeploy after a bot authorization silently un-authorized the
  // bot while the rest of the owner's identity state survived around it.
  if (options.databasePath) {
    const local = new DatabaseSync(options.databasePath, { timeout: 5000 });
    try {
      // Account setup / recovery tickets restore by the same direct fill:
      // the table has no store-level put on the hydrate interface, and a
      // ticket lost in a redeploy strands the account holder mid-recovery.
      // Rows restore verbatim, consumed ones included — consumption is
      // state inside the row and must survive, and expiry is enforced at
      // consume time, so an expired row restored verbatim stays unusable.
      await fillLocalTable(db, local, report, "spmt_account_setup_tickets", "account_setup_tickets", ["token_hash"], "CREATE TABLE IF NOT EXISTS account_setup_tickets(token_hash TEXT PRIMARY KEY,purpose TEXT NOT NULL,user_id TEXT NOT NULL,tenant_id TEXT NOT NULL,expires_at TEXT NOT NULL,used_at TEXT,body TEXT NOT NULL) STRICT");
      await fillLocalTable(db, local, report, "spmt_twitch_bot_connections", "twitch_bot_connections", ["tenant", "broadcaster"], "CREATE TABLE IF NOT EXISTS twitch_bot_connections(tenant TEXT NOT NULL,broadcaster TEXT NOT NULL,owner TEXT NOT NULL,channel TEXT NOT NULL,account TEXT NOT NULL,login TEXT NOT NULL,role TEXT NOT NULL,desired INTEGER NOT NULL,PRIMARY KEY(tenant,broadcaster))");
      await fillLocalTable(db, local, report, "spmt_provider_credentials", "provider_credentials", ["id"], "CREATE TABLE IF NOT EXISTS provider_credentials(id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, provider TEXT NOT NULL, provider_user_id TEXT NOT NULL, state TEXT NOT NULL, revision INTEGER NOT NULL, expires_at TEXT NOT NULL, refresh_owner TEXT, refresh_expires_at TEXT, sealed_credentials TEXT NOT NULL, updated_at TEXT NOT NULL, body TEXT NOT NULL, UNIQUE(tenant_id,provider,provider_user_id)) STRICT");
      // Foundation Batch 2 (Slice 21): Commlink's records restore by
      // the same direct fill. Conversations and messages are the
      // donor's layer-one durable mail — a restart that brought back
      // the owner's identity but not their Commlink mail was the same
      // loss shape as the bot authorization above. commlink_live_chat
      // restores as live-lane continuity only (the window, not the
      // archive — see the mirror entry in turso-sync.ts). The local
      // DDLs are the owning packages' own CREATE statements
      // (platform-data-sqlite, commlink-core), verbatim.
      await fillLocalTable(db, local, report, "spmt_commlink_conversations", "commlink_conversations", ["id"], "CREATE TABLE IF NOT EXISTS commlink_conversations(id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,participants TEXT NOT NULL,updated_at TEXT NOT NULL,body TEXT NOT NULL) STRICT");
      await fillLocalTable(db, local, report, "spmt_commlink_messages", "commlink_messages", ["id"], "CREATE TABLE IF NOT EXISTS commlink_messages(id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,conversation_id TEXT NOT NULL,recipients TEXT NOT NULL,text_search TEXT NOT NULL,created_at TEXT NOT NULL,body TEXT NOT NULL) STRICT");
      await fillLocalTable(db, local, report, "spmt_commlink_live_chat", "commlink_live_chat", ["id"], "CREATE TABLE IF NOT EXISTS commlink_live_chat(id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, provider TEXT NOT NULL, connection_id TEXT NOT NULL, channel_id TEXT NOT NULL, message_id TEXT NOT NULL, occurred_at TEXT NOT NULL, text TEXT NOT NULL, provider_user_id TEXT NOT NULL, canonical_user_id TEXT, username TEXT NOT NULL, body TEXT NOT NULL) STRICT");
    } finally {
      local.close();
    }
  }

  // Seed-era exports kept profile fields inside the users body and never
  // wrote a dedicated profiles table (the XP seed's source list has no
  // profiles table). Derive any still-missing profiles from those bodies
  // so recovered accounts come back with their usernames attached.
  if (profileHints.size) {
    let inserted = 0, skipped = 0;
    for (const [userId, body] of profileHints) {
      const username = String(body.username ?? "").trim().toLowerCase();
      if (!username || options.platform.getUserProfile(userId) || options.platform.getUserProfileByUsername?.(username)) { skipped++; continue; }
      options.platform.putUserProfile({ userId, username, displayName: String(body.displayName ?? username).slice(0, 120), tenantIds: Array.isArray(body.tenantIds) ? body.tenantIds.map(String) : [], createdAt: String(body.createdAt ?? now()), updatedAt: String(body.updatedAt ?? now()) });
      inserted++;
    }
    report.tables["user_profile_hints"] = { remote: profileHints.size, inserted, skipped };
  }
  report.durationMs = Date.now() - started;
  return report;
}

