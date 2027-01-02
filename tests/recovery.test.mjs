import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AuthorityService } from "../packages/authority-core/dist/index.js";
import { AuthService } from "../packages/auth-core/dist/index.js";
import { SqliteAuthorityStore } from "../packages/authority-sqlite/dist/index.js";
import { SqliteRecoverySource, verifySqliteRecoverySnapshot } from "../packages/authority-sqlite/dist/recovery.js";
import { FileRecoveryVault, RecoveryVerificationError } from "../packages/recovery-core/dist/index.js";
import { SqlitePlatformDataStore } from "../packages/platform-data-sqlite/dist/index.js";

function populate(path) {
  const store = new SqliteAuthorityStore(path);
  const authority = new AuthorityService({ store, now: () => "2026-08-22T02:36:00.000Z" });
  authority.linkProvider("user-1", "twitch", "tw-1");
  authority.getOrCreateWorkspace("tenant-a");
  authority.awardXp({ tenantId: "tenant-a", userId: "user-1", delta: 25, sourceAppId: "streamweaver", reason: "support", idempotencyKey: "award-1" });
  const auth = new AuthService({ store, now: () => "2026-08-22T02:36:00.000Z" });
  auth.registerServiceIdentity({ serviceId: "streamweaver", credential: "streamweaver-green-secret-123456", scopes: ["xp:write"], tenantMode: "allow-list", tenantIds: ["tenant-a"] });
  store.promoteAuthorityEpoch(2);
  store.close();
  const platform = new SqlitePlatformDataStore(path);
  platform.putPairedDevice({ schemaVersion: 1, tenantId: "tenant-a", userId: "user-1", deviceId: "companion-1", name: "Studio", kind: "desktop", capabilities: ["obs.scene"], pairedAt: "2026-08-22T02:36:00.000Z", lastSeenAt: "2026-08-22T02:36:00.000Z" });
  platform.putDeviceBootstrap({ codeHash: "bootstrap-hash", tenantId: "tenant-a", userId: "user-1", deviceId: "companion-1", name: "Studio", kind: "desktop", capabilities: ["obs.scene"], createdAt: "2026-08-22T02:36:00.000Z", expiresAt: "2026-08-22T02:46:00.000Z" });
  platform.putCommlinkReadState({ tenantId: "tenant-a", userId: "user-1", conversationId: "conversation-1", readAt: "2026-08-22T02:36:00.000Z" });
  platform.putCommlinkComposeReplay({ id: "compose-1", tenantId: "tenant-a", userId: "user-1", signature: "signature", conversationId: "conversation-1", messageId: "message-1", createdAt: "2026-08-22T02:36:00.000Z" });
  platform.close();
}

test("vault captures an authenticated encrypted SQLite recovery point and restores it to a fresh file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "spmt-vault-"));
  const sourcePath = join(dir, "authority.db");
  const vaultDir = join(dir, "vault");
  const restoredPath = join(dir, "restored.db");
  populate(sourcePath);

  const vault = new FileRecoveryVault({
    rootDir: vaultDir,
    key: Buffer.alloc(32, 7),
    source: new SqliteRecoverySource(sourcePath),
    now: () => "2026-08-22T02:37:00.000Z",
    idFactory: () => "rp_test_001",
  });
  const manifest = await vault.capture();
  assert.equal(manifest.metadata.authorityEpoch, 2);
  assert.equal(manifest.metadata.inventory.users, 1);
  assert.equal(manifest.metadata.inventory.xpEvents, 1);
  assert.equal(manifest.metadata.inventory.serviceIdentities, 1);
  assert.equal(manifest.metadata.inventory.pairedDevices, 1);
  assert.equal(manifest.metadata.inventory.deviceBootstraps, 1);
  assert.equal(manifest.metadata.inventory.commlinkReadStates, 1);
  assert.equal(manifest.metadata.inventory.commlinkComposeReplays, 1);
  const encrypted = readFileSync(join(vaultDir, "rp_test_001.snapshot.enc"));
  assert.equal(encrypted.includes(Buffer.from("tenant-a")), false);
  const verification = await vault.verify("rp_test_001");
  assert.equal(verification.verified, true);
  await vault.materialize("rp_test_001", restoredPath);
  const restoredDescriptor = verifySqliteRecoverySnapshot(restoredPath);
  assert.deepEqual(restoredDescriptor.inventory, manifest.metadata.inventory);
  assert.equal(restoredDescriptor.authorityEpoch, 2);

  const restored = new SqliteAuthorityStore(restoredPath);
  assert.equal(restored.getWorkspace("tenant-a")?.tenantId, "tenant-a");
  assert.equal(restored.listXp("tenant-a", "user-1").length, 1);
  assert.equal(restored.getServiceIdentity("streamweaver")?.id, "streamweaver");
  restored.promoteAuthorityEpoch(3);
  assert.equal(restored.getAuthorityEpoch(), 3);
  restored.close();
  rmSync(dir, { recursive: true, force: true });
});

test("vault rejects tampered encrypted recovery points before materialization", async () => {
  const dir = mkdtempSync(join(tmpdir(), "spmt-vault-"));
  const sourcePath = join(dir, "authority.db");
  const vaultDir = join(dir, "vault");
  populate(sourcePath);
  const vault = new FileRecoveryVault({
    rootDir: vaultDir,
    key: Buffer.alloc(32, 9),
    source: new SqliteRecoverySource(sourcePath),
    idFactory: () => "rp_test_002",
  });
  await vault.capture();
  const cipherPath = join(vaultDir, "rp_test_002.snapshot.enc");
  const bytes = readFileSync(cipherPath);
  bytes[0] = bytes[0] ^ 0xff;
  writeFileSync(cipherPath, bytes);
  await assert.rejects(() => vault.verify("rp_test_002"), RecoveryVerificationError);
  await assert.rejects(() => vault.materialize("rp_test_002", join(dir, "should-not-exist.db")), RecoveryVerificationError);
  rmSync(dir, { recursive: true, force: true });
});

