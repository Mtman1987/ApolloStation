import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createSpmtService } from "../apps/spmt-service/dist/index.js";
import { buildAppFrameTarget } from "../apps/spacemountain/dist/index.js";

const FIRST_PARTY = ["streamweaver", "nebula-arcade", "discord-stream-hub", "hearmeout", "stellar-core"];

async function withService(run) {
  const dir = mkdtempSync(join(tmpdir(), "fresh-tenant-"));
  const service = createSpmtService({ runtimeMode: "production", databasePath: join(dir, "spmt.db"), webhookKey: Buffer.alloc(32, 11), port: 0, host: "127.0.0.1" });
  try {
    await service.listen();
    const address = service.server.address();
    assert.ok(address && typeof address !== "string");
    await run(service, `http://127.0.0.1:${address.port}`);
  } finally {
    await service.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

async function registerAndLogin(base, username) {
  const registered = await fetch(`${base}/v1/auth/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username, displayName: username, password: "correct-horse-battery-staple" }) });
  assert.equal(registered.status, 201);
  const account = await registered.json();
  const login = await fetch(`${base}/v1/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username, password: "correct-horse-battery-staple" }) });
  assert.equal(login.status, 200);
  const session = await login.json();
  return { tenantId: account.tenantId, token: session.tokens.accessToken };
}

async function listInstalls(base, tenantId, token) {
  const response = await fetch(`${base}/v1/apps/installs`, { headers: { authorization: `Bearer ${token}`, "x-spmt-tenant": tenantId } });
  assert.equal(response.status, 200);
  return response.json();
}

test("fresh tenant registration installs the active first-party catalog apps", async () => {
  await withService(async (service, base) => {
    // Shared services install too when they are present in the catalog.
    for (const appId of ["commlink", "chat-gateway"]) {
      service.control.registerApp({ appId, name: appId, description: "shared service", version: "0.1.0", launchUrl: `https://spacemountain.live/apps/${appId}`, allowedScopes: [], surfaces: ["shell", "standalone"], status: "active" });
    }
    const { tenantId, token } = await registerAndLogin(base, "fresh-friend");
    const installs = await listInstalls(base, tenantId, token);
    for (const appId of [...FIRST_PARTY, "commlink", "chat-gateway"]) {
      const install = installs.find((item) => item.appId === appId);
      assert.ok(install, `${appId} installed for fresh tenant`);
      assert.equal(install.enabled, true, `${appId} enabled`);
    }
    // Nebula Arcade opens in the shell for the fresh tenant.
    const nebula = service.control.getApp("nebula-arcade");
    const target = buildAppFrameTarget(
      { appId: nebula.appId, name: nebula.name, description: nebula.description, version: nebula.version, launchUrl: nebula.launchUrl, surfaces: nebula.surfaces, allowedScopes: nebula.allowedScopes, installed: true, enabled: true, grantedScopes: installs.find((item) => item.appId === "nebula-arcade").grantedScopes },
      tenantId, "shell", "fresh-tenant-launch",
    );
    assert.match(target.url, /\/apps\/nebula-arcade/);
    assert.match(target.url, /surface=shell/);
  });
});

test("existing tenant without installs is backfilled on installs load, disabled stays disabled, repeats write nothing", async () => {
  await withService(async (service, base) => {
    // Tenant created outside the register path (pre-provisioning account).
    service.authority.ensureUser("usr_legacy_friend");
    service.control.registerTenant({ tenantId: "tenant_legacy_friend", ownerUserId: "usr_legacy_friend", displayName: "Legacy Friend" });
    service.authority.getOrCreateWorkspace("tenant_legacy_friend");
    service.data.registerUser({ userId: "usr_legacy_friend", username: "legacy-friend", displayName: "Legacy Friend", password: "correct-horse-battery-staple", tenantIds: ["tenant_legacy_friend"] });
    assert.equal(service.control.listInstalls("tenant_legacy_friend").length, 0);

    const login = await fetch(`${base}/v1/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username: "legacy-friend", password: "correct-horse-battery-staple" }) });
    assert.equal(login.status, 200);
    const token = (await login.json()).tokens.accessToken;

    const installs = await listInstalls(base, "tenant_legacy_friend", token);
    for (const appId of FIRST_PARTY) assert.equal(installs.find((item) => item.appId === appId)?.enabled, true, `${appId} backfilled`);

    // A disabled install is an existing record: backfill must not re-enable it,
    // and a repeat load must not rewrite any install row.
    service.control.disableApp("tenant_legacy_friend", "nebula-arcade");
    const before = JSON.stringify(service.control.listInstalls("tenant_legacy_friend"));
    const again = await listInstalls(base, "tenant_legacy_friend", token);
    assert.equal(again.find((item) => item.appId === "nebula-arcade")?.enabled, false);
    assert.equal(JSON.stringify(service.control.listInstalls("tenant_legacy_friend")), before);
  });
});

test("commlink opens without a catalog card and background polling cannot reset an open app", () => {
  const base = readFileSync(new URL("../apps/spacemountain/src/shell-ui-base.ts", import.meta.url), "utf8");
  const wrapper = readFileSync(new URL("../apps/spacemountain/src/shell-ui.ts", import.meta.url), "utf8");
  const client = readFileSync(new URL("../apps/spacemountain-web/src/client.ts", import.meta.url), "utf8");

  // Commlink shared service: no install gate on click, ?app=, body, or update.
  assert.match(base, /COMMLINK_CARD/);
  assert.match(base, /node\.dataset\.launchApp === "commlink" \? COMMLINK_CARD/);
  assert.match(base, /requestedApp === "commlink" \|\| this\.shellApp\(requestedApp\)/);
  assert.match(base, /if \(this\.activeAppId === "commlink"\) return this\.commlink\(\);/);
  assert.match(base, /this\.activeAppId !== "commlink" && !this\.shellApp\(this\.activeAppId\)/);
  assert.match(base, /activeAppId === "commlink" \? this\.commlinkCard\(\)/);

  // Background updates fold in silently while an app is open; unchanged data
  // never renders; explicit forum actions still force a render.
  assert.match(base, /updateEvents\(events:[\s\S]*?JSON\.stringify\(events\) === JSON\.stringify\(this\.snapshot\.events\)\) return;[\s\S]*?if \(!this\.activeAppId \|\| this\.activeAppId === "commlink"\) this\.render\(\);/);
  assert.match(base, /updateForumPosts\(forumPosts: object\[\], force = false\)/);
  assert.match(base, /if \(force \|\| !this\.activeAppId\) this\.render\(\);/);
  assert.match(client, /updateForumPosts\(await fetchForumPosts\(principal\.tenantIds\[0\]!\), true\)/);

  // Shell re-renders preserve the live embedded iframe node (registry reload
  // cannot reset the open app to its home page), and the frame host is not
  // torn down by a transient snapshot.
  assert.match(base, /preserveFrame/);
  assert.match(base, /existingMain\.insertAdjacentHTML\("beforebegin"/);
  assert.match(base, /data-shell-app-id=/);
  assert.match(wrapper, /if \(frame === this\.appFrame && this\.appFrameHost\) \{ this\.appFrameHost\.sync\(\); this\.applyAppSurfaceManifest\(\); return; \}\s+const appId = this\.options\.root\.dataset\.spmtApp/);

  // Uninstalled listed app: install in place, then open inside the shell.
  assert.match(client, /if \(!app\.installed\) \{[\s\S]*?await controller\.installApp\(principal\.tenantIds\[0\]!, app\.appId, app\.allowedScopes\);[\s\S]*?shellUi\?\.openAppId\(app\.appId\); return;/);
});
