import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AuthorityService } from "../packages/authority-core/dist/index.js";
import { AuthService } from "../packages/auth-core/dist/index.js";
import { SqliteAuthorityStore } from "../packages/authority-sqlite/dist/index.js";
import { PlatformOperations } from "../packages/platform-ops/dist/index.js";
import { ControlService } from "../packages/control-core/dist/index.js";
import { PlatformApiAdapter } from "../packages/api-adapter/dist/index.js";
import { SpmtClient } from "../packages/sdk/dist/index.js";
import { runSpmtCli } from "../packages/cli/dist/index.js";
import { SpmtMcpServer, SPMT_MCP_PROTOCOL_VERSION } from "../packages/mcp/dist/index.js";

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "spmt-app-submissions-"));
  const store = new SqliteAuthorityStore(join(dir, "authority.db"));
  let tick = 0;
  const now = () => new Date(Date.parse("2027-01-02T13:42:00.000Z") + (++tick) * 1000).toISOString();
  const authority = new AuthorityService({ store, now });
  for (const user of ["publisher-1", "publisher-2", "reviewer-1", "member-1"]) authority.ensureUser(user);
  authority.getOrCreateWorkspace("tenant-a");
  const auth = new AuthService({ store, now });
  const control = new ControlService({ store, now });
  control.registerTenant({ tenantId: "tenant-a", ownerUserId: "publisher-1", displayName: "Tenant A" });
  control.registerApp({ appId: "first-party-app", name: "First Party", description: "Seeded by SPMT", version: "1.0.0", launchUrl: "https://first-party.example/", allowedScopes: ["workspace:read"], surfaces: ["shell"], status: "active" });
  const operations = new PlatformOperations(auth, authority, control);
  const api = new PlatformApiAdapter(operations);
  const clientFor = (userId, scopes) => {
    const token = auth.issueHumanSession({ userId, scopes, tenantIds: ["tenant-a"] }).accessToken;
    return new SpmtClient({
      baseUrl: "https://green.spmt.invalid", appId: "developer-console", getAccessToken: () => token,
      fetchImpl: async (url, init = {}) => {
        const parsed = new URL(String(url));
        const headers = Object.fromEntries(new Headers(init.headers).entries());
        const body = typeof init.body === "string" && init.body ? JSON.parse(init.body) : undefined;
        const response = api.handle({ method: init.method ?? "GET", path: `${parsed.pathname}${parsed.search}`, headers, ...(body === undefined ? {} : { body }) });
        return new Response(response.body === undefined ? null : JSON.stringify(response.body), { status: response.status, headers: { "content-type": "application/json" } });
      },
    });
  };
  const publisher = clientFor("publisher-1", ["apps:read", "apps:register", "apps:install"]);
  const otherPublisher = clientFor("publisher-2", ["apps:read", "apps:register", "apps:install"]);
  const reviewer = clientFor("reviewer-1", ["apps:read", "apps:register"]);
  const member = clientFor("member-1", ["apps:read", "apps:install"]);
  return { dir, store, auth, control, operations, api, publisher, otherPublisher, reviewer, member };
}

function cleanup(env) { env.store.close(); rmSync(env.dir, { recursive: true, force: true }); }

const manifest = (overrides = {}) => ({
  appId: "canary-app", name: "Canary App", description: "External canary", version: "1.0.0",
  launchUrl: "https://canary.example/", allowedScopes: ["workspace:read", "workspace:write", "events:*"],
  surfaces: ["standalone"], status: "active", ...overrides,
});

test("submission stays unpublished and uninstallable until manual review publishes the exact manifest", async () => {
  const env = setup();
  try {
    const submission = await env.publisher.registerApp(manifest());
    assert.equal(submission.state, "pending-review");
    assert.match(submission.manifestDigest, /^sha256:[0-9a-f]{64}$/);
    assert.deepEqual(submission.findings.map((item) => item.code).sort(), ["missing-icon", "wildcard-scope", "write-scope"]);
    assert.deepEqual((await env.publisher.listApps()).map((app) => app.appId), ["first-party-app"]);
    await assert.rejects(() => env.publisher.installApp("tenant-a", "canary-app"), /does not exist|not found/i);

    const again = await env.publisher.registerApp(manifest());
    assert.equal(again.submissionId, submission.submissionId, "identical resubmission is idempotent");
    const revised = await env.publisher.registerApp(manifest({ version: "1.0.1" }));
    assert.equal(revised.submissionId, submission.submissionId, "revision replaces the pending submission");
    assert.equal(revised.manifest.version, "1.0.1");
    assert.notEqual(revised.manifestDigest, submission.manifestDigest);

    const reviewed = await env.reviewer.reviewAppSubmission(revised.submissionId, "publish", "canary approved");
    assert.equal(reviewed.state, "published");
    assert.equal(reviewed.reviewedByUserId, "reviewer-1");
    const app = env.control.getApp("canary-app");
    assert.equal(app.version, "1.0.1");
    assert.equal(app.publisherUserId, "publisher-1");
    assert.equal(app.manifestDigest, revised.manifestDigest);
    assert.equal(app.publicationState, "published");
    await env.publisher.installApp("tenant-a", "canary-app", ["workspace:read"]);
    await assert.rejects(() => env.reviewer.reviewAppSubmission(revised.submissionId, "publish"), /already published/i);
  } finally { cleanup(env); }
});

