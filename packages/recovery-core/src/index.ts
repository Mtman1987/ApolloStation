import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

export interface RecoveryInventoryV1 {
  users: number;
  providerLinks: number;
  workspaces: number;
  xpEvents: number;
  platformEvents: number;
  auditRecords: number;
  serviceIdentities: number;
  tenants: number;
  apps: number;
  appInstalls: number;
  entitlements: number;
  overlayWidgets: number;
  overlayOutputGrants: number;
  runtimeProjections: number;
  usageEvents: number;
  userProfiles: number;
  userCredentials: number;
  oauthClients: number;
  oauthCodes: number;
  commlinkConversations: number;
  commlinkMessages: number;
  commlinkLiveChat: number;
  notifications: number;
  webhooks: number;
  stellarContext: number;
  stellarCapabilities: number;
  accessSessions: number;
  refreshTokens: number;
  idempotencyRecords: number;
  outboxRecords: number;
  accountSetupTickets: number;
  operationsLogs: number;
  coderJobs: number;
  executionJobs: number;
  pairedDevices: number;
  deviceBootstraps: number;
  commlinkReadStates: number;
  commlinkComposeReplays: number;
  providerCredentials: number;
  providerCredentialImports: number;
}

export interface RecoverySnapshotDescriptorV1 {
  format: string;
  authorityEpoch: number;
  journalSequence: number;
  inventory: RecoveryInventoryV1;
  integrity: "ok";
}

export interface RecoverySnapshotSourceV1 {
  createSnapshot(destinationPath: string): Promise<RecoverySnapshotDescriptorV1>;
}

export interface RecoveryPointMetadataV1 extends RecoverySnapshotDescriptorV1 {
  schemaVersion: 1;
  recoveryId: string;
  createdAt: string;
  plaintextSha256: string;
  plaintextBytes: number;
}

export interface RecoveryPointManifestV1 {
  schemaVersion: 1;
  metadata: RecoveryPointMetadataV1;
  encryption: {
    algorithm: "aes-256-gcm";
    iv: string;
    authTag: string;
    ciphertextSha256: string;
    ciphertextBytes: number;
  };
}

export interface RecoveryVerificationV1 {
  recoveryId: string;
  verified: true;
  authorityEpoch: number;
  journalSequence: number;
  inventory: RecoveryInventoryV1;
  plaintextSha256: string;
}


export const SPMT_VAULT_RECOVERY_POLICY_V1 = Object.freeze({
  schemaVersion: 1,
  primaryRecoveryPointObjectiveMinutes: 15,
  normalRecoveryTimeObjectiveMinutes: 60,
  providerBoundaryRecoveryTimeObjectiveMinutes: 240,
  retention: Object.freeze({ daily: 30, weekly: 12, monthly: 12 }),
  drillIntervalMonths: 3,
} as const);

export interface RecoveryPointSummaryV1 {
  recoveryId: string;
  createdAt: string;
  authorityEpoch: number;
  journalSequence: number;
  plaintextBytes: number;
  ciphertextBytes: number;
}

export interface RecoveryRetentionPlanV1 {
  schemaVersion: 1;
  assessedAt: string;
  keepRecoveryIds: string[];
  expireRecoveryIds: string[];
  tierCounts: { daily: number; weekly: number; monthly: number };
  tierTargets: { daily: number; weekly: number; monthly: number };
}

export interface RecoveryObjectivesAssessmentV1 {
  schemaVersion: 1;
  assessedAt: string;
  latestRecoveryId: string | null;
  latestCreatedAt: string | null;
  latestAgeMinutes: number | null;
  primaryRecoveryPointObjectiveMinutes: number;
  primaryRecoveryPointObjectiveMet: boolean;
  nextCaptureDueAt: string;
  retention: RecoveryRetentionPlanV1;
  retentionTargetsMet: boolean;
  lastDrillAt: string | null;
  nextDrillDueAt: string;
  drillDue: boolean;
  normalRecoveryTimeObjectiveMinutes: number;
  providerBoundaryRecoveryTimeObjectiveMinutes: number;
  lastDrillDurationMinutes: number | null;
  normalRecoveryTimeObjectiveMet: boolean | null;
}

