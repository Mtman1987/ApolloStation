import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { AesGcmAppSettingsSecretCodec, AppFoundationError, AppSettingsService, SqliteAppPrivateDatabase, appPrivateMigrationChecksum } from "../packages/app-foundation/dist/index.js";

const at = "2027-01-02T14:04:09.000Z";
const manifest = { schemaVersion: 1, appId: "streamweaver", dataset: "tenant-config", classification: "private-authority", owner: "streamweaver", retention: "until tenant deletion", maximumBytes: 16 * 1024 * 1024, recovery: "checkpoint, backup, restore, then integrity check" };
const definition = { schemaVersion: 1, appId: "streamweaver", settingsVersion: 2, subject: "user", fields: [
  { key: "commands.enabled", label: "Commands", description: "Enable tenant chat commands.", type: "boolean", sensitive: false, defaultValue: true },
  { key: "response.maximum", label: "Maximum length", description: "Maximum response characters.", type: "number", sensitive: false, defaultValue: 500, minimum: 100, maximum: 2000 },
  { key: "provider.key", label: "Provider key", description: "Optional app-owned provider secret.", type: "string", sensitive: true, required: true },
] };
const codec = () => new AesGcmAppSettingsSecretCodec(Buffer.alloc(32, 7));
function scratch(fn) {
  const dir = mkdtempSync(join(tmpdir(), "spmt-app-settings-"));
  try { return fn(join(dir, "app.sqlite")); } finally { rmSync(dir, { recursive: true, force: true }); }
}
const migration = (version, name, source) => ({ version, name, checksum: appPrivateMigrationChecksum(source), up(database) { database.exec(source); } });

test("redacted read and values-only patch never decrypt stored secrets", () => scratch((path) => {
  let database = new SqliteAppPrivateDatabase(path, manifest, [], () => at);
  const settings = new AppSettingsService(definition, database, codec(), () => at);
  const changed = settings.patch("tenant-a", "user-a", { schemaVersion: 1, expectedRevision: 0, values: { "response.maximum": 800 }, secrets: { "provider.key": "secret-provider-value" } });
  assert.deepEqual(changed.configuredSecretKeys, ["provider.key"]);
  assert.doesNotMatch(JSON.stringify(changed), /secret-provider-value/);
  database.close();

  // Restart with no codec configured: the public document and a
  // values-only patch still work, secret roads refuse plainly.
  database = new SqliteAppPrivateDatabase(path, manifest, [], () => at);
  const redacted = new AppSettingsService(definition, database, undefined, () => at);
  const document = redacted.read("tenant-a", "user-a");
  assert.equal(document.values["response.maximum"], 800);
  assert.deepEqual(document.configuredSecretKeys, ["provider.key"]);
  assert.doesNotMatch(JSON.stringify(document), /secret-provider-value/);
  const patched = redacted.patch("tenant-a", "user-a", { schemaVersion: 1, expectedRevision: 1, values: { "commands.enabled": false } });
  assert.equal(patched.revision, 2);
  assert.deepEqual(patched.configuredSecretKeys, ["provider.key"]);
  assert.throws(() => redacted.readSecrets("tenant-a", "user-a"), (error) => error instanceof AppFoundationError && error.code === "secrets_unavailable");
  assert.throws(() => redacted.patch("tenant-a", "user-a", { schemaVersion: 1, expectedRevision: 2, secrets: { "provider.key": "replacement" } }), (error) => error instanceof AppFoundationError && error.code === "secrets_unavailable");
  // Two subjects stay isolated, and defaults hold for the untouched one.
  assert.equal(redacted.read("tenant-a", "user-b").revision, 0);
  assert.equal(redacted.read("tenant-a", "user-b").values["commands.enabled"], true);
  database.close();

  // The secret itself survived the codec-less patch untouched.
  database = new SqliteAppPrivateDatabase(path, manifest, [], () => at);
  const restored = new AppSettingsService(definition, database, codec(), () => at);
  assert.equal(restored.readSecrets("tenant-a", "user-a")["provider.key"], "secret-provider-value");
  assert.equal(restored.read("tenant-a", "user-a").values["commands.enabled"], false);
  database.close();
}));

test("newer stored settings version refuses instead of reinterpreting, unknown values survive a patch", () => scratch((path) => {
  const database = new SqliteAppPrivateDatabase(path, manifest, [], () => at);
  const settings = new AppSettingsService(definition, database, codec(), () => at);
  settings.patch("tenant-a", "user-a", { schemaVersion: 1, expectedRevision: 0, secrets: { "provider.key": "secret-provider-value" } });
  // Simulate a newer build's row: version 3 with a field this build lacks.
  const raw = new DatabaseSync(path);
  const row = raw.prepare("SELECT body FROM app_settings").get();
  const body = JSON.parse(row.body);
  body.values["future.field"] = "keep-me";
  raw.prepare("UPDATE app_settings SET body=?").run(JSON.stringify(body));
  const patched = settings.patch("tenant-a", "user-a", { schemaVersion: 1, expectedRevision: 1, values: { "response.maximum": 900 } });
  assert.equal("future.field" in patched.values, false);
  assert.equal(JSON.parse(raw.prepare("SELECT body FROM app_settings").get().body).values["future.field"], "keep-me");
  const newer = JSON.parse(raw.prepare("SELECT body FROM app_settings").get().body);
  newer.settingsVersion = 3;
  raw.prepare("UPDATE app_settings SET body=?").run(JSON.stringify(newer));
  raw.close();
  assert.throws(() => settings.read("tenant-a", "user-a"), (error) => error instanceof AppFoundationError && error.code === "conflict" && /newer than this build/.test(error.message));
  assert.throws(() => settings.patch("tenant-a", "user-a", { schemaVersion: 1, expectedRevision: 2, values: { "response.maximum": 1000 } }), (error) => error instanceof AppFoundationError && error.code === "conflict");
  database.close();
}));

