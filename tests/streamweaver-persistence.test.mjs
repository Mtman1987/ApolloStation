import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  restoreStreamWeaverState,
  snapshotStreamWeaverState,
  streamweaverStateFiles,
} from "../scripts/hostless/streamweaver-persistence.mjs";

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

test("runtime database snapshot -> wipe -> restore round-trip keeps tenant configuration", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sw-persist-"));
  try {
    const path = join(dir, "apollo-streamweaver.sqlite");
    const db = new DatabaseSync(path);
    db.exec("CREATE TABLE sw_automation_config(tenant TEXT PRIMARY KEY, body TEXT NOT NULL, updated_at TEXT NOT NULL)");
    db.prepare("INSERT INTO sw_automation_config(tenant, body, updated_at) VALUES(?, ?, ?)").run("spacemountainlive", '{"commands":["!hello"]}', "2026-12-27T00:00:00.000Z");
    db.exec("CREATE TABLE sw_persona_settings(tenant TEXT PRIMARY KEY, body TEXT NOT NULL)");
    db.prepare("INSERT INTO sw_persona_settings(tenant, body) VALUES(?, ?)").run("spacemountainlive", '{"displayName":"Athena"}');
    db.close();

    const files = [{ key: "streamweaver:test-runtime", path, label: "runtime" }];
    const backend = fakeBackend();
    const saved = await snapshotStreamWeaverState({ files, backend, log: silent, force: true });
    assert.deepEqual(saved.map((r) => r.action), ["saved"]);

    // Unchanged file is not re-saved (min-max: no Discord edit churn).
    const again = await snapshotStreamWeaverState({ files, backend, log: silent });
    assert.deepEqual(again.map((r) => r.action), ["unchanged"]);

    // Simulate redeploy: /tmp wiped, fresh container.
    rmSync(path);
    const restored = await restoreStreamWeaverState({ files, backend, log: silent });
    assert.deepEqual(restored.map((r) => r.action), ["restored"]);

    const check = new DatabaseSync(path, { readOnly: true });
    assert.equal(
      check.prepare("SELECT body FROM sw_automation_config WHERE tenant='spacemountainlive'").get().body,
      '{"commands":["!hello"]}',
    );
    assert.equal(
      check.prepare("SELECT body FROM sw_persona_settings WHERE tenant='spacemountainlive'").get().body,
      '{"displayName":"Athena"}',
    );
    check.close();

    // A live file always wins over the snapshot.
    const kept = await restoreStreamWeaverState({ files, backend, log: silent });
    assert.deepEqual(kept.map((r) => r.action), ["kept-live"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("restore rejects a non-SQLite snapshot and never throws", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sw-persist-"));
  try {
    const path = join(dir, "apollo-streamweaver.sqlite");
    const backend = fakeBackend();
    backend.store.set("streamweaver:bad", { sqliteBase64: Buffer.from("not a database").toString("base64") });
    const results = await restoreStreamWeaverState({
      files: [{ key: "streamweaver:bad", path, label: "runtime" }], backend, log: silent,
    });
    assert.equal(results[0].action, "error");
    assert.equal(existsSync(path), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("disabled backend degrades without touching files", async () => {
  const backend = { enabled: false, load: async () => null, save: async () => {} };
  const files = [{ key: "streamweaver:x", path: "/tmp/does-not-exist-sw.db", label: "x" }];
  assert.equal((await restoreStreamWeaverState({ files, backend, log: silent }))[0].action, "disabled");
  assert.equal((await snapshotStreamWeaverState({ files, backend, log: silent }))[0].action, "disabled");
});

test("state files follow STREAMWEAVER_DATABASE_PATH and skip sandbox databases", () => {
  assert.deepEqual(streamweaverStateFiles({}), []);
  assert.deepEqual(streamweaverStateFiles({ STREAMWEAVER_DATABASE_PATH: "  " }), []);
  assert.deepEqual(streamweaverStateFiles({ STREAMWEAVER_DATABASE_PATH: "/tmp/apollo-streamweaver-sandbox.sqlite" }), []);
  const files = streamweaverStateFiles({ STREAMWEAVER_DATABASE_PATH: "/tmp/apollo-streamweaver.sqlite" });
  assert.equal(files.length, 1);
  assert.equal(files[0].path, "/tmp/apollo-streamweaver.sqlite");
  assert.equal(files[0].key, "streamweaver:runtime-database");
});