export interface RecoveryDrillReportV1 {
  schemaVersion: 1;
  recoveryId: string;
  startedAt: string;
  completedAt: string;
  durationMinutes: number;
  normalRecoveryTimeObjectiveMinutes: number;
  normalRecoveryTimeObjectiveMet: boolean;
  integrityVerified: true;
  restoredDescriptorVerified: boolean;
  promotionPerformed: false;
  failbackPerformed: false;
  blockers: string[];
}

export interface FileRecoveryVaultOptions {
  rootDir: string;
  key: Uint8Array;
  source: RecoverySnapshotSourceV1;
  now?: () => string;
  idFactory?: () => string;
}

export class RecoveryVerificationError extends Error {
  constructor(message: string) { super(message); this.name = "RecoveryVerificationError"; }
}

export class FileRecoveryVault {
  private readonly rootDir: string;
  private readonly key: Buffer;
  private readonly source: RecoverySnapshotSourceV1;
  private readonly now: () => string;
  private readonly idFactory: () => string;

  constructor(options: FileRecoveryVaultOptions) {
    if (!options.rootDir) throw new Error("Recovery vault rootDir is required");
    if (options.key.byteLength !== 32) throw new Error("Recovery vault key must be exactly 32 bytes");
    this.rootDir = options.rootDir;
    this.key = Buffer.from(options.key);
    this.source = options.source;
    this.now = options.now ?? (() => new Date().toISOString());
    this.idFactory = options.idFactory ?? (() => `rp_${Date.now().toString(36)}_${randomBytes(8).toString("hex")}`);
  }

  async capture(): Promise<RecoveryPointManifestV1> {
    await mkdir(this.rootDir, { recursive: true });
    const recoveryId = validateRecoveryId(this.idFactory());
    const snapshotTemp = join(this.rootDir, `.${recoveryId}.snapshot.tmp`);
    try {
      const descriptor = await this.source.createSnapshot(snapshotTemp);
      validateDescriptor(descriptor);
      const plaintext = await readFile(snapshotTemp);
      const metadata: RecoveryPointMetadataV1 = {
        schemaVersion: 1,
        recoveryId,
        createdAt: this.now(),
        ...descriptor,
        plaintextSha256: sha256(plaintext),
        plaintextBytes: plaintext.byteLength,
      };
      const aad = Buffer.from(JSON.stringify(metadata));
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", this.key, iv);
      cipher.setAAD(aad);
      const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
      const manifest: RecoveryPointManifestV1 = {
        schemaVersion: 1,
        metadata,
        encryption: {
          algorithm: "aes-256-gcm",
          iv: iv.toString("base64url"),
          authTag: cipher.getAuthTag().toString("base64url"),
          ciphertextSha256: sha256(ciphertext),
          ciphertextBytes: ciphertext.byteLength,
        },
      };
      await atomicWrite(this.cipherPath(recoveryId), ciphertext);
      await atomicWrite(this.manifestPath(recoveryId), Buffer.from(JSON.stringify(manifest, null, 2)));
      await this.verify(recoveryId);
      return manifest;
    } finally {
      await rm(snapshotTemp, { force: true });
    }
  }