test("update stays pending beside the live version, rejection keeps it, suspension blocks installs and reinstatement restores", async () => {
  const env = setup();
  try {
    const first = await env.publisher.registerApp(manifest({ allowedScopes: ["workspace:read"] }));
    await env.reviewer.reviewAppSubmission(first.submissionId, "publish");
    await env.publisher.installApp("tenant-a", "canary-app");

    const update = await env.publisher.registerApp(manifest({ version: "2.0.0", allowedScopes: ["workspace:read"] }));
    assert.equal(env.control.getApp("canary-app").version, "1.0.0", "live version untouched while update is pending");
    await env.reviewer.reviewAppSubmission(update.submissionId, "reject", "not ready");
    assert.equal(env.control.getApp("canary-app").version, "1.0.0", "rejected update never disturbs the live version");

    const update2 = await env.publisher.registerApp(manifest({ version: "2.0.1", allowedScopes: ["workspace:read"] }));
    await env.reviewer.reviewAppSubmission(update2.submissionId, "publish");
    assert.equal(env.control.getApp("canary-app").version, "2.0.1");

    const suspended = await env.reviewer.suspendApp("canary-app");
    assert.equal(suspended.status, "disabled");
    assert.equal(suspended.publicationState, "suspended");
    assert.deepEqual((await env.publisher.listApps()).map((app) => app.appId), ["first-party-app"]);
    await assert.rejects(() => env.publisher.installApp("tenant-a", "canary-app"), /disabled/i);
    assert.equal(env.control.listInstalls("tenant-a").find((item) => item.appId === "canary-app").enabled, true, "install record preserved");

    const reinstate = await env.publisher.registerApp(manifest({ version: "2.0.1", allowedScopes: ["workspace:read"] }));
    await env.reviewer.reviewAppSubmission(reinstate.submissionId, "publish");
    assert.equal(env.control.getApp("canary-app").status, "active");
    assert.ok((await env.publisher.listApps()).some((app) => app.appId === "canary-app"));
  } finally { cleanup(env); }
});

test("publisher ownership, first-party protection, and scope gates hold across SDK, CLI, and MCP", async () => {
  const env = setup();
  try {
    await assert.rejects(() => env.publisher.registerApp(manifest({ appId: "first-party-app" })), /first-party/i);
    const submission = await env.publisher.registerApp(manifest({ allowedScopes: ["workspace:read"] }));
    await assert.rejects(() => env.otherPublisher.registerApp(manifest({ version: "9.9.9", allowedScopes: ["workspace:read"] })), /pending submission from another publisher/i);
    await env.reviewer.reviewAppSubmission(submission.submissionId, "publish");
    await assert.rejects(() => env.otherPublisher.registerApp(manifest({ version: "9.9.9", allowedScopes: ["workspace:read"] })), /another publisher/i);
    await assert.rejects(() => env.member.listAppSubmissions(), /apps:register|permission|denied|scope/i);
    await assert.rejects(() => env.member.registerApp(manifest({ appId: "member-app" })), /apps:register|permission|denied|scope/i);

    const cliList = await runSpmtCli(["apps", "submissions", "canary-app"], env.reviewer);
    assert.equal(cliList.length, 1);
    assert.equal(cliList[0].state, "published");

    const reviewerToken = env.auth.issueHumanSession({ userId: "reviewer-1", scopes: ["apps:read", "apps:register"], tenantIds: ["tenant-a"] }).accessToken;
    const mcp = new SpmtMcpServer(env.operations);
    const tools = mcp.handle({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { accessToken: reviewerToken, protocolVersion: SPMT_MCP_PROTOCOL_VERSION });
    for (const name of ["spmt.apps.submissions", "spmt.apps.review", "spmt.apps.suspend"]) {
      assert.ok(tools.result.tools.some((item) => item.name === name), name);
    }
    const suspended = mcp.handle({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "spmt.apps.suspend", arguments: { appId: "canary-app" } } }, { accessToken: reviewerToken, protocolVersion: SPMT_MCP_PROTOCOL_VERSION });
    assert.equal(suspended.result.structuredContent.publicationState, "suspended");
    assert.ok(env.store.listAudit().some((item) => item.action === "apps.review"));
    assert.ok(env.store.listAudit().some((item) => item.action === "apps.suspend"));
  } finally { cleanup(env); }
});
