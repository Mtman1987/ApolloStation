// Lounge queues/program/watch-state persistence (gap #15) via the Discord
// dev-store. HearMeOut keeps its broadcast program (music/movie queues),
// rooms, and watch-state in two SQLite files on Node 2's ephemeral /tmp —
// a redeploy wiped them. This module snapshots those files into the
// dev-store (MT sandbox only, same store as Movie Night) and restores them
// at boot before HearMeOut opens them, so queues/program/watch-state
// survive redeploys while Turso writes are quota-blocked.
//
// Lean by design: VACUUM INTO gives a consistent snapshot without touching
// HearMeOut code; the watcher only re-saves when a file actually changed;
// snapshots are size-capped so a runaway DB can never bloat the store.
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { devStoreEnabled, devStoreLoad, devStoreSaveNow } from "./dev-store.mjs";

export const LOUNGE_PERSISTENCE_STATUS_PATH =
  process.env.LOUNGE_PERSISTENCE_STATUS_PATH || "/tmp/lounge-persistence-status.json";
export const LOUNGE_SNAPSHOT_MAX_BYTES = 8 * 1024 * 1024;
const SQLITE_MAGIC = "SQLite format 3\0";

export function loungeStateFiles(env = process.env) {
  const roomsPath = env.HEARMEOUT_ROOM_DATABASE_PATH?.trim() || "/tmp/apollo-hearmeout-rooms.db";
  const watchPath = env.HEARMEOUT_WATCH_STATE_PATH?.trim()
    || join(dirname(roomsPath), "hearmeout-watch-state.sqlite");
  return [
    { key: "lounge:hearmeout-rooms", path: roomsPath, label: "queues/program/rooms" },
    { key: "lounge:hearmeout-watch-state", path: watchPath, label: "watch-state" },
  ];
}

const defaultBackend = { enabled: devStoreEnabled, load: devStoreLoad, save: devStoreSaveNow };

function writeStatus(status) {
  try { writeFileSync(LOUNGE_PERSISTENCE_STATUS_PATH, JSON.stringify(status)); } catch {}
}

// Restore each snapshot only when the live file is missing/empty (fresh
// container). An existing file is newer by definition and always wins.
// Never throws: persistence must degrade, not block the node.
export async function restoreLoungeState({ files = loungeStateFiles(), backend = defaultBackend, log = console } = {}) {
  const results = [];
  for (const file of files) {
    try {
      if (existsSync(file.path) && statSync(file.path).size > 0) {
        results.push({ key: file.key, action: "kept-live" });
        continue;
      }
      if (!backend.enabled) { results.push({ key: file.key, action: "disabled" }); continue; }
      const saved = await backend.load(file.key);
      if (!saved?.sqliteBase64) { results.push({ key: file.key, action: "no-snapshot" }); continue; }
      const bytes = Buffer.from(saved.sqliteBase64, "base64");
      if (!bytes.subarray(0, 16).toString("latin1").startsWith(SQLITE_MAGIC)) {
        throw new Error("snapshot is not a SQLite database");
      }
      mkdirSync(dirname(file.path), { recursive: true });
      const tmp = file.path + ".restore-tmp";
      writeFileSync(tmp, bytes, { mode: 0o600 });
      renameSync(tmp, file.path);
      log.info?.("[lounge-persistence] restored " + file.label + " (" + bytes.length + " bytes, saved " + (saved.savedAt || "unknown") + ")");
      results.push({ key: file.key, action: "restored", bytes: bytes.length, savedAt: saved.savedAt || null });
    } catch (error) {
      log.warn?.("[lounge-persistence] restore failed for " + file.key + ": " + error.message);
      results.push({ key: file.key, action: "error", error: error.message });
    }
  }
  writeStatus({ enabled: backend.enabled, restoredAt: new Date().toISOString(), results });
  return results;
}

const lastSavedHash = new Map();