  async verify(recoveryId: string): Promise<RecoveryVerificationV1> {
    const manifest = await this.readManifest(recoveryId);
    const ciphertext = await readFile(this.cipherPath(recoveryId));
    if (ciphertext.byteLength !== manifest.encryption.ciphertextBytes) throw new RecoveryVerificationError("Ciphertext size mismatch");
    if (sha256(ciphertext) !== manifest.encryption.ciphertextSha256) throw new RecoveryVerificationError("Ciphertext digest mismatch");
    const plaintext = this.decrypt(manifest, ciphertext);
    if (plaintext.byteLength !== manifest.metadata.plaintextBytes) throw new RecoveryVerificationError("Plaintext size mismatch");
    if (sha256(plaintext) !== manifest.metadata.plaintextSha256) throw new RecoveryVerificationError("Plaintext digest mismatch");
    return {
      recoveryId: manifest.metadata.recoveryId,
      verified: true,
      authorityEpoch: manifest.metadata.authorityEpoch,
      journalSequence: manifest.metadata.journalSequence,
      inventory: { ...manifest.metadata.inventory },
      plaintextSha256: manifest.metadata.plaintextSha256,
    };
  }

  async materialize(recoveryId: string, destinationPath: string): Promise<RecoveryPointManifestV1> {
    if (!destinationPath) throw new Error("Recovery destination path is required");
    const manifest = await this.readManifest(recoveryId);
    const ciphertext = await readFile(this.cipherPath(recoveryId));
    if (sha256(ciphertext) !== manifest.encryption.ciphertextSha256) throw new RecoveryVerificationError("Ciphertext digest mismatch");
    const plaintext = this.decrypt(manifest, ciphertext);
    if (sha256(plaintext) !== manifest.metadata.plaintextSha256) throw new RecoveryVerificationError("Plaintext digest mismatch");
    await atomicWrite(destinationPath, plaintext);
    return manifest;
  }