const emptyInventory = () => Object.fromEntries([
  "users", "providerLinks", "workspaces", "xpEvents", "platformEvents", "auditRecords", "serviceIdentities", "tenants", "apps", "appInstalls", "entitlements", "overlayWidgets", "overlayOutputGrants", "runtimeProjections", "usageEvents", "userProfiles", "userCredentials", "oauthClients", "oauthCodes", "commlinkConversations", "commlinkMessages", "commlinkLiveChat", "notifications", "webhooks", "stellarContext", "stellarCapabilities", "accessSessions", "refreshTokens", "idempotencyRecords", "outboxRecords", "accountSetupTickets", "operationsLogs", "coderJobs", "executionJobs", "pairedDevices", "deviceBootstraps", "commlinkReadStates", "commlinkComposeReplays", "providerCredentials", "providerCredentialImports",
].map((key) => [key, 0]));

test("vault policy drives capture timing, objectives, and a non-promoting restore drill", async () => {
  const dir = mkdtempSync(join(tmpdir(), "spmt-vault-policy-"));
  const sourcePath = join(dir, "authority.db");
  const vaultDir = join(dir, "vault");
  populate(sourcePath);
  let now = "2027-01-02T00:00:00.000Z";
  let sequence = 0;
  const vault = new FileRecoveryVault({
    rootDir: vaultDir,
    key: Buffer.alloc(32, 11),
    source: new SqliteRecoverySource(sourcePath),
    now: () => now,
    idFactory: () => `rp_policy_${++sequence}`,
  });

  assert.equal((await vault.captureIfDue(now)).captured, true);
  now = "2027-01-02T00:14:00.000Z";
  assert.equal((await vault.captureIfDue(now)).captured, false);
  now = "2027-01-02T00:15:00.000Z";
  assert.equal((await vault.captureIfDue(now)).captured, true);

  const met = await vault.assessObjectives({ now: "2027-01-02T00:30:00.000Z", lastDrillAt: "2026-10-02T00:30:00.000Z", lastDrillDurationMinutes: 45 });
  assert.equal(met.primaryRecoveryPointObjectiveMet, true);
  assert.equal(met.retentionTargetsMet, false);
  assert.equal(met.drillDue, true);
  assert.equal(met.normalRecoveryTimeObjectiveMet, true);
  const missed = await vault.assessObjectives({ now: "2027-01-02T00:31:00.000Z" });
  assert.equal(missed.primaryRecoveryPointObjectiveMet, false);
  assert.equal(missed.normalRecoveryTimeObjectiveMet, null);

  const drill = await vault.runRestoreDrill({
    destinationPath: join(dir, "drill.db"),
    verifySnapshot: verifySqliteRecoverySnapshot,
    startedAt: "2027-01-02T01:00:00.000Z",
    completedAt: "2027-01-02T01:20:00.000Z",
  });
  assert.equal(drill.integrityVerified, true);
  assert.equal(drill.restoredDescriptorVerified, true);
  assert.equal(drill.normalRecoveryTimeObjectiveMet, true);
  assert.equal(drill.promotionPerformed, false);
  assert.equal(drill.failbackPerformed, false);
  assert.equal(drill.blockers.length, 2);
  rmSync(dir, { recursive: true, force: true });
});

test("vault retention keeps daily weekly monthly tiers and prunes only expired points", async () => {
  const dir = mkdtempSync(join(tmpdir(), "spmt-vault-retention-"));
  const vaultDir = join(dir, "vault");
  let now = "2025-01-01T00:00:00.000Z";
  let sequence = 0;
  const vault = new FileRecoveryVault({
    rootDir: vaultDir,
    key: Buffer.alloc(32, 13),
    source: {
      async createSnapshot(destinationPath) {
        writeFileSync(destinationPath, `snapshot-${sequence}`);
        return { format: "test-v1", authorityEpoch: 1, journalSequence: sequence, inventory: emptyInventory(), integrity: "ok" };
      },
    },
    now: () => now,
    idFactory: () => `rp_retention_${String(++sequence).padStart(3, "0")}`,
  });
  const start = Date.parse(now);
  for (let index = 0; index < 80; index += 1) {
    now = new Date(start + index * 7 * 86_400_000).toISOString();
    await vault.capture();
  }
  now = "2027-01-01T00:00:00.000Z";
  await vault.capture();
  const assessedAt = "2026-08-01T00:00:00.000Z";
  const plan = await vault.planRetention(assessedAt);
  assert.deepEqual(plan.tierCounts, { daily: 30, weekly: 12, monthly: 12 });
  assert.ok(plan.expireRecoveryIds.length > 0);
  assert.ok(plan.keepRecoveryIds.includes("rp_retention_081"));

  const dryRun = await vault.pruneExpired({ now: assessedAt });
  assert.equal(dryRun.dryRun, true);
  assert.deepEqual(dryRun.deletedRecoveryIds, []);
  assert.equal((await vault.list()).length, 81);

  const applied = await vault.pruneExpired({ now: assessedAt, dryRun: false });
  assert.deepEqual(applied.deletedRecoveryIds, plan.expireRecoveryIds);
  assert.deepEqual((await vault.list()).map((point) => point.recoveryId), plan.keepRecoveryIds);
  rmSync(dir, { recursive: true, force: true });
});
