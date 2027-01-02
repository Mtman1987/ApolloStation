import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  SpaceMountainShellController,
  buildAppFrameTarget,
  shipyardRegistrySignature,
} from "../apps/spacemountain/dist/index.js";

const card = {
  appId: "orbit-beacon",
  name: "Orbit Beacon",
  description: "Inert fixture",
  version: "1.0.0",
  launchUrl: "https://example.test/sandbox/beacon",
  iconUrl: "https://example.test/beacon.png",
  surfaces: ["standalone", "shell"],
  allowedScopes: ["xp:read", "identity:read"],
  installed: true,
  enabled: true,
  grantedScopes: ["xp:read"],
};

test("Shipyard registry signature changes for every hot-visible card field", () => {
  const base = shipyardRegistrySignature([card]);
  const changes = [
    { name: "Orbit Beacon Two" },
    { description: "Updated fixture" },
    { version: "1.0.1" },
    { launchUrl: "https://example.test/sandbox/beacon-v2" },
    { iconUrl: "https://example.test/beacon-v2.png" },
    { surfaces: ["standalone"] },
    { allowedScopes: ["identity:read"] },
    { installed: false, enabled: false, grantedScopes: [] },
    { enabled: false },
    { grantedScopes: ["identity:read", "xp:read"] },
  ];
  for (const change of changes) {
    assert.notEqual(shipyardRegistrySignature([{ ...card, ...change }]), base, JSON.stringify(change));
  }
  assert.equal(
    shipyardRegistrySignature([{ ...card, surfaces: [...card.surfaces].reverse(), allowedScopes: [...card.allowedScopes].reverse() }]),
    base,
  );
});

test("registry watch signature sees hot additions, launch-only updates, and install changes", async () => {
  let apps = [];
  let installs = [];
  const controller = new SpaceMountainShellController({
    listApps: async () => apps,
    listInstalls: async () => installs,
  });
  const empty = await controller.loadRegistrySignature("tenant-a");
  apps = [{
    appId: card.appId,
    name: card.name,
    description: card.description,
    version: card.version,
    launchUrl: card.launchUrl,
    iconUrl: card.iconUrl,
    surfaces: card.surfaces,
    allowedScopes: card.allowedScopes,
    status: "active",
  }];
  const available = await controller.loadRegistrySignature("tenant-a");
  assert.notEqual(available, empty);
  apps = [{ ...apps[0], launchUrl: "https://example.test/sandbox/beacon-v2" }];
  const launchUpdated = await controller.loadRegistrySignature("tenant-a");
  assert.notEqual(launchUpdated, available);
  installs = [{ appId: card.appId, enabled: true, grantedScopes: ["xp:read", "stale:write"] }];
  const installed = await controller.loadRegistrySignature("tenant-a");
  assert.notEqual(installed, launchUpdated);
  assert.equal(installed, shipyardRegistrySignature([{ ...card, launchUrl: apps[0].launchUrl, grantedScopes: ["xp:read"] }]));
  installs = [{ ...installs[0], enabled: false }];
  assert.notEqual(await controller.loadRegistrySignature("tenant-a"), installed);
});

test("launch target never requests a scope the current catalog no longer allows", () => {
  const target = buildAppFrameTarget(
    { ...card, grantedScopes: ["xp:read", "stale:write"] },
    "tenant-a",
    "standalone",
    "launch-1",
  );
  assert.deepEqual(target.launch.requestedScopes, ["xp:read"]);
});

test("web client watches catalog and installs through the shared signature", () => {
  const client = readFileSync(new URL("../apps/spacemountain-web/src/client.ts", import.meta.url), "utf8");
  assert.match(client, /registryFingerprint = shipyardRegistrySignature\(snapshot\.apps\)/);
  assert.match(client, /controller\.loadRegistrySignature\(currentPrincipal\.tenantIds\[0\]!\)/);
  assert.match(client, /let watchingRegistry = false/);
  assert.doesNotMatch(client, /function registrySignature/);
});