  async list(): Promise<RecoveryPointSummaryV1[]> {
    let entries: string[];
    try {
      entries = await readdir(this.rootDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const summaries: RecoveryPointSummaryV1[] = [];
    for (const entry of entries.sort()) {
      if (!entry.endsWith(".manifest.json")) continue;
      const recoveryId = entry.slice(0, -".manifest.json".length);
      const manifest = await this.readManifest(recoveryId);
      summaries.push({
        recoveryId,
        createdAt: manifest.metadata.createdAt,
        authorityEpoch: manifest.metadata.authorityEpoch,
        journalSequence: manifest.metadata.journalSequence,
        plaintextBytes: manifest.metadata.plaintextBytes,
        ciphertextBytes: manifest.encryption.ciphertextBytes,
      });
    }
    return summaries.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || b.recoveryId.localeCompare(a.recoveryId));
  }

  async planRetention(now = this.now()): Promise<RecoveryRetentionPlanV1> {
    const assessedAt = parseRecoveryTime(now, "Retention assessment time");
    const points = await this.list();
    const keep = new Set<string>();
    const tierCounts = { daily: 0, weekly: 0, monthly: 0 };
    const tiers = [
      ["daily", SPMT_VAULT_RECOVERY_POLICY_V1.retention.daily, (date: Date) => date.toISOString().slice(0, 10)],
      ["weekly", SPMT_VAULT_RECOVERY_POLICY_V1.retention.weekly, isoWeekKey],
      ["monthly", SPMT_VAULT_RECOVERY_POLICY_V1.retention.monthly, (date: Date) => date.toISOString().slice(0, 7)],
    ] as const;
    for (const [tier, target, bucket] of tiers) {
      const seen = new Set<string>();
      for (const point of points) {
        const created = parseRecoveryTime(point.createdAt, "Recovery point createdAt");
        if (created.getTime() > assessedAt.getTime()) continue;
        const key = bucket(created);
        if (seen.has(key)) continue;
        if (seen.size >= target) break;
        seen.add(key);
        keep.add(point.recoveryId);
      }
      tierCounts[tier] = seen.size;
    }
    // A future-dated point is evidence of clock trouble, not permission to delete it.
    for (const point of points) {
      if (Date.parse(point.createdAt) > assessedAt.getTime()) keep.add(point.recoveryId);
    }
    if (points[0]) keep.add(points[0].recoveryId);
    return {
      schemaVersion: 1,
      assessedAt: assessedAt.toISOString(),
      keepRecoveryIds: points.filter((point) => keep.has(point.recoveryId)).map((point) => point.recoveryId),
      expireRecoveryIds: points.filter((point) => !keep.has(point.recoveryId)).map((point) => point.recoveryId),
      tierCounts,
      tierTargets: { ...SPMT_VAULT_RECOVERY_POLICY_V1.retention },
    };
  }

  async pruneExpired(options: { now?: string; dryRun?: boolean } = {}): Promise<RecoveryRetentionPlanV1 & { dryRun: boolean; deletedRecoveryIds: string[] }> {
    const plan = await this.planRetention(options.now ?? this.now());
    const dryRun = options.dryRun ?? true;
    const deletedRecoveryIds: string[] = [];
    if (!dryRun) {
      for (const recoveryId of plan.expireRecoveryIds) {
        // Re-read before deletion so a corrupt or replaced manifest stops the prune.
        await this.readManifest(recoveryId);
        await rm(this.cipherPath(recoveryId), { force: false });
        await rm(this.manifestPath(recoveryId), { force: false });
        deletedRecoveryIds.push(recoveryId);
      }
    }
    return { ...plan, dryRun, deletedRecoveryIds };
  }

  async captureIfDue(now = this.now()): Promise<{ captured: boolean; latestAgeMinutes: number | null; manifest: RecoveryPointManifestV1 | null }> {
    const assessedAt = parseRecoveryTime(now, "Recovery capture assessment time");
    const latest = (await this.list())[0];
    const latestAgeMinutes = latest ? (assessedAt.getTime() - Date.parse(latest.createdAt)) / 60_000 : null;
    if (latestAgeMinutes !== null && latestAgeMinutes >= 0 && latestAgeMinutes < SPMT_VAULT_RECOVERY_POLICY_V1.primaryRecoveryPointObjectiveMinutes) {
      return { captured: false, latestAgeMinutes, manifest: null };
    }
    return { captured: true, latestAgeMinutes, manifest: await this.capture() };
  }

  async assessObjectives(options: { now?: string; lastDrillAt?: string | null; lastDrillDurationMinutes?: number | null } = {}): Promise<RecoveryObjectivesAssessmentV1> {
    const assessedAt = parseRecoveryTime(options.now ?? this.now(), "Recovery objectives assessment time");
    const points = await this.list();
    const latest = points[0] ?? null;
    const latestAgeMinutes = latest ? (assessedAt.getTime() - Date.parse(latest.createdAt)) / 60_000 : null;
    const retention = await this.planRetention(assessedAt.toISOString());
    const lastDrill = options.lastDrillAt ? parseRecoveryTime(options.lastDrillAt, "Last recovery drill time") : null;
    const nextDrillDueAt = lastDrill ? addUtcMonths(lastDrill, SPMT_VAULT_RECOVERY_POLICY_V1.drillIntervalMonths) : assessedAt;
    const duration = options.lastDrillDurationMinutes ?? null;
    if (duration !== null && (!Number.isFinite(duration) || duration < 0)) throw new Error("Last recovery drill duration is invalid");
    return {
      schemaVersion: 1,
      assessedAt: assessedAt.toISOString(),
      latestRecoveryId: latest?.recoveryId ?? null,
      latestCreatedAt: latest?.createdAt ?? null,
      latestAgeMinutes,
      primaryRecoveryPointObjectiveMinutes: SPMT_VAULT_RECOVERY_POLICY_V1.primaryRecoveryPointObjectiveMinutes,
      primaryRecoveryPointObjectiveMet: latestAgeMinutes !== null && latestAgeMinutes >= 0 && latestAgeMinutes <= SPMT_VAULT_RECOVERY_POLICY_V1.primaryRecoveryPointObjectiveMinutes,
      nextCaptureDueAt: latest ? new Date(Date.parse(latest.createdAt) + SPMT_VAULT_RECOVERY_POLICY_V1.primaryRecoveryPointObjectiveMinutes * 60_000).toISOString() : assessedAt.toISOString(),
      retention,
      retentionTargetsMet: retention.tierCounts.daily >= retention.tierTargets.daily && retention.tierCounts.weekly >= retention.tierTargets.weekly && retention.tierCounts.monthly >= retention.tierTargets.monthly,
      lastDrillAt: lastDrill?.toISOString() ?? null,
      nextDrillDueAt: nextDrillDueAt.toISOString(),
      drillDue: assessedAt.getTime() >= nextDrillDueAt.getTime(),
      normalRecoveryTimeObjectiveMinutes: SPMT_VAULT_RECOVERY_POLICY_V1.normalRecoveryTimeObjectiveMinutes,
      providerBoundaryRecoveryTimeObjectiveMinutes: SPMT_VAULT_RECOVERY_POLICY_V1.providerBoundaryRecoveryTimeObjectiveMinutes,
      lastDrillDurationMinutes: duration,
      normalRecoveryTimeObjectiveMet: duration === null ? null : duration <= SPMT_VAULT_RECOVERY_POLICY_V1.normalRecoveryTimeObjectiveMinutes,
    };
  }

  async runRestoreDrill(options: {
    destinationPath: string;
    recoveryId?: string;
    verifySnapshot?: (destinationPath: string) => RecoverySnapshotDescriptorV1 | Promise<RecoverySnapshotDescriptorV1>;
    startedAt?: string;
    completedAt?: string;
  }): Promise<RecoveryDrillReportV1> {
    const startedAt = parseRecoveryTime(options.startedAt ?? this.now(), "Recovery drill start time");
    const recoveryId = options.recoveryId ?? (await this.list())[0]?.recoveryId;
    if (!recoveryId) throw new RecoveryVerificationError("No recovery point is available for a restore drill");
    await this.verify(recoveryId);
    const manifest = await this.materialize(recoveryId, options.destinationPath);
    let restoredDescriptorVerified = false;
    if (options.verifySnapshot) {
      const descriptor = await options.verifySnapshot(options.destinationPath);
      validateDescriptor(descriptor);
      if (descriptor.authorityEpoch !== manifest.metadata.authorityEpoch || descriptor.journalSequence !== manifest.metadata.journalSequence || JSON.stringify(descriptor.inventory) !== JSON.stringify(manifest.metadata.inventory)) {
        throw new RecoveryVerificationError("Restored snapshot descriptor does not match the recovery manifest");
      }
      restoredDescriptorVerified = true;
    }
    const completedAt = parseRecoveryTime(options.completedAt ?? this.now(), "Recovery drill completion time");
    const durationMinutes = (completedAt.getTime() - startedAt.getTime()) / 60_000;
    if (durationMinutes < 0) throw new Error("Recovery drill completion precedes its start");
    return {
      schemaVersion: 1,
      recoveryId,
      startedAt: startedAt.toISOString(),
      completedAt: completedAt.toISOString(),
      durationMinutes,
      normalRecoveryTimeObjectiveMinutes: SPMT_VAULT_RECOVERY_POLICY_V1.normalRecoveryTimeObjectiveMinutes,
      normalRecoveryTimeObjectiveMet: durationMinutes <= SPMT_VAULT_RECOVERY_POLICY_V1.normalRecoveryTimeObjectiveMinutes,
      integrityVerified: true,
      restoredDescriptorVerified,
      promotionPerformed: false,
      failbackPerformed: false,
      blockers: [
        "Promotion requires the independent recovery app and its separate credentials.",
        "Failback requires the independent recovery app and its separate credentials.",
      ],
    };
  }

  private async readManifest(recoveryId: string): Promise<RecoveryPointManifestV1> {
    const safe = validateRecoveryId(recoveryId);
    const parsed = JSON.parse((await readFile(this.manifestPath(safe))).toString("utf8")) as RecoveryPointManifestV1;
    validateManifest(parsed, safe);
    return parsed;
  }

  private decrypt(manifest: RecoveryPointManifestV1, ciphertext: Buffer) {
    try {
      const decipher = createDecipheriv("aes-256-gcm", this.key, Buffer.from(manifest.encryption.iv, "base64url"));
      decipher.setAAD(Buffer.from(JSON.stringify(manifest.metadata)));
      decipher.setAuthTag(Buffer.from(manifest.encryption.authTag, "base64url"));
      return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    } catch {
      throw new RecoveryVerificationError("Recovery authentication failed");
    }
  }

  private manifestPath(recoveryId: string) { return join(this.rootDir, `${validateRecoveryId(recoveryId)}.manifest.json`); }
  private cipherPath(recoveryId: string) { return join(this.rootDir, `${validateRecoveryId(recoveryId)}.snapshot.enc`); }
}


function parseRecoveryTime(value: string, label: string) {
  const parsed = new Date(value);
  if (!value || Number.isNaN(parsed.getTime())) throw new Error(`${label} is invalid`);
  return parsed;
}
function isoWeekKey(date: Date) {
  const day = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const weekday = day.getUTCDay() || 7;
  day.setUTCDate(day.getUTCDate() + 4 - weekday);
  const yearStart = new Date(Date.UTC(day.getUTCFullYear(), 0, 1));
  const week = Math.ceil((((day.getTime() - yearStart.getTime()) / 86_400_000) + 1) / 7);
  return `${day.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}
function addUtcMonths(date: Date, months: number) {
  const result = new Date(date);
  const day = result.getUTCDate();
  result.setUTCDate(1);
  result.setUTCMonth(result.getUTCMonth() + months);
  const lastDay = new Date(Date.UTC(result.getUTCFullYear(), result.getUTCMonth() + 1, 0)).getUTCDate();
  result.setUTCDate(Math.min(day, lastDay));
  return result;
}
function sha256(value: Uint8Array) { return createHash("sha256").update(value).digest("hex"); }
function validateRecoveryId(value: string) {
  if (!/^[A-Za-z0-9._-]{1,120}$/.test(value)) throw new Error("Recovery ID is invalid");
  return value;
}
function validateDescriptor(value: RecoverySnapshotDescriptorV1) {
  if (!value || value.integrity !== "ok" || !Number.isSafeInteger(value.authorityEpoch) || value.authorityEpoch < 1 || !Number.isSafeInteger(value.journalSequence) || value.journalSequence < 0) throw new Error("Recovery snapshot descriptor is invalid");
  for (const count of Object.values(value.inventory)) if (!Number.isSafeInteger(count) || count < 0) throw new Error("Recovery inventory is invalid");
}
function validateManifest(value: RecoveryPointManifestV1, recoveryId: string) {
  if (value?.schemaVersion !== 1 || value.metadata?.schemaVersion !== 1 || value.metadata?.recoveryId !== recoveryId || value.encryption?.algorithm !== "aes-256-gcm") throw new RecoveryVerificationError("Recovery manifest is invalid");
  validateDescriptor(value.metadata);
  parseRecoveryTime(value.metadata.createdAt, "Recovery point createdAt");
  if (!/^[0-9a-f]{64}$/.test(value.metadata.plaintextSha256) || !/^[0-9a-f]{64}$/.test(value.encryption.ciphertextSha256)) throw new RecoveryVerificationError("Recovery digest is invalid");
}
async function atomicWrite(path: string, bytes: Uint8Array) {
  await mkdir(dirname(path), { recursive: true });
  const temp = join(dirname(path), `.${basename(path)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  await writeFile(temp, bytes, { flag: "wx" });
  await rename(temp, path);
}
