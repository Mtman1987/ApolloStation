import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import {
  assertAppSettingsDefinitionV1,
  type AppSettingsDefinitionV1,
  type AppSettingsDocumentV1,
  type AppSettingsFieldV1,
  type AppSettingsPatchV1,
  type AppSettingsSubjectV1,
} from "@spmt/contracts";

export type AppPrivateDatasetClassV1 = "private-authority" | "cache" | "staging" | "outbox";
export interface AppPrivateDatasetManifestV1 {
  schemaVersion: 1;
  appId: string;
  dataset: string;
  classification: AppPrivateDatasetClassV1;
  owner: string;
  retention: string;
  maximumBytes: number;
  recovery: string;
}
export interface AppPrivateMigrationV1 { version: number; name: string; checksum: string; up(database: DatabaseSync): void; }
export interface AppPrivateMigrationRecordV1 { version: number; name: string; checksum: string; appliedAt: string; }

interface StoredSettingsV1 {
  appId: string;
  tenantId: string;
  subject: AppSettingsSubjectV1;
  subjectId: string;
  settingsVersion: number;
  revision: number;
  values: Record<string, boolean | string | number>;
  sealedSecrets?: string;
  secretKeys?: string[];
  updatedAt: string;
}

export interface AppSettingsStoreV1 {
  transaction<T>(work: () => T): T;
  get(appId: string, tenantId: string, subject: AppSettingsSubjectV1, subjectId: string): StoredSettingsV1 | undefined;
  put(value: StoredSettingsV1): void;
}
export interface AppSettingsSecretCodecV1 { seal(value: Record<string, string>): string; open(value: string): Record<string, string>; }

export class AppFoundationError extends Error {
  constructor(readonly code: "invalid" | "conflict" | "secrets_unavailable", message: string) { super(message); this.name = "AppFoundationError"; }
}

export class AesGcmAppSettingsSecretCodec implements AppSettingsSecretCodecV1 {
  private readonly key: Buffer;
  constructor(key: Uint8Array) { if (key.byteLength !== 32) throw new AppFoundationError("invalid", "App settings encryption key must be 32 bytes"); this.key = Buffer.from(key); }
  seal(value: Record<string, string>) { const iv = randomBytes(12), cipher = createCipheriv("aes-256-gcm", this.key, iv), encrypted = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]); return `${iv.toString("base64url")}.${cipher.getAuthTag().toString("base64url")}.${encrypted.toString("base64url")}`; }
  open(value: string) { const [iv, tag, encrypted] = value.split("."); if (!iv || !tag || !encrypted) throw new AppFoundationError("invalid", "Stored app settings secrets are invalid"); try { const decipher = createDecipheriv("aes-256-gcm", this.key, Buffer.from(iv, "base64url")); decipher.setAuthTag(Buffer.from(tag, "base64url")); const parsed = JSON.parse(Buffer.concat([decipher.update(Buffer.from(encrypted, "base64url")), decipher.final()]).toString("utf8")); return secretRecord(parsed); } catch (error) { if (error instanceof AppFoundationError) throw error; throw new AppFoundationError("invalid", "Stored app settings secrets could not be decrypted"); } }
}

export class AppSettingsService {
  readonly definition: AppSettingsDefinitionV1;
  private readonly fields: Map<string, AppSettingsFieldV1>;
  constructor(definition: AppSettingsDefinitionV1, private readonly store: AppSettingsStoreV1, private readonly secrets?: AppSettingsSecretCodecV1, private readonly now: () => string = () => new Date().toISOString()) { this.definition = structuredClone(assertAppSettingsDefinitionV1(definition)); this.fields = new Map(this.definition.fields.map((field) => [field.key, field])); }

  read(tenantId: string, subjectId: string): AppSettingsDocumentV1 { const normalizedTenant = id(tenantId, "tenantId"), normalizedSubject = id(subjectId, "subjectId"), stored = this.store.get(this.definition.appId, normalizedTenant, this.definition.subject, normalizedSubject); return this.document(stored ?? this.initial(normalizedTenant, normalizedSubject)); }

