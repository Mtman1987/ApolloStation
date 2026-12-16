import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { restoreLoungeState, snapshotLoungeState } from "../scripts/hostless/lounge-persistence.mjs";

const silent = { info: () => {}, warn: () => {} };

function fakeBackend() {
  const store = new Map();
  return {
    enabled: true,
    store,
    load: async (key) => store.get(key) ?? null,
    save: async (key, value) => { store.set(key, value); return "msg-1"; },
  };
}

test("queues/program/watch-state snapshot -> wipe -> restore round-trip", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lounge-persist-"));
  try {
    const rooms = join(dir, "rooms.db");
    const watch = join(dir, "watch.sqlite");
    const db = new DatabaseSync(rooms);
    db.exec("CREATE TABLE hmo_program(id TEXT PRIMARY KEY, body TEXT); INSERT INTO hmo_program VALUES('main', '{\"queue\":[\"song-a\",\"movie-b\"]}')");
    db.close();
    const wdb = new DatabaseSync(watch);
    wdb.exec("CREATE TABLE hmo_watch_series_progress(body TEXT); INSERT INTO hmo_watch_series_progress VALUES('{\"nextEpisodeNumber\":3}')");
    wdb.close();

    const files = [
      { key: "lounge:test-rooms", path: rooms, label: "rooms" },
      { key: "lounge:test-watch", path: watch, label: "watch" },
    ];
    const backend = fakeBackend();
    const saved = await snapshotLoungeState({ files, backend, log: silent, force: true });
    assert.deepEqual(saved.map((r) => r.action), ["saved", "saved"]);

    // Unchanged files are not re-saved (min-max: no Discord edit churn).
    const again = await snapshotLoungeState({ files, backend, log: silent });
    assert.deepEqual(again.map((r) => r.action), ["unchanged", "unchanged"]);

    // Simulate redeploy: /tmp wiped.
    rmSync(rooms); rmSync(watch);
    const restored = await restoreLoungeState({ files, backend, log: silent });
    assert.deepEqual(restored.map((r) => r.action), ["restored", "restored"]);

    const check = new DatabaseSync(rooms, { readOnly: true });
    assert.equal(check.prepare("SELECT body FROM hmo_program WHERE id='main'").get().body, '{"queue":["song-a","movie-b"]}');
    check.close();

    // A live file always wins over the snapshot.
    const kept = await restoreLoungeState({ files, backend, log: silent });
    assert.deepEqual(kept.map((r) => r.action), ["kept-live", "kept-live"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("restore rejects a non-SQLite snapshot and never throws", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lounge-persist-"));
  try {
    const path = join(dir, "rooms.db");
    const backend = fakeBackend();
    backend.store.set("lounge:bad", { sqliteBase64: Buffer.from("not a database").toString("base64") });
    const results = await restoreLoungeState({
      files: [{ key: "lounge:bad", path, label: "rooms" }], backend, log: silent,
    });
    assert.equal(results[0].action, "error");
    assert.equal(existsSync(path), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("disabled backend degrades without touching files", async () => {
  const backend = { enabled: false, load: async () => null, save: async () => {} };
  const files = [{ key: "lounge:x", path: "/tmp/does-not-exist-lounge.db", label: "x" }];
  assert.equal((await restoreLoungeState({ files, backend, log: silent }))[0].action, "disabled");
  assert.equal((await snapshotLoungeState({ files, backend, log: silent }))[0].action, "disabled");
  writeFileSync("/tmp/does-not-exist-lounge.db", "");
  rmSync("/tmp/does-not-exist-lounge.db", { force: true });
});
