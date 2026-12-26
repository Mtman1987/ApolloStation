import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createSpmtService } from "../apps/spmt-service/dist/index.js";

// The keeper road into POST /v1/identity/restream-login (Commander ruling,
// 2026-12-26): the restream-control service identity — the principal that
// fetches the record through keeper-login — may also write it, under the
// same guard stack as keeper-login. The owner-session road is unchanged.

const TENANT = "spacemountainlive";
const RESTREAM_CONTROL_CREDENTIAL = "restream-control-test-credential-0123456789";
const CHAT_GATEWAY_CREDENTIAL = "chat-gateway-test-credential-0123456789";
const EMAIL = "keeper@example.test";
const PASSWORD = "a-test-password-123";
const TOTP = "JBSWY3DPEHPK3PXP";

async function startFixture() {
  const dir = mkdtempSync(join(tmpdir(), "spmt-restream-login-"));
  const service = createSpmtService({
    databasePath: join(dir, "authority.sqlite"),
    webhookKey: Buffer.alloc(32, 4),
    providerCredentialKey: Buffer.alloc(32, 7),
    host: "127.0.0.1",
    port: 0,
  });
  service.authority.ensureUser("owner-a");
  service.authority.ensureUser("owner-b");
  service.control.registerTenant({ tenantId: TENANT, ownerUserId: "owner-a", displayName: "SpaceMountain" });
  service.control.registerTenant({ tenantId: "tenant-b", ownerUserId: "owner-b", displayName: "Tenant B" });
  for (const appId of ["restream-control", "chat-gateway"]) {
    service.control.registerApp({ appId, name: appId, description: "Restream login fixture", version: "1.0.0", launchUrl: `https://${appId}.example.test/`, allowedScopes: ["providers:grant"], surfaces: ["standalone"], status: "active" });
    service.control.installApp(TENANT, appId);
  }
  // Reconciled exactly as provider-identity-start.ts reconciles it in
  // production: one scope, allow-listed to the owner tenant.
  service.auth.reconcileServiceIdentity({ serviceId: "restream-control", credential: RESTREAM_CONTROL_CREDENTIAL, scopes: ["providers:grant"], tenantMode: "allow-list", tenantIds: [TENANT] });
  service.auth.registerServiceIdentity({ serviceId: "chat-gateway", credential: CHAT_GATEWAY_CREDENTIAL, scopes: ["providers:grant"], tenantMode: "allow-list", tenantIds: [TENANT] });
  await service.listen();
  const address = service.server.address(), baseUrl = `http://127.0.0.1:${address.port}`;
  return { dir, service, baseUrl };
}

async function post(baseUrl, path, { token, tenant, body } = {}) {
  const response = await fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(tenant ? { "x-spmt-tenant": tenant } : {}),
    },
    body: JSON.stringify(body ?? {}),
  });
  return { status: response.status, body: await response.json() };
}

async function exchange(baseUrl, serviceId, credential) {
  const { status, body } = await post(baseUrl, "/v1/auth/service-token", { body: { serviceId, credential } });
  assert.equal(status, 200);
  return body.accessToken;
}

test("the restream-control service identity writes the Restream login record, and keeper-login serves it", async () => {
  const { dir, service, baseUrl } = await startFixture();
  try {
    const token = await exchange(baseUrl, "restream-control", RESTREAM_CONTROL_CREDENTIAL);
    const before = await post(baseUrl, "/v1/provider-grants/keeper-login", { token, tenant: TENANT, body: { providerUserId: EMAIL } });
    assert.equal(before.status, 409);
    assert.equal(before.body.error, "credential_unavailable");
    const write = await post(baseUrl, "/v1/identity/restream-login", { token, tenant: TENANT, body: { email: EMAIL, password: PASSWORD, totpSecret: TOTP } });
    assert.equal(write.status, 201);
    assert.equal(write.body.ok, true);
    assert.equal(write.body.provider, "restream");
    assert.equal(write.body.providerUserId, EMAIL);
    assert.equal(write.body.state, "ready");
    assert.equal(write.body.totpSecret, "configured");
    const served = await post(baseUrl, "/v1/provider-grants/keeper-login", { token, tenant: TENANT, body: { providerUserId: EMAIL } });
    assert.equal(served.status, 200);
    assert.equal(served.body.email, EMAIL);
    assert.equal(served.body.password, PASSWORD);
    assert.equal(served.body.totpSecret, TOTP);
  } finally { await service.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("the keeper road refuses every other caller, and the owner-session road is unchanged", async () => {
  const { dir, service, baseUrl } = await startFixture();
  try {
    const keeperToken = await exchange(baseUrl, "restream-control", RESTREAM_CONTROL_CREDENTIAL);
    const otherServiceToken = await exchange(baseUrl, "chat-gateway", CHAT_GATEWAY_CREDENTIAL);
    // A different service identity with the same scope and an installed app
    // is refused: the actor pin is what fails.
    const otherService = await post(baseUrl, "/v1/identity/restream-login", { token: otherServiceToken, tenant: TENANT, body: { email: EMAIL, password: PASSWORD } });
    assert.equal(otherService.status, 403);
    // The keeper identity outside its allow-listed tenant is refused.
    const wrongTenant = await post(baseUrl, "/v1/identity/restream-login", { token: keeperToken, tenant: "tenant-b", body: { email: EMAIL, password: PASSWORD } });
    assert.equal(wrongTenant.status, 403);
    // No token at all is refused before anything else happens.
    const anonymous = await post(baseUrl, "/v1/identity/restream-login", { tenant: TENANT, body: { email: EMAIL, password: PASSWORD } });
    assert.equal(anonymous.status, 401);
    // A token that authenticates as nobody is refused.
    const bogus = await post(baseUrl, "/v1/identity/restream-login", { token: "bogus-token-that-authenticates-as-nobody", tenant: TENANT, body: { email: EMAIL, password: PASSWORD } });
    assert.equal(bogus.status, 403);
    // The keeper identity may write but may not read: reads stay owner-only.
    const keeperRead = await fetch(`${baseUrl}/v1/identity/restream-login`, { headers: { authorization: `Bearer ${keeperToken}`, "x-spmt-tenant": TENANT } });
    assert.equal(keeperRead.status, 403);
    // The owner road, unchanged: the workspace owner writes and reads; a
    // signed-in non-owner is refused.
    const ownerToken = service.auth.issueHumanSession({ userId: "owner-a", scopes: ["identity:read", "identity:write"], tenantIds: [TENANT] }).accessToken;
    const ownerWrite = await post(baseUrl, "/v1/identity/restream-login", { token: ownerToken, tenant: TENANT, body: { email: EMAIL, password: PASSWORD } });
    assert.equal(ownerWrite.status, 201);
    const ownerRead = await fetch(`${baseUrl}/v1/identity/restream-login`, { headers: { authorization: `Bearer ${ownerToken}`, "x-spmt-tenant": TENANT } });
    assert.equal(ownerRead.status, 200);
    const ownerStatus = await ownerRead.json();
    assert.equal(ownerStatus.configured, true);
    assert.equal(ownerStatus.providerUserId, EMAIL);
    const nonOwnerToken = service.auth.issueHumanSession({ userId: "owner-b", scopes: ["identity:read", "identity:write"], tenantIds: [TENANT] }).accessToken;
    const nonOwnerWrite = await post(baseUrl, "/v1/identity/restream-login", { token: nonOwnerToken, tenant: TENANT, body: { email: EMAIL, password: PASSWORD } });
    assert.equal(nonOwnerWrite.status, 403);
  } finally { await service.close(); rmSync(dir, { recursive: true, force: true }); }
});