test("stored body identity and revision regression are refused", () => scratch((path) => {
  const database = new SqliteAppPrivateDatabase(path, manifest, [], () => at);
  const settings = new AppSettingsService(definition, database, codec(), () => at);
  settings.patch("tenant-a", "user-a", { schemaVersion: 1, expectedRevision: 0, secrets: { "provider.key": "secret-provider-value" } });
  const stored = database.get("streamweaver", "tenant-a", "user", "user-a");
  assert.throws(() => database.put({ ...stored, values: { "response.maximum": 100 } }), (error) => error instanceof AppFoundationError && error.code === "conflict");
  const raw = new DatabaseSync(path);
  const body = JSON.parse(raw.prepare("SELECT body FROM app_settings").get().body);
  body.subjectId = "user-b";
  raw.prepare("UPDATE app_settings SET body=?").run(JSON.stringify(body));
  raw.close();
  assert.throws(() => settings.read("tenant-a", "user-a"), (error) => error instanceof AppFoundationError && error.code === "invalid" && /does not match its row identity/.test(error.message));
  database.close();
}));

test("migrations only append: rollback, backfill, duplicate names, and rewritten checksums refuse", () => scratch((path) => {
  const first = migration(1, "tenant-personas", "CREATE TABLE tenant_personas(id TEXT PRIMARY KEY) STRICT");
  const second = migration(2, "persona-notes", "CREATE TABLE persona_notes(id TEXT PRIMARY KEY) STRICT");
  let database = new SqliteAppPrivateDatabase(path, manifest, [first, second], () => at);
  assert.deepEqual(database.migrationHistory().map((record) => record.version), [1, 2]);
  const checkpoint = database.checkpoint();
  assert.equal(checkpoint.integrity, true);
  assert.ok(checkpoint.bytes > 0 && checkpoint.withinMaximumBytes);
  database.close();

  // Older code that does not know an applied migration refuses to open.
  assert.throws(() => new SqliteAppPrivateDatabase(path, manifest, [first], () => at), (error) => error instanceof AppFoundationError && error.code === "conflict" && /not in this build/.test(error.message));
  // A rewritten applied migration still refuses.
  assert.throws(() => new SqliteAppPrivateDatabase(path, manifest, [first, { ...second, checksum: "0".repeat(64) }], () => at), (error) => error instanceof AppFoundationError && error.code === "conflict");
  // Duplicate names refuse before anything applies.
  assert.throws(() => new SqliteAppPrivateDatabase(path, manifest, [first, second, migration(3, "tenant-personas", "CREATE TABLE other(id TEXT) STRICT")], () => at), (error) => error instanceof AppFoundationError && error.code === "invalid");

  // Backfill below the applied maximum refuses on a database that
  // applied version 2 first.
  const dir = mkdtempSync(join(tmpdir(), "spmt-app-settings-backfill-"));
  try {
    const other = join(dir, "app.sqlite");
    database = new SqliteAppPrivateDatabase(other, manifest, [second], () => at);
    database.close();
    assert.throws(() => new SqliteAppPrivateDatabase(other, manifest, [first, second], () => at), (error) => error instanceof AppFoundationError && error.code === "conflict" && /backfilled/.test(error.message));
    // The refused opens left the database usable by the right build.
    database = new SqliteAppPrivateDatabase(other, manifest, [second], () => at);
    assert.equal(database.integrityCheck(), true);
    database.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
}));

test("dataset maximumBytes is enforced on settings writes and reported at checkpoint", () => scratch((path) => {
  const tiny = { ...manifest, maximumBytes: 1024 };
  const database = new SqliteAppPrivateDatabase(path, tiny, [], () => at);
  const settings = new AppSettingsService(definition, database, codec(), () => at);
  assert.throws(() => settings.patch("tenant-a", "user-a", { schemaVersion: 1, expectedRevision: 0, secrets: { "provider.key": "secret-provider-value" } }), (error) => error instanceof AppFoundationError && error.code === "invalid" && /over its 1024 byte maximum/.test(error.message));
  const checkpoint = database.checkpoint();
  assert.equal(checkpoint.withinMaximumBytes, false);
  assert.equal(checkpoint.maximumBytes, 1024);
  database.close();
}));