  patch(tenantId: string, subjectId: string, patch: AppSettingsPatchV1): AppSettingsDocumentV1 {
    if (patch.schemaVersion !== 1 || !Number.isSafeInteger(patch.expectedRevision) || patch.expectedRevision < 0) throw new AppFoundationError("invalid", "App settings patch is invalid");
    const normalizedTenant = id(tenantId, "tenantId"), normalizedSubject = id(subjectId, "subjectId");
    return this.store.transaction(() => {
      const current = this.store.get(this.definition.appId, normalizedTenant, this.definition.subject, normalizedSubject) ?? this.initial(normalizedTenant, normalizedSubject);
      this.assertSettingsVersion(current);
      if (current.revision !== patch.expectedRevision) throw new AppFoundationError("conflict", `App settings revision is ${current.revision}, not ${patch.expectedRevision}`);
      const values = { ...this.defaults(), ...current.values };
      for (const [key, value] of Object.entries(patch.values ?? {})) { const field = this.field(key, false); if (value === null) delete values[key]; else values[key] = validateValue(field, value); }
      // A values-only patch never decrypts stored secrets: presence is
      // tracked by secretKeys so the redacted road works without the codec.
      let sealedSecrets = current.sealedSecrets, secretKeys = this.secretKeys(current);
      if (patch.secrets) { const codec = this.requireSecrets(); const secretValues = sealedSecrets ? codec.open(sealedSecrets) : {}; for (const [key, value] of Object.entries(patch.secrets)) { this.field(key, true); if (value === null) delete secretValues[key]; else secretValues[key] = validateSecret(value); } secretKeys = Object.keys(secretValues).sort(); sealedSecrets = secretKeys.length ? codec.seal(secretValues) : undefined; }
      this.required(values, new Set(secretKeys));
      const now = iso(this.now(), "settings clock");
      // Preserve stored values this definition does not know (a field a
      // newer settings version added, or one this version removed) so a
      // patch never silently destroys rollback data; the public document
      // still shows only defined non-sensitive fields.
      const preserved: Record<string, boolean | string | number> = {}; for (const [key, value] of Object.entries(current.values)) if (!this.fields.has(key)) preserved[key] = value;
      const { sealedSecrets: _sealed, secretKeys: _keys, ...currentRest } = current;
      const next: StoredSettingsV1 = { ...currentRest, settingsVersion: this.definition.settingsVersion, revision: current.revision + 1, values: { ...preserved, ...explicit(values, this.definition.fields) }, ...(sealedSecrets ? { sealedSecrets, secretKeys } : {}), updatedAt: now };
      this.store.put(next); return this.document(next);
    });
  }

  readSecrets(tenantId: string, subjectId: string): Record<string, string> { const stored = this.store.get(this.definition.appId, id(tenantId, "tenantId"), this.definition.subject, id(subjectId, "subjectId")); return stored?.sealedSecrets ? this.requireSecrets().open(stored.sealedSecrets) : {}; }
  private initial(tenantId: string, subjectId: string): StoredSettingsV1 { return { appId: this.definition.appId, tenantId, subject: this.definition.subject, subjectId, settingsVersion: this.definition.settingsVersion, revision: 0, values: this.defaults(), updatedAt: iso(this.now(), "settings clock") }; }
  private defaults() { const values: Record<string, boolean | string | number> = {}; for (const field of this.definition.fields) if (!field.sensitive && field.defaultValue !== undefined) values[field.key] = validateValue(field, field.defaultValue); return values; }
  private assertSettingsVersion(value: StoredSettingsV1) { if (value.settingsVersion > this.definition.settingsVersion) throw new AppFoundationError("conflict", `Stored app settings are version ${value.settingsVersion}, newer than this build's version ${this.definition.settingsVersion}; refusing to reinterpret them`); }
  private secretKeys(value: StoredSettingsV1): string[] { if (value.secretKeys) return [...value.secretKeys].sort(); if (value.sealedSecrets) return Object.keys(this.requireSecrets().open(value.sealedSecrets)).sort(); return []; }
  private document(value: StoredSettingsV1): AppSettingsDocumentV1 { this.assertSettingsVersion(value); return { schemaVersion: 1, appId: value.appId, tenantId: value.tenantId, subject: value.subject, subjectId: value.subjectId, settingsVersion: this.definition.settingsVersion, revision: value.revision, values: explicit({ ...this.defaults(), ...value.values }, this.definition.fields), configuredSecretKeys: this.secretKeys(value), updatedAt: value.updatedAt }; }
  private field(key: string, sensitive: boolean) { const field = this.fields.get(id(key, "settings key")); if (!field || field.sensitive !== sensitive) throw new AppFoundationError("invalid", `${key} is not a ${sensitive ? "secret" : "public"} setting for ${this.definition.appId}`); return field; }
  private required(values: Record<string, boolean | string | number>, secretKeys: Set<string>) { for (const field of this.definition.fields) if (field.required && (field.sensitive ? !secretKeys.has(field.key) : values[field.key] === undefined)) throw new AppFoundationError("invalid", `${field.key} is required`); }
  private requireSecrets() { if (!this.secrets) throw new AppFoundationError("secrets_unavailable", "Encrypted app settings storage is not configured"); return this.secrets; }
}

