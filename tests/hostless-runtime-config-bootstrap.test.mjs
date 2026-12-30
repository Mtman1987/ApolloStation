import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { resolveNebulaServerTarget } from "../scripts/hostless/nebula-runtime-config.mjs";
import { optionalWorkerEnabled } from "../scripts/hostless/worker-flags.mjs";

const entry = new URL("../scripts/hostless/start-node.mjs", import.meta.url);

test("Hostless bootstrap starts Nebula with an empty connection registry before OAuth provisioning", async () => {
  const directory = mkdtempSync(join(tmpdir(), "apollo-runtime-config-"));
  try {
    const dshPath = join(directory, "dsh", "runtime.json");
    const nebulaPath = join(directory, "nebula", "runtime.json");
    // The supervisor is long-running by design: every Node 2 service restarts
    // on exit instead of stopping the node, so this test must terminate it
    // explicitly once the bootstrap config files are written.
    const child = spawn(process.execPath, [entry.pathname], {
      env: {
        ...process.env,
        APOLLO_NODE_ROLE: "node2",
        DSH_RUNTIME_CONFIG_PATH: dshPath,
        SPMT_DSH_LIVE_RUNTIME_ENABLED: "1",
        NEBULA_ARCADE_RUNTIME_CONFIG_PATH: nebulaPath,
        NEBULA_ARCADE_PROVIDER_RUNTIME_ENABLED: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", chunk => { output += chunk; });
    child.stderr.on("data", chunk => { output += chunk; });
    try {
      const deadline = Date.now() + 15000;
      while (!existsSync(nebulaPath) || !existsSync(dshPath)) {
        if (child.exitCode !== null) throw new Error("bootstrap exited early: " + output);
        if (Date.now() > deadline) throw new Error("bootstrap config not written in time: " + output);
        await new Promise(resolve => setTimeout(resolve, 100));
      }
    } finally {
      child.kill("SIGTERM");
      await Promise.race([
        new Promise(resolve => child.once("exit", resolve)),
        new Promise(resolve => setTimeout(() => { child.kill("SIGKILL"); resolve(); }, 10000)),
      ]);
    }
    assert.deepEqual(JSON.parse(readFileSync(nebulaPath, "utf8")), {
      schemaVersion: 1,
      revision: "hostless-chat-gateway-connection-registry-v3",
      tenants: [],
    });
    assert.deepEqual(JSON.parse(readFileSync(dshPath, "utf8")), {
      schemaVersion: 1,
      pollIntervalSeconds: 60,
      tenants: [],
    });
    assert.equal(statSync(dshPath).mode & 0o777, 0o600);
    assert.equal(statSync(nebulaPath).mode & 0o777, 0o600);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("Hostless bootstrap rejects malformed explicit runtime JSON instead of silently replacing it", () => {
  const directory = mkdtempSync(join(tmpdir(), "apollo-runtime-config-invalid-"));
  try {
    const dshPath = join(directory, "dsh.json");
    const result = spawnSync(process.execPath, [entry.pathname], {
      encoding: "utf8",
      env: {
        ...process.env,
        APOLLO_NODE_ROLE: "invalid-test-role",
        DSH_RUNTIME_CONFIG_PATH: dshPath,
        DSH_RUNTIME_CONFIG_JSON: "{not-json",
      },
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /DSH_RUNTIME_CONFIG_JSON must contain valid JSON/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("Hostless bootstrap derives Nebula config for the owner tenant only (owner-central fence)", () => {
  const directory = mkdtempSync(join(tmpdir(), "apollo-runtime-config-owner-central-"));
  try {
    const nebulaPath = join(directory, "nebula", "runtime.json");
    const connections = [
      { schemaVersion: 1, tenantId: "spacemountainlive", provider: "twitch", connectionId: "twitch-owner", channelId: "spacemountainlive", desired: true },
      { schemaVersion: 1, tenantId: "spacemountainlive", provider: "discord", connectionId: "discord-owner", channelId: "guild-owner", desired: true },
      { schemaVersion: 1, tenantId: "tenant-a", provider: "twitch", connectionId: "twitch-a", channelId: "owner_a", desired: true },
      { schemaVersion: 1, tenantId: "tenant-b", provider: "kick", connectionId: "kick-b", channelId: "owner_b", desired: false },
    ];
    const result = spawnSync(process.execPath, [entry.pathname], {
      encoding: "utf8",
      env: {
        ...process.env,
        APOLLO_NODE_ROLE: "invalid-test-role",
        NEBULA_ARCADE_PROVIDER_RUNTIME_ENABLED: "1",
        NEBULA_ARCADE_RUNTIME_CONFIG_PATH: nebulaPath,
        CHAT_GATEWAY_CONNECTIONS: JSON.stringify(connections),
      },
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /APOLLO_NODE_ROLE must be node1, node2, node3, node4, node5 or keeper/);
    const config = JSON.parse(readFileSync(nebulaPath, "utf8"));
    // Owner-central (MT ruling, 2026-12-29): only the spacemountainlive
    // tenant's connections become Nebula channels; every other tenant's
    // connections are fenced out of the derived config entirely.
    assert.equal(config.tenants.length, 1);
    assert.deepEqual(config.tenants.map(t => t.tenantId), ["spacemountainlive"]);
    assert.deepEqual(config.tenants[0].channels.map(c => c.provider), ["twitch", "discord"]);
    assert.equal(config.tenants[0].channels[0].stateChannelId, "spacemountainlive");
    assert.equal(statSync(nebulaPath).mode & 0o777, 0o600);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("Node 2 empty Nebula registry exports separate GitHub environment lines", () => {
  const workflow = readFileSync(new URL("../.github/workflows/hostless-node2-fast-deploy.yml", import.meta.url), "utf8");
  assert.match(workflow, /APOLLO_NODE2_NEBULA_ENABLED=1\\n/);
  assert.match(workflow, /NEBULA_ARCADE_RUNTIME_CONFIG_JSON=\$\{JSON\.stringify\(config\)\}/);
  assert.match(workflow, /NEBULA_ARCADE_RUNTIME_CONFIG_PATH=\/tmp\/apollo-nebula-runtime\.json/);
  assert.doesNotMatch(workflow, /APOLLO_NODE2_NEBULA_ENABLED=1\\\\nNEBULA_ARCADE_RUNTIME_CONFIG_JSON=/);
});

test("Hostless Node 2 discovers provider connections from SPMT instead of an Actions registry secret", () => {
  const release = readFileSync(new URL("../.github/workflows/hostless-three-node-deploy.yml", import.meta.url), "utf8");
  assert.match(release, /SPMT_ORIGIN: "https:\/\/apollo-node-1\.hostless\.app"/);
  assert.match(release, /CHAT_GATEWAY_WORKER_CREDENTIAL: \$\{\{ secrets\.CHAT_GATEWAY_WORKER_CREDENTIAL \}\}/);
  for (const path of ["../.github/workflows/hostless-three-node-deploy.yml", "../.github/workflows/hostless-node2-fast-deploy.yml"]) {
    const workflow = readFileSync(new URL(path, import.meta.url), "utf8");
    assert.doesNotMatch(workflow, /secrets\.CHAT_GATEWAY_CONNECTIONS/);
    assert.doesNotMatch(workflow, /APOLLO_RUNTIME_NODE2_CHAT_GATEWAY_CONNECTIONS:/);
  }
});
test("Hostless release preflight verifies the shared database and carries no recovered-staging requirement", () => {
  const workflow = readFileSync(new URL("../.github/workflows/hostless-three-node-deploy.yml", import.meta.url), "utf8");
  // MT's start word (2026-12-29 03:47 CST) retired the recovered-staging
  // check on option (i), superseding the four assertions this test carried
  // before Slice 21 step 2: the check required the shared database to hold
  // apollo_recovered_json_stage_v1 with exactly 5,748 rows and refused
  // otherwise, but the new shared database is empty under MT's standing
  // no-seed order (2026-12-28 22:47 CST), so the gate could only pass
  // against a seeded database. The preflight now verifies reachability and
  // a shared endpoint only; the assertions below pin the retired state so
  // the check cannot silently return.
  assert.doesNotMatch(workflow, /Recovered-data staging table is missing/);
  assert.doesNotMatch(workflow, /refusing to deploy an empty recovery state/);
  assert.doesNotMatch(workflow, /stagedDocuments !== 5748/);
  assert.doesNotMatch(workflow, /expectedBySource/);
  assert.match(workflow, /await db\.execute\("SELECT 1", \[\], true\)/);
});
test("Hostless Node 1 and Node 2 verify the same canonical Turso database URL", () => {
  const workflow = readFileSync(new URL("../.github/workflows/hostless-three-node-deploy.yml", import.meta.url), "utf8");
  assert.match(workflow, /SHARED_TURSO_DATABASE_URL: \$\{\{ secrets\.TURSO_DATABASE_URL \|\| vars\.TURSO_DATABASE_URL/);
  assert.match(workflow, /\["node1", process\.env\.SHARED_TURSO_DATABASE_URL, process\.env\.NODE1_TURSO_AUTH_TOKEN\]/);
  assert.match(workflow, /\["node2", process\.env\.SHARED_TURSO_DATABASE_URL, process\.env\.NODE2_TURSO_AUTH_TOKEN\]/);
  assert.match(workflow, /normalizeTursoUrl\(pairs\[0\]\[1\]\) !== normalizeTursoUrl\(pairs\[1\]\[1\]\)/);
  assert.doesNotMatch(workflow, /secrets\.NODE[12]_TURSO_DATABASE_URL/);
  // Runtime database values remain Hostless-authoritative; this workflow only
  // validates the shared endpoint and does not overwrite node environment values.
  assert.doesNotMatch(workflow, /APOLLO_RUNTIME_NODE[12]_TURSO_DATABASE_URL:/);
});


test("production app launch defaults to SpaceMountain while the SPMT bridge stays on its identity origin", () => {
  const launcher = readFileSync(new URL("../apps/spmt-service/src/provider-identity-start.ts", import.meta.url), "utf8");
  const service = readFileSync(new URL("../apps/spmt-service/src/index.ts", import.meta.url), "utf8");
  const browser = readFileSync(new URL("../apps/spacemountain-web/src/client.ts", import.meta.url), "utf8");
  assert.ok(launcher.includes('SPMT_APP_LAUNCH_BASE_URL ?? "https://spacemountain.live"'));
  assert.ok(service.includes('SPMT_APP_LAUNCH_BASE_URL ?? "https://spacemountain.live"'));
  assert.ok(browser.includes('"/v1/auth/session/bridge-login"'));
  assert.ok(!browser.includes('"/v1/auth/session/claim"'));
  assert.ok(!browser.includes("api/oauth/authorize"));
  assert.ok(!browser.includes("beginSpmtSso"));
  assert.ok(!browser.includes("canonicalOAuthRedirectUri"));
  // MT's geography ruling (main chat, 2026-12-28 ~21:15 CST) supersedes the
  // two assertions this test carried before Slice 21 Part 2: the fixed
  // system's roads live on the node addresses ("no spmt"), so the shell no
  // longer opens spmt.live's bridge-JSON page (the paste form and the
  // bridge-login post above remain), and the launcher's public base
  // defaults to the node address — the identity origin IS the node
  // address now. The spmt.live sign-in itself is untouched and works;
  // what changed is that Apollo no longer points at the bridge into it,
  // which was never connected (MT, 2026-12-28 ~22:13-22:14 CST).
  assert.ok(!browser.includes("spmt.live/api/session/bridge"));
  assert.ok(browser.includes('"/v1/auth/session/bridge-login"'));
  assert.ok(launcher.includes('SPMT_PUBLIC_URL ?? "https://apollo-node-1.hostless.app"'));
});

test("Node 1 always pins the OAuth callback base to its stable Hostless origin", () => {
  const script = readFileSync(new URL("../scripts/hostless/ensure-node-app.mjs", import.meta.url), "utf8");
  assert.match(script, /nodeKey === "node1"[\s\S]*?SPMT_PUBLIC_URL=https:\/\/apollo-node-1\.hostless\.app/);
  assert.match(script, /custom domain is an additional alias, not the callback origin/);
});

test("Hostless recovery release keeps bounded polling, parallelizes independent nodes, and probes recovery routes safely", () => {
  const script = readFileSync(new URL("../scripts/hostless/ensure-node-app.mjs", import.meta.url), "utf8");
  const release = readFileSync(new URL("../.github/workflows/hostless-three-node-deploy.yml", import.meta.url), "utf8");
  const diagnostics = readFileSync(new URL("../.github/workflows/hostless-runtime-log-diagnostics.yml", import.meta.url), "utf8");

  assert.ok(script.includes('"deploy", "status", String(deploymentId), "--json", "--wait", "--timeout", "60"'));
  assert.ok(script.includes("timeout: 75 * 1000,"));
  assert.ok(script.includes("timeoutMs: 20 * 60 * 1000,"));
  assert.ok(script.includes("checking the exact deployment through the Hostless API"));
  assert.ok(script.includes("waitForHostlessDeployment({"));
  assert.ok(script.includes('event?.type === "deployment"'));
  assert.ok(script.includes("isHostlessDeploymentSuccessful(finalStatus)"));
  assert.ok(!script.includes("const deadline = Date.now() + 10 * 60 * 1000;"));
  // Folder deploy is the default deploy path (MT, 2026-12-16): the release
  // workflow gates + detects, then calls the reusable folder deploy.
  const folder = readFileSync(new URL("../.github/workflows/hostless-folder-deploy.yml", import.meta.url), "utf8");
  assert.ok(release.includes("uses: ./.github/workflows/hostless-folder-deploy.yml"));
  assert.ok(release.includes("group: apollo-hostless-release-${{ github.ref }}"));
  assert.ok(folder.includes("workflow_call:"));
  assert.ok(folder.includes("group: apollo-hostless-folder-deploy"));
  assert.ok(folder.includes("fail-fast: false"));
  assert.ok(diagnostics.includes("apollo-recovery-start"));
  assert.ok(diagnostics.includes("/v1/auth/linked-provider-recovery/start?provider=$provider"));
  assert.ok(diagnostics.includes("callbackHost="));
  assert.ok(diagnostics.includes("cookieNames="));
  assert.ok(diagnostics.includes("Recovery password endpoint without ticket"));
});

test("Hostless deploy uses a focused Node 1 and Node 2 build graph", () => {
  const packageJson = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const hostless = readFileSync(new URL("../hostless.yaml", import.meta.url), "utf8");
  const build = packageJson.scripts["build:hostless"];
  assert.match(build, /^tsc -b /);
  for (const app of ["apps/spmt-service", "apps/spacemountain-web", "apps/chat-gateway", "apps/streamweaver", "apps/discord-stream-hub", "apps/nebula-arcade"]) {
    assert.ok(build.includes(app), "Hostless build must include " + app);
  }
  assert.match(build, /scripts\/build-rtc-browser\.mjs$/);
  for (const setting of ["min_cpu: 1", "max_cpu: 4", "min_memory: 1024", "max_memory: 4096"]) assert.ok(hostless.includes(setting), "Hostless build resources must include " + setting);
  assert.match(hostless, /npm ci --prefer-offline --no-audit --no-fund --no-progress && (?:npm run build:hostless|node scripts\/hostless\/build-node\.mjs)/);
  const workflow = readFileSync(new URL("../.github/workflows/hostless-three-node-deploy.yml", import.meta.url), "utf8");
  assert.match(workflow, /Build focused Node 1 and Node 2 Hostless runtime[\s\S]*?run: npm run build:hostless/);
  assert.match(workflow, /\[node1-only\]/);
  assert.match(workflow, /Node 1-only deployment requested/);
});

test("Hostless deployment orchestrator passes Node syntax validation", () => {
  const script = new URL("../scripts/hostless/ensure-node-app.mjs", import.meta.url);
  const result = spawnSync(process.execPath, ["--check", script.pathname], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr || result.stdout);
});


test("Node 2 fast deploy copies the canonical Discord bot token into the Chat Gateway runtime", () => {
  const workflow = readFileSync(new URL("../.github/workflows/hostless-node2-fast-deploy.yml", import.meta.url), "utf8");
  assert.match(workflow, /APOLLO_RUNTIME_NODE2_DISCORD_BOT_TOKEN: \$\{\{ secrets\.DISCORD_BOT_TOKEN \}\}/);
});


test("Node 2 fast deploy persists the mapped Discord bot token to Hostless", () => {
  const workflow = readFileSync(new URL("../.github/workflows/hostless-node2-fast-deploy.yml", import.meta.url), "utf8");
  assert.match(workflow, /APOLLO_RUNTIME_NODE2_DISCORD_BOT_TOKEN:.*secrets\.DISCORD_BOT_TOKEN/);
  assert.match(workflow, /APOLLO_SYNC_RUNTIME_SECRETS: "1"/);
});


test("Nebula public front door starts on the existing system tenant/channel before OAuth discovery", () => {
  assert.deepEqual(
    resolveNebulaServerTarget({ schemaVersion: 1, tenants: [] }, "spacemountainlive", "mtman1987"),
    { tenantId: "spacemountainlive", channelId: "mtman1987" },
  );
});

test("Nebula public front door prefers the discovered tenant and Twitch channel", () => {
  assert.deepEqual(
    resolveNebulaServerTarget({
      schemaVersion: 1,
      tenants: [
        { tenantId: "spacemountainlive", channels: [
          { provider: "twitch", connectionId: "twitch-live", channelId: "mtman1987" },
        ] },
      ],
    }, "spacemountainlive", "mtman1987"),
    { tenantId: "spacemountainlive", channelId: "mtman1987" },
  );
});

test("Nebula public front door does not guess when no tenant or channel fallback exists", () => {
  assert.equal(resolveNebulaServerTarget({ schemaVersion: 1, tenants: [] }, "", ""), undefined);
});


test("Node 1 disables optional Stellar Chat when its existing worker credential is absent", () => {
  assert.equal(optionalWorkerEnabled("1", undefined), false);
  assert.equal(optionalWorkerEnabled("1", "   "), false);
  assert.equal(optionalWorkerEnabled("1", "existing-worker-credential"), true);
  assert.equal(optionalWorkerEnabled("", "existing-worker-credential"), false);

  const startNode = readFileSync(new URL("../scripts/hostless/start-node.mjs", import.meta.url), "utf8");
  assert.match(startNode, /SPMT_STELLAR_CHAT_ENABLED:\s*stellarChatEnabled\s*\?\s*"1"\s*:\s*""/);
  assert.match(startNode, /Optional Stellar Chat disabled because STELLAR_WORKER_CREDENTIAL is not configured/);

  const release = readFileSync(new URL("../.github/workflows/hostless-three-node-deploy.yml", import.meta.url), "utf8");
  // Runtime env is Hostless-authoritative under folder deploy; release no longer syncs it.
  assert.doesNotMatch(release, /APOLLO_RUNTIME_NODE1_SPMT_STELLAR_CHAT_ENABLED:/);
});


test("canonical Hostless release wrapper forces both nodes and keeps validation enabled", () => {
  const trigger = readFileSync(new URL("../scripts/release-trigger/trigger-hostless-release.mjs", import.meta.url), "utf8");
  assert.ok(trigger.includes('deploy: "true"'));
  assert.ok(trigger.includes('node: "both"'));
  assert.ok(trigger.includes('detect_changes: "false"'));
  assert.ok(trigger.includes('skip_validation: "false"'));
});

