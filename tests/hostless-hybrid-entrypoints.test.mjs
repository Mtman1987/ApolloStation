import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const read = path => readFile(new URL("../" + path, import.meta.url), "utf8");

test("combined hybrid exposes separate, role-pinned Node 1 and Node 2 launchers", async () => {
  const [node1, node2, yaml, pkg, launcher] = await Promise.all([
    read("scripts/hostless/start-node1.mjs"),
    read("scripts/hostless/start-node2.mjs"),
    read("hostless.yaml"),
    read("package.json"),
    read("scripts/hostless/start-node.mjs"),
  ]);
  assert.match(node1, /APOLLO_NODE_ROLE\s*=\s*"node1"/);
  assert.match(node2, /APOLLO_NODE_ROLE\s*=\s*"node2"/);
  assert.match(yaml, /start_command:\s*"node scripts\/hostless\/start-node\.mjs"/);
  assert.match(pkg, /"hostless:node1":\s*"node scripts\/hostless\/start-node1\.mjs"/);
  assert.match(pkg, /"hostless:node2":\s*"node scripts\/hostless\/start-node2\.mjs"/);
  for (const service of ["apps/spmt-service/dist/provider-identity-start.js", "apps/discord-stream-hub/dist/web-server.js", "apps/spacemountain-web/dist/integrated-server.js", "apps/chat-gateway/dist/service-start.js", "apps/streamweaver/dist/web-server.js", "scripts/hostless/node2-ingress.mjs"]) {
    assert.ok(launcher.includes(service), "Hybrid service missing: " + service);
  }
  // Bulletin impeached by MT on 2026-12-22: it must NOT be supervised on Node 1.
  assert.equal(launcher.includes("tools/apollo-bulletin/server.mjs"), false, "Bulletin must not be started by the Node 1 supervisor");
});

test("Node 1 shell routes Nebula, StreamWeaver, and HearMeOut to Node 2", async () => {
  const launcher = await read("scripts/hostless/start-node.mjs");
  for (const name of ["NEBULA_ARCADE_ORIGIN", "STREAMWEAVER_WEB_ORIGIN", "HEARMEOUT_WEB_ORIGIN"]) {
    assert.ok(launcher.includes(name + ": process.env." + name + " || process.env.APOLLO_NODE2_ORIGIN"), name + " must resolve to Node 2");
  }
});

test("HearMeOut is built and launched by default on Node 2 (parity), explicit env wins, HEARMEOUT_ENABLED=0 opts out", async () => {
  const [pkg, launcher, ingress] = await Promise.all([
    read("package.json"),
    read("scripts/hostless/start-node.mjs"),
    read("scripts/hostless/node2-ingress.mjs"),
  ]);
  assert.match(pkg, /build:hostless[^\n]*apps\/hearmeout/);
  assert.match(launcher, /const hearMeOutDatabasePath = process\.env\.HEARMEOUT_ROOM_DATABASE_PATH\?\.trim\(\)/);
  assert.match(launcher, /if \(process\.env\.HEARMEOUT_ENABLED !== "0"\)/);
  assert.match(launcher, /apps\/hearmeout\/dist\/web-server\.js/);
  assert.match(ingress, /isHearMeOutPath/);
  assert.match(ingress, /hearMeOutPort/);
  assert.match(ingress, /api\/hearmeout\/rtc/);
});

test("browser automation has one Playwright runtime and no Puppeteer package dependency", async () => {
  const [restream, worker, workerLock, rootLock] = await Promise.all([
    read("services/restream-control/package.json"),
    read("apps/hearmeout/legacy-worker/package.json"),
    read("apps/hearmeout/legacy-worker/package-lock.json"),
    read("package-lock.json"),
  ]);
  assert.ok(JSON.parse(restream).dependencies.playwright);
  assert.ok(JSON.parse(worker).dependencies.playwright);
  assert.equal(JSON.parse(restream).dependencies.puppeteer, undefined);
  assert.equal(JSON.parse(worker).dependencies.puppeteer, undefined);
  assert.equal(workerLock.includes('"node_modules/puppeteer"'), false);
  assert.equal(rootLock.includes('"node_modules/puppeteer"'), false);
});