export class SqliteAppPrivateDatabase implements AppSettingsStoreV1 {
  private readonly db: DatabaseSync;
  private depth = 0;
  readonly manifest: AppPrivateDatasetManifestV1;
  constructor(path: string, manifest: AppPrivateDatasetManifestV1, migrations: AppPrivateMigrationV1[] = [], private readonly now: () => string = () => new Date().toISOString()) {
    if (!path) throw new AppFoundationError("invalid", "App-private database path is required");
    this.manifest = validateDataset(manifest);
    this.db = new DatabaseSync(path, { timeout: 5000 });
    try {
      this.db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;");
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS app_private_migrations(version INTEGER PRIMARY KEY,name TEXT NOT NULL,checksum TEXT NOT NULL,applied_at TEXT NOT NULL) STRICT;
        CREATE TABLE IF NOT EXISTS app_settings(app_id TEXT NOT NULL,tenant_id TEXT NOT NULL,subject TEXT NOT NULL,subject_id TEXT NOT NULL,revision INTEGER NOT NULL,updated_at TEXT NOT NULL,body TEXT NOT NULL,PRIMARY KEY(app_id,tenant_id,subject,subject_id)) STRICT;
        CREATE INDEX IF NOT EXISTS app_settings_tenant ON app_settings(tenant_id,app_id,subject,subject_id);
      `);
      this.applyMigrations(migrations);
    } catch (error) { try { this.db.close(); } catch { /* already closed */ } throw error; }
  }
  close() { this.db.close(); }
  transaction<T>(work: () => T): T { if (this.depth > 0) return work(); this.db.exec("BEGIN IMMEDIATE"); this.depth++; try { const result = work(); this.db.exec("COMMIT"); return result; } catch (error) { this.db.exec("ROLLBACK"); throw error; } finally { this.depth--; } }
  get(appId: string, tenantId: string, subject: AppSettingsSubjectV1, subjectId: string) {
    if (appId !== this.manifest.appId) throw new AppFoundationError("invalid", "App settings do not belong to this app-private database");
    const row = this.db.prepare("SELECT app_id,tenant_id,subject,subject_id,revision,updated_at,body FROM app_settings WHERE app_id=? AND tenant_id=? AND subject=? AND subject_id=?").get(appId, tenantId, subject, subjectId) as { app_id: string; tenant_id: string; subject: string; subject_id: string; revision: number; updated_at: string; body: string } | undefined;
    if (!row) return undefined;
    let parsed: unknown; try { parsed = JSON.parse(row.body); } catch { throw new AppFoundationError("invalid", "Stored app settings are not valid JSON"); }
    const value = storedSettings(parsed);
    if (value.appId !== row.app_id || value.tenantId !== row.tenant_id || value.subject !== row.subject || value.subjectId !== row.subject_id || value.revision !== row.revision || value.updatedAt !== row.updated_at) throw new AppFoundationError("invalid", "Stored app settings body does not match its row identity");
    return value;
  }
  put(value: StoredSettingsV1) {
    if (value.appId !== this.manifest.appId) throw new AppFoundationError("invalid", "App settings do not belong to this app-private database");
    value = storedSettings(value);
    const bytes = this.datasetBytes();
    if (bytes > this.manifest.maximumBytes) throw new AppFoundationError("invalid", `App-private dataset is ${bytes} bytes, over its ${this.manifest.maximumBytes} byte maximum; refusing further settings writes`);
    const existing = this.db.prepare("SELECT revision FROM app_settings WHERE app_id=? AND tenant_id=? AND subject=? AND subject_id=?").get(value.appId, value.tenantId, value.subject, value.subjectId) as { revision: number } | undefined;
    if (existing && value.revision <= existing.revision) throw new AppFoundationError("conflict", `App settings revision ${value.revision} does not advance stored revision ${existing.revision}`);
    this.db.prepare("INSERT INTO app_settings(app_id,tenant_id,subject,subject_id,revision,updated_at,body) VALUES(?,?,?,?,?,?,?) ON CONFLICT(app_id,tenant_id,subject,subject_id) DO UPDATE SET revision=excluded.revision,updated_at=excluded.updated_at,body=excluded.body").run(value.appId, value.tenantId, value.subject, value.subjectId, value.revision, value.updatedAt, JSON.stringify(value));
  }
  datasetBytes() { const pageSize = Number((this.db.prepare("PRAGMA page_size").get() as Record<string, number>).page_size), pageCount = Number((this.db.prepare("PRAGMA page_count").get() as Record<string, number>).page_count), freelist = Number((this.db.prepare("PRAGMA freelist_count").get() as Record<string, number>).freelist_count); return Math.max(0, pageCount - freelist) * pageSize; }
  migrationHistory(): AppPrivateMigrationRecordV1[] { return this.db.prepare("SELECT version,name,checksum,applied_at AS appliedAt FROM app_private_migrations ORDER BY version").all() as unknown as AppPrivateMigrationRecordV1[]; }
  integrityCheck() { const rows = this.db.prepare("PRAGMA integrity_check").all() as unknown as Record<string, string>[]; if (!rows.length || rows.some((row) => Object.values(row)[0] !== "ok")) return false; return this.db.prepare("PRAGMA foreign_key_check").all().length === 0; }
  checkpoint() { this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)"); const bytes = this.datasetBytes(); return { appId: this.manifest.appId, dataset: this.manifest.dataset, checkedAt: iso(this.now(), "checkpoint clock"), integrity: this.integrityCheck(), bytes, maximumBytes: this.manifest.maximumBytes, withinMaximumBytes: bytes <= this.manifest.maximumBytes, migrations: this.migrationHistory() }; }
  private applyMigrations(migrations: AppPrivateMigrationV1[]) {
    const sorted = [...migrations].sort((a, b) => a.version - b.version), seenVersions = new Set<number>(), seenNames = new Set<string>();
    for (const migration of sorted) {
      if (!Number.isSafeInteger(migration.version) || migration.version < 1 || seenVersions.has(migration.version) || !migration.name.trim() || seenNames.has(migration.name) || !/^[a-f0-9]{16,64}$/i.test(migration.checksum)) throw new AppFoundationError("invalid", "App-private migration definition is invalid");
      seenVersions.add(migration.version); seenNames.add(migration.name);
    }
    const applied = this.migrationHistory(), provided = new Map(sorted.map((migration) => [migration.version, migration]));
    for (const record of applied) if (!provided.has(record.version)) throw new AppFoundationError("conflict", `Applied migration ${record.version} (${record.name}) is not in this build; refusing to open a newer app-private database with older code`);
    const maximumApplied = applied.reduce((maximum, record) => Math.max(maximum, record.version), 0);
    for (const migration of sorted) {
      const current = applied.find((record) => record.version === migration.version);
      if (current) { if (current.name !== migration.name || current.checksum !== migration.checksum) throw new AppFoundationError("conflict", `Applied migration ${migration.version} was rewritten`); continue; }
      if (migration.version < maximumApplied) throw new AppFoundationError("conflict", `Migration ${migration.version} (${migration.name}) would be backfilled below already-applied migration ${maximumApplied}; migrations only append`);
      this.transaction(() => { migration.up(this.db); this.db.prepare("INSERT INTO app_private_migrations(version,name,checksum,applied_at) VALUES(?,?,?,?)").run(migration.version, migration.name, migration.checksum, iso(this.now(), "migration clock")); });
    }
  }
}

export function appPrivateMigrationChecksum(source: string) { if (!source.trim()) throw new AppFoundationError("invalid", "Migration source is empty"); return createHash("sha256").update(source).digest("hex"); }
function validateDataset(value: AppPrivateDatasetManifestV1) { if (value.schemaVersion !== 1 || !["private-authority", "cache", "staging", "outbox"].includes(value.classification) || !Number.isSafeInteger(value.maximumBytes) || value.maximumBytes < 1024 || !value.retention.trim() || !value.recovery.trim()) throw new AppFoundationError("invalid", "App-private dataset manifest is invalid"); return { ...value, appId: id(value.appId, "appId"), dataset: id(value.dataset, "dataset"), owner: id(value.owner, "owner") }; }
function storedSettings(value: unknown): StoredSettingsV1 {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new AppFoundationError("invalid", "Stored app settings are invalid");
  const record = value as Record<string, unknown>;
  if (record.subject !== "user" && record.subject !== "tenant") throw new AppFoundationError("invalid", "Stored app settings subject is invalid");
  if (!Number.isSafeInteger(record.settingsVersion) || (record.settingsVersion as number) < 1 || !Number.isSafeInteger(record.revision) || (record.revision as number) < 0) throw new AppFoundationError("invalid", "Stored app settings version or revision is invalid");
  if (!record.values || typeof record.values !== "object" || Array.isArray(record.values)) throw new AppFoundationError("invalid", "Stored app settings values are invalid");
  for (const item of Object.values(record.values as Record<string, unknown>)) if (!(typeof item === "boolean" || (typeof item === "number" && Number.isFinite(item)) || (typeof item === "string" && item.length <= 4000))) throw new AppFoundationError("invalid", "Stored app settings value is invalid");
  if (record.sealedSecrets !== undefined && typeof record.sealedSecrets !== "string") throw new AppFoundationError("invalid", "Stored app settings secrets are invalid");
  if (record.secretKeys !== undefined && (!Array.isArray(record.secretKeys) || record.secretKeys.some((key) => typeof key !== "string"))) throw new AppFoundationError("invalid", "Stored app settings secret keys are invalid");
  return { appId: id(record.appId, "appId"), tenantId: id(record.tenantId, "tenantId"), subject: record.subject, subjectId: id(record.subjectId, "subjectId"), settingsVersion: record.settingsVersion as number, revision: record.revision as number, values: record.values as Record<string, boolean | string | number>, ...(typeof record.sealedSecrets === "string" ? { sealedSecrets: record.sealedSecrets } : {}), ...(Array.isArray(record.secretKeys) ? { secretKeys: (record.secretKeys as string[]).map((key) => id(key, "secret key")) } : {}), updatedAt: iso(record.updatedAt, "stored settings clock") };
}
function explicit(values: Record<string, boolean | string | number>, fields: AppSettingsFieldV1[]) { const output: Record<string, boolean | string | number> = {}; for (const field of fields) if (!field.sensitive && values[field.key] !== undefined) output[field.key] = validateValue(field, values[field.key]); return output; }
function validateValue(field: AppSettingsFieldV1, value: unknown): boolean | string | number { if (field.type === "boolean") { if (typeof value !== "boolean") bad(field.key); return value; } if (field.type === "number") { if (typeof value !== "number" || !Number.isFinite(value) || (field.minimum !== undefined && value < field.minimum) || (field.maximum !== undefined && value > field.maximum)) bad(field.key); return value; } if (typeof value !== "string" || value.length > 4000) bad(field.key); if (field.type === "enum" && !field.options?.some((option) => option.value === value)) bad(field.key); return value; }
function validateSecret(value: unknown) { if (typeof value !== "string" || value.length < 1 || value.length > 8192) throw new AppFoundationError("invalid", "Secret setting is invalid"); return value; }
function secretRecord(value: unknown) { if (!value || typeof value !== "object" || Array.isArray(value)) throw new AppFoundationError("invalid", "Stored app settings secrets are invalid"); const result: Record<string, string> = {}; for (const [key, item] of Object.entries(value as Record<string, unknown>)) result[id(key, "secret key")] = validateSecret(item); return result; }
function id(value: unknown, name: string) { if (typeof value !== "string" || !/^[A-Za-z0-9._:@/-]{1,200}$/.test(value)) throw new AppFoundationError("invalid", `${name} is invalid`); return value; }
function iso(value: unknown, name: string) { if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) throw new AppFoundationError("invalid", `${name} is invalid`); return new Date(value).toISOString(); }
function bad(key: string): never { throw new AppFoundationError("invalid", `${key} has an invalid value`); }
