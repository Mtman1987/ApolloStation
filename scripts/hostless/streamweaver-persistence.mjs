// StreamWeaver runtime-database persistence via the Discord dev-store.
// StreamWeaver keeps each tenant's installed command flows, persona
// settings, automation configuration, runtime settings and economy state
// in one SQLite file (STREAMWEAVER_DATABASE_PATH). The donor kept the same
// configuration as files on the streamer's own PC disk, where it survived
// every restart by construction. On Node 2 the file sits on ephemeral
// /tmp, so every redeploy erased it: the Chat Gateway worker then booted
// to an empty store ("0 configured tenant(s), 0 command(s)") and no chat
// command or persona summon could ever fire, even with the Twitch bot
// connected. This module snapshots the file into the dev-store (MT
// sandbox, the same lane as the Lounge state) and restores it at boot
// before the gateway worker or the StreamWeaver web host opens it, so a
// streamer's commands and persona survive redeploys while Turso writes
// are quota-blocked.
//
// Lean by design, mirroring lounge-persistence.mjs: VACUUM INTO gives a
// consistent snapshot without touching StreamWeaver code; the watcher
// only re-saves when the file actually changed; snapshots are
// size-capped so a runaway DB can never bloat the store. Sandbox-named
// databases are never snapshotted (they are throwaway by definition).
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { basename, dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { devStoreEnabled, devStoreLoad, devStoreSaveNow } from "./dev-store.mjs";

export const STREAMWEAVER_PERSISTENCE_STATUS_PATH =
  process.env.STREAMWEAVER_PERSISTENCE_STATUS_PATH || "/tmp/streamweaver-persistence-status.json";
export const STREAMWEAVER_SNAPSHOT_MAX_BYTES = 8 * 1024 * 1024;
const SQLITE_MAGIC = "SQLite format 3\0";

export function streamweaverStateFiles(env = process.env) {
  const path = env.STREAMWEAVER_DATABASE_PATH?.trim();
  if (!path) return [];
  if (basename(path).toLowerCase().includes("sandbox")) return [];
  return [
    { key: "streamweaver:runtime-database", path, label: "StreamWeaver runtime database" },
  ];
}

const defaultBackend = { enabled: devStoreEnabled, load: devStoreLoad, save: devStoreSaveNow };

function writeStatus(status) {
  try { writeFileSync(STREAMWEAVER_PERSISTENCE_STATUS_PATH, JSON.stringify(status)); } catch {}
}

// Restore the snapshot only when the live file is missing/empty (fresh
// container). An existing file is newer by definition and always wins.
// Never throws: persistence must degrade, not block the node.
export async function restoreStreamWeaverState({ files = streamweaverStateFiles(), backend = defaultBackend, log = console } = {}) {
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
      log.info?.("[streamweaver-persistence] restored " + file.label + " (" + bytes.length + " bytes, saved " + (saved.savedAt || "unknown") + ")");
      results.push({ key: file.key, action: "restored", bytes: bytes.length, savedAt: saved.savedAt || null });
    } catch (error) {
      log.warn?.("[streamweaver-persistence] restore failed for " + file.key + ": " + error.message);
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

// Snapshot the file when it changed. Returns per-file results; never throws.
export async function snapshotStreamWeaverState({ files = streamweaverStateFiles(), backend = defaultBackend, log = console, force = false } = {}) {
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
      if (bytes.length > STREAMWEAVER_SNAPSHOT_MAX_BYTES) {
        log.warn?.("[streamweaver-persistence] " + file.key + " snapshot " + bytes.length + " bytes exceeds cap; skipped");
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
      log.info?.("[streamweaver-persistence] saved " + file.label + " (" + bytes.length + " bytes)");
      results.push({ key: file.key, action: "saved", bytes: bytes.length, savedAt });
    } catch (error) {
      log.warn?.("[streamweaver-persistence] snapshot failed for " + file.key + ": " + error.message);
      results.push({ key: file.key, action: "error", error: error.message });
    }
  }
  const prior = (() => { try { return JSON.parse(readFileSync(STREAMWEAVER_PERSISTENCE_STATUS_PATH, "utf8")); } catch { return {}; } })();
  writeStatus({ ...prior, enabled: backend.enabled, lastSnapshotAt: new Date().toISOString(), snapshotResults: results });
  return results;
}

// Watcher entry: STREAMWEAVER_PERSISTENCE_WATCH=1 node scripts/hostless/streamweaver-persistence.mjs
// (the Node 2 supervisor passes no argv, so the env flag is the switch; the
// restore path in start-node.mjs imports this module without the flag).
// First snapshot after 30s (let the gateway/web host create/open the DB),
// then every 2 minutes, changed file only. Stays alive when disabled so
// the fail-fast supervisor never takes Node 2 down over persistence config.
if (process.env.STREAMWEAVER_PERSISTENCE_WATCH === "1") {
  const files = streamweaverStateFiles();
  const intervalMs = Number(process.env.STREAMWEAVER_PERSISTENCE_INTERVAL_MS || 120000);
  console.info("[streamweaver-persistence] watcher " + (devStoreEnabled ? "enabled (dev-store, MT sandbox)" : "disabled (no DISCORD_BOT_TOKEN)") +
    "; " + files.length + " file(s) configured; snapshot every " + Math.round(intervalMs / 1000) + "s when changed");
  const run = () => { snapshotStreamWeaverState().catch((error) => console.warn("[streamweaver-persistence] " + error.message)); };
  setTimeout(run, 30000).unref?.();
  setInterval(run, intervalMs);
}
