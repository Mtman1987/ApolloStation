import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createSpmtService } from "../dist/index.js";

const make = (databasePath) => createSpmtService({
  databasePath, webhookKey: Buffer.alloc(32, 7), host: "127.0.0.1", port: 0,
  runtimeMode: "production",
});

test("production startup ensures spacemountainlive tenant, owner Discord link, installs", async () => {
  const directory = mkdtempSync(join(tmpdir(), "apollo-owner-sandbox-tenant-"));
  const databasePath = join(directory, "spmt.sqlite");
  let service = make(databasePath);
  try {
    await service.listen();
    const tenant = service.control.getTenant("spacemountainlive");
    assert.equal(tenant.status, "active");
    const installs = service.control.listInstalls("spacemountainlive");
    assert.ok(installs.some((i) => i.appId === "streamweaver" && i.enabled), "streamweaver installed for assistant invoke");
    const identity = service.accounts.resolveProviderIdentity("discord", "767875979561009173");
    assert.ok(identity, "MT Discord identity resolves instead of 404");
    assert.equal(identity.userId, tenant.ownerUserId);
    assert.ok(identity.profile.tenantIds.includes("spacemountainlive"));
    await service.close();

    // Idempotent across restarts: same owner, no duplicate/conflict.
    service = make(databasePath);
    await service.listen();
    assert.equal(service.control.getTenant("spacemountainlive").ownerUserId, tenant.ownerUserId);
    assert.equal(service.accounts.resolveProviderIdentity("discord", "767875979561009173").userId, tenant.ownerUserId);
  } finally {
    await service.close().catch(() => undefined);
    rmSync(directory, { recursive: true, force: true });
  }
});

test("existing mtman1987 profile is adopted as sandbox tenant owner", async () => {
  const directory = mkdtempSync(join(tmpdir(), "apollo-owner-sandbox-adopt-"));
  const service = make(join(directory, "spmt.sqlite"));
  try {
    service.authority.ensureUser("real-mt-user");
    service.data.registerUser({
      userId: "real-mt-user", username: "mtman1987", displayName: "MT",
      password: "test-password-123", tenantIds: ["tenant_real-mt-user"],
    });
    await service.listen();
    assert.equal(service.control.getTenant("spacemountainlive").ownerUserId, "real-mt-user");
    assert.equal(service.accounts.resolveProviderIdentity("discord", "767875979561009173").userId, "real-mt-user");
  } finally {
    await service.close().catch(() => undefined);
    rmSync(directory, { recursive: true, force: true });
  }
});