function fileStamp(path) {
  let stamp = "";
  for (const suffix of ["", "-wal"]) {
    try { const s = statSync(path + suffix); stamp += suffix + ":" + s.size + ":" + s.mtimeMs + ";"; }
    catch { stamp += suffix + ":absent;"; }
  }
  return stamp;
}
const lastStamp = new Map();

// Snapshot changed files only. Returns per-file results; never throws.
export async function snapshotLoungeState({ files = loungeStateFiles(), backend = defaultBackend, log = console, force = false } = {}) {
  const results = [];
  for (const file of files) {
    try {
      if (!backend.enabled) { results.push({ key: file.key, action: "disabled" }); continue; }
      if (!existsSync(file.path) || statSync(file.path).size === 0) {
        results.push({ key: file.key, action: "no-file" }); continue;
      }
      const stamp = fileStamp(file.path);
      if (!force && lastStamp.get(file.key) === stamp) {
        results.push({ key: file.key, action: "unchanged" }); continue;
      }
      const tmp = file.path + ".snapshot-tmp";
      rmSync(tmp, { force: true });
      const db = new DatabaseSync(file.path, { readOnly: true, timeout: 5000 });
      try { db.exec("VACUUM INTO '" + tmp.replace(/'/g, "''") + "'"); } finally { db.close(); }
      const bytes = readFileSync(tmp);
      rmSync(tmp, { force: true });
      if (bytes.length > LOUNGE_SNAPSHOT_MAX_BYTES) {
        log.warn?.("[lounge-persistence] " + file.key + " snapshot " + bytes.length + " bytes exceeds cap; skipped");
        results.push({ key: file.key, action: "too-large", bytes: bytes.length });
        continue;
      }
      const hash = createHash("sha256").update(bytes).digest("hex");
      if (!force && lastSavedHash.get(file.key) === hash) {
        lastStamp.set(file.key, stamp);
        results.push({ key: file.key, action: "unchanged" }); continue;
      }
      const savedAt = new Date().toISOString();
      await backend.save(file.key, { schemaVersion: 1, savedAt, bytes: bytes.length, sha256: hash, sqliteBase64: bytes.toString("base64") });
      lastSavedHash.set(file.key, hash);
      lastStamp.set(file.key, stamp);
      log.info?.("[lounge-persistence] saved " + file.label + " (" + bytes.length + " bytes)");
      results.push({ key: file.key, action: "saved", bytes: bytes.length, savedAt });
    } catch (error) {
      log.warn?.("[lounge-persistence] snapshot failed for " + file.key + ": " + error.message);
      results.push({ key: file.key, action: "error", error: error.message });
    }
  }
  const prior = (() => { try { return JSON.parse(readFileSync(LOUNGE_PERSISTENCE_STATUS_PATH, "utf8")); } catch { return {}; } })();
  writeStatus({ ...prior, enabled: backend.enabled, lastSnapshotAt: new Date().toISOString(), snapshotResults: results });
  return results;
}

// Watcher entry: LOUNGE_PERSISTENCE_WATCH=1 node scripts/hostless/lounge-persistence.mjs
// (the Node 2 supervisor passes no argv, so the env flag is the switch; the
// restore path in start-node.mjs imports this module without the flag).
// First snapshot after 30s (let HearMeOut create/open its DBs), then every
// 2 minutes, changed files only. Stays alive when disabled so the fail-fast
// supervisor never takes Node 2 down over persistence config.
if (process.env.LOUNGE_PERSISTENCE_WATCH === "1") {
  const intervalMs = Number(process.env.LOUNGE_PERSISTENCE_INTERVAL_MS || 120000);
  console.info("[lounge-persistence] watcher " + (devStoreEnabled ? "enabled (dev-store, MT sandbox)" : "disabled (no DISCORD_BOT_TOKEN)") +
    "; snapshot every " + Math.round(intervalMs / 1000) + "s when changed");
  const run = () => { snapshotLoungeState().catch((error) => console.warn("[lounge-persistence] " + error.message)); };
  setTimeout(run, 30000).unref?.();
  setInterval(run, intervalMs);
}