test("standalone keeper app is wired as its own dormant role on Account 1", async () => {
  const [keeperLauncher, pkg, launcher, ensure, build, folderDeploy, envSync] = await Promise.all([
    read("scripts/hostless/start-keeper.mjs"),
    read("package.json"),
    read("scripts/hostless/start-node.mjs"),
    read("scripts/hostless/ensure-node-app.mjs"),
    read("scripts/hostless/build-node.mjs"),
    read(".github/workflows/hostless-folder-deploy.yml"),
    read(".github/workflows/hostless-env-sync.yml"),
  ]);
  // Role-pinned launcher + package script, same pattern as the node wrappers.
  assert.match(keeperLauncher, /APOLLO_NODE_ROLE\s*=\s*"keeper"/);
  assert.match(pkg, /"hostless:keeper":\s*"node scripts\/hostless\/start-keeper\.mjs"/);
  // ensure-node-app can create/select the apollo-keeper project+app.
  assert.match(ensure, /keeper:\s*\{\s*label: "Lounge keeper \(Restream control\) — standalone app on Account 1",\s*app: "apollo-keeper"\s*\}/);
  // Supervisor composes the keeper role and dispatches to it.
  assert.match(launcher, /if \(role === "keeper"\)/);
  assert.match(launcher, /scripts\/hostless\/keeper-ingress\.mjs/);
  assert.match(launcher, /\(\{ node1, node2, node3, node4, node5, keeper \}\)\[role\]/);
  // Keeper payload is plain JavaScript only: no TypeScript apps to build.
  assert.match(build, /keeper: \[\]/);
  // Folder deploy can target the keeper app explicitly (never via "both")
  // and uploads with Account 1's token, because the app lives there.
  assert.match(folderDeploy, /- node: keeper\s*\n\s*app: apollo-keeper/);
  assert.match(folderDeploy, /matrix\.node == 'keeper' && secrets\.HOSTLESS_NODE1_TOKEN/);
  assert.match(folderDeploy, /inputs\.node == 'both' && matrix\.node != 'keeper'/);
  // Env sync targets Account 1 for keeper (Account 2 only on the
  // explicit keeper_account switch) and maps the dormant set: monitor
  // switches pinned off, fetch origin pointed at Node 1, and — since the
  // Commander's 2026-12-26 correction made the restream-control
  // registration crew work rather than his tap — the SPMT keeper service
  // token mapped from the existing RESTREAM_CONTROL_CREDENTIAL secret.
  // The Restream password is never mapped to the keeper; it fetches the
  // login from SPMT at start.
  assert.match(envSync, /inputs\.node == 'keeper' && secrets\.HOSTLESS_NODE1_TOKEN/);
  assert.match(envSync, /APOLLO_RUNTIME_KEEPER_RESTREAM_WATCHDOG_MODE: "monitor"/);
  assert.match(envSync, /APOLLO_RUNTIME_KEEPER_RESTREAM_AUTOMATION_ENABLED: "false"/);
  assert.match(envSync, /APOLLO_RUNTIME_KEEPER_SPMT_ORIGIN: "https:\/\/apollo-node-1\.hostless\.app"/);
  assert.match(envSync, /APOLLO_RUNTIME_KEEPER_SPMT_KEEPER_SERVICE_TOKEN: \$\{\{ secrets\.RESTREAM_CONTROL_CREDENTIAL \}\}/);
  assert.equal(envSync.includes("APOLLO_RUNTIME_KEEPER_RESTREAM_PASSWORD"), false);
});

test("Node 3 is created through the Hostless API at Free source-upload size, and create-only stops before sync and deploy", async () => {
  const [ensure, envSync] = await Promise.all([
    read("scripts/hostless/ensure-node-app.mjs"),
    read(".github/workflows/hostless-env-sync.yml"),
  ]);
  // Both API-created apps carry their explicit sizes in one table: the
  // keeper keeps its Account 1 remainder size, and Node 3 gets the
  // standard node size inside Account 3's empty free pool.
  assert.match(ensure, /keeper: \{ maxCpu: 0\.01, minMemory: 128, maxMemory: 128, hostlessFilePath: "hostless-keeper\.yaml" \}/);
  assert.match(ensure, /node3: \{ maxCpu: 0\.24, minMemory: 256, maxMemory: 256, hostlessFilePath: "hostless-node3\.yaml" \}/);
  assert.match(ensure, /webProcess: \{ minReplicas: 1, maxReplicas: 1, maxCpu: apiCreation\.maxCpu, minMemory: apiCreation\.minMemory, maxMemory: apiCreation\.maxMemory \}/);
  // Create-only mode is checked before the secret synchronization call,
  // so a create-only run can never sync secrets or reach the deploy code.
  assert.match(ensure, /process\.env\.APOLLO_CREATE_ONLY === "1"/);
  assert.ok(ensure.indexOf('APOLLO_CREATE_ONLY === "1"') < ensure.indexOf("await syncRuntimeSecrets(projectId, node.app)"), "create-only check must precede secret sync");
  // Env sync exposes the switch and keeps Node 3 on its own account token.
  assert.match(envSync, /create_only:/);
  assert.match(envSync, /APOLLO_CREATE_ONLY: \$\{\{ inputs\.create_only && '1' \|\| '' \}\}/);
  assert.match(envSync, /inputs\.node == 'node3' && secrets\.HOSTLESS_NODE3_TOKEN/);
});
