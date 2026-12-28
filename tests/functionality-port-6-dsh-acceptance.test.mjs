import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  combineDshAcceptanceReports,
  evaluateDshEffectiveSettingsAcceptance,
  evaluateDshGuestMediaAcceptance,
  evaluateDshTenantMigrationAcceptance,
  runDshAcceptance,
  runDshGuestLifecycleAcceptance,
  runDshMountedWorkerAcceptance,
} from "../apps/discord-stream-hub/dist/dsh-acceptance.js";
import { SqliteDshDiscordMessageStore } from "../apps/discord-stream-hub/dist/discord-live-publisher.js";
import { SqliteDshLiveMonitor } from "../apps/discord-stream-hub/dist/live-monitor.js";
import { SupervisedDshLiveService, validateDshLiveWorkerEnvironment } from "../apps/discord-stream-hub/dist/live-worker.js";
import { DshTenantSettingsStore } from "../apps/discord-stream-hub/dist/settings.js";

const tenant = "tenant-a", guild = "12345", channel = "23456";
const base = Date.parse("2026-09-13T12:00:00Z");
const at = (seconds) => new Date(base + seconds * 1000).toISOString();
const stream = { twitchLogin: "visitor", twitchStreamId: "stream1", displayName: "Visitor", title: "Guest stream", gameName: "Puzzle", viewerCount: 33, thumbnailUrl: "https://cdn.example/{width}x{height}.jpg", startedAt: at(0) };
const config = { schemaVersion: 1, pollIntervalSeconds: 600, tenants: [{ tenantId: tenant, twitchProviderUserId: "twitch-owner", discordProviderUserId: "discord-bot", discordGuildIds: [guild], branding: { communityMemberName: "Crew", spotlightChannelId: "33333" }, members: [] }] };

test("DSH acceptance: effective settings drive the mounted worker, guest lifecycle/media, restore", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-acceptance-"));
  const path = join(dir, "state.sqlite"), configPath = join(dir, "runtime.json");
  writeFileSync(configPath, JSON.stringify(config));
  let monitor = new SqliteDshLiveMonitor(path), messages = new SqliteDshDiscordMessageStore(path);
  let settings = new DshTenantSettingsStore(path);
  const guest = monitor.guests.register({ tenantId: tenant, guildId: guild, channelId: channel, profile: { twitchLogin: "visitor", displayName: "Visitor", stream }, requesterUserId: "owner", operationId: "acceptance-guest", now: at(0) });
  assert.equal(guest.canonicalUserId, undefined, "an unlinked guest never becomes a fabricated member");

  // Before any save, the deployment config interval is effective.
  const unsaved = evaluateDshEffectiveSettingsAcceptance({ config, saved: settings.read(tenant) });
  assert.equal(unsaved.ok, true, JSON.stringify(unsaved.checks));
  assert.equal(unsaved.effective.pollIntervalSeconds, 600);
  assert.equal(unsaved.effective.pollSource, "config");

  let seconds = 0, live = true, discordSeq = 40000;
  const calls = [];
  const fetchImpl = async (raw, init = {}) => {
    const url = new URL(raw), method = init.method ?? "GET";
    calls.push({ host: url.hostname, path: url.pathname, method, body: init.body ? JSON.parse(String(init.body)) : undefined });
    if (url.pathname === "/v1/auth/service-token") return Response.json({ accessToken: "service", accessExpiresAt: "2099-01-01T00:00:00Z" });
    if (url.pathname === "/v1/provider-grants") {
      const input = JSON.parse(init.body);
      return Response.json({ schemaVersion: 1, grantId: `grant-${calls.length}`, tenantId: tenant, requesterAppId: "discord-stream-hub", provider: input.provider, providerUserId: input.providerUserId, capabilityId: input.capabilityId, grantedScopes: input.requiredScopes, credential: { accessToken: "grant", metadata: input.provider === "twitch" ? { clientId: "client" } : { authorizationScheme: "Bot" } }, issuedAt: at(seconds), expiresAt: "2099-01-01T00:00:00Z" }, { status: 201 });
    }
    if (url.hostname === "api.twitch.tv" && url.pathname === "/helix/streams") return Response.json({ data: live ? [{ id: "stream1", user_login: "visitor", user_name: "Visitor", title: "Guest stream", game_name: "Puzzle", viewer_count: 33, thumbnail_url: stream.thumbnailUrl, started_at: at(0) }] : [] });
    if (url.pathname === "/helix/users") return Response.json({ data: [] });
    if (url.hostname === "discord.com") {
      if (method === "GET" && url.pathname.endsWith("/messages")) return Response.json([]);
      if (method === "GET" && url.pathname.endsWith("/users/@me")) return Response.json({ id: "99999", username: "dsh", bot: true });
      if (method === "POST") return Response.json({ id: String(discordSeq++) });
      if (method === "GET") return Response.json({});
      return new Response(null, { status: 204 });
    }
    if (url.pathname === "/v1/runtime/state") return Response.json({ state: "ready" });
    throw Error(`Unexpected request ${method} ${url.pathname}`);
  };
  const env = validateDshLiveWorkerEnvironment({ SPMT_RUNTIME_MODE: "production", SPMT_ORIGIN: "http://127.0.0.1:3000", DSH_DATABASE_PATH: path, DSH_RUNTIME_CONFIG_PATH: configPath, DSH_WORKER_CREDENTIAL: "test-credential-more-than-thirty-two-characters", DSH_WORKER_ID: "dsh-acceptance" });
  const service = new SupervisedDshLiveService(env, fetchImpl, () => at(seconds));
  const discordCalls = (method) => calls.filter((call) => call.host === "discord.com" && call.method === method);
  try {
    // Mounted worker path: ready, one cycle delivers the guest shoutout,
    // same-period replay delivers nothing again.
    const mounted = await runDshMountedWorkerAcceptance({ worker: service, expectedTenantIds: [tenant], configPollIntervalSeconds: 600, requireCompleted: true });
    assert.equal(mounted.ok, true, JSON.stringify(mounted.checks, null, 2));
    assert.equal(mounted.first.results[0].delivered, 1);
    assert.equal(mounted.replay.results[0].delivered, 0);
    assert.equal(discordCalls("POST").length, 1);
    assert.ok(messages.get(tenant, "guest-shoutout", guest.id));

    // Delivery recorded the generated-media requests on the guest itself.
    const deliveredGuest = monitor.guests.get(tenant, guest.id);
    assert.equal(deliveredGuest.lastGifRequestAt, at(0));
    assert.equal(deliveredGuest.bannerRequestedAt, at(0));
    assert.equal(deliveredGuest.needsGif, true);
    assert.equal(deliveredGuest.currentGifIndex, 0);
    const media = evaluateDshGuestMediaAcceptance({ target: deliveredGuest, media: { bannerUrl: "https://cdn.example/banner.png", imageUrl: "https://cdn.example/clip.gif" }, now: at(0) });
    assert.equal(media.ok, true, JSON.stringify(media.checks));
    const offlineMedia = evaluateDshGuestMediaAcceptance({ target: { ...deliveredGuest, stream: undefined }, media: {}, now: at(0) });
    assert.equal(offlineMedia.ok, true, JSON.stringify(offlineMedia.checks));

    // Saving settings while the worker stays mounted changes its effective
    // poll period without a restart, and the save survives a store reopen.
    settings.patch(tenant, { schemaVersion: 1, expectedRevision: 0, values: { pollIntervalSeconds: 60, spotlightEnabled: false, spotlightChannelId: "44444", groupChannels: JSON.stringify({ crew: "55555" }) } });
    const saved = settings.read(tenant);
    settings.close();
    settings = new DshTenantSettingsStore(path);
    const restored = evaluateDshEffectiveSettingsAcceptance({ config, saved, restored: settings.read(tenant) });
    assert.equal(restored.ok, true, JSON.stringify(restored.checks));
    assert.equal(restored.effective.pollIntervalSeconds, 60);
    assert.equal(restored.effective.pollSource, "saved");
    assert.equal(restored.effective.spotlightEnabled, false);
    assert.deepEqual(restored.effective.groupChannels, { crew: "55555" });

    seconds = 11 * 60;
    const scheduled = await service.runOnce(true);
    assert.equal(scheduled.results.length, 1);
    assert.equal(scheduled.results[0].status, "completed");
    assert.equal(discordCalls("PATCH").length, 1, "live guest refresh edits its shoutout after the refresh interval");
    const refreshedGuest = monitor.guests.get(tenant, guest.id);
    assert.equal(refreshedGuest.lastGifRequestAt, at(0), "GIF re-request stays inside its 12h cooldown");
    assert.equal(refreshedGuest.bannerRequestedAt, at(0), "banner re-request stays inside its 30m cooldown");

    // 61s later is a new saved 60s period but the same config 600s period:
    // the scheduled cycle running again proves the mounted worker picked
    // up the saved interval; an immediate repeat is the same period.
    seconds = 11 * 60 + 61;
    assert.equal((await service.runOnce(true)).results.length, 1);
    assert.equal((await service.runOnce(true)).results.length, 0);

    // Guest lifecycle on the real store, then the mounted worker deletes
    // the expired guest's Discord message on its next cycle.
    const lifecycle = runDshGuestLifecycleAcceptance({ guests: monitor.guests, tenantId: tenant, guestId: guest.id, offlineAt: at(13 * 60) });
    assert.equal(lifecycle.ok, true, JSON.stringify(lifecycle.checks, null, 2));
    assert.equal(lifecycle.final.state, "expired");
    live = false;
    seconds = 33 * 60;
    const cleanup = await service.runOnce(false);
    assert.equal(cleanup.results[0].status, "completed");
    assert.ok(discordCalls("DELETE").length >= 1, "expired guest shoutout is deleted from Discord");
    assert.equal(messages.get(tenant, "guest-shoutout", guest.id), undefined);

    const report = combineDshAcceptanceReports([unsaved, mounted, media, offlineMedia, restored, lifecycle]);
    assert.equal(report.ok, true, JSON.stringify(report.checks.filter((check) => !check.ok)));
    assert.equal(report.failed, 0);
    assert.ok(report.passed >= 20);
  } finally {
    await service.close();
  }

  // Restore: reopening the durable stores keeps the expired guest and the
  // saved settings revision exactly as the worker left them.
  monitor.close(); messages.close(); settings.close();
  monitor = new SqliteDshLiveMonitor(path); settings = new DshTenantSettingsStore(path);
  try {
    assert.equal(monitor.guests.get(tenant, guest.id).state, "expired");
    assert.equal(settings.read(tenant).revision, 1);
    assert.equal(settings.read(tenant).pollIntervalSeconds, 60);
  } finally {
    monitor.close(); settings.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("DSH acceptance: tenant migration/restore, orchestration, and failing verdicts", async () => {
  const migration = await evaluateDshTenantMigrationAcceptance({
    collectionPath: "servers",
    documentPaths: ["servers/root", "servers/root/settings", "servers/points-only/leaderboard/user-1", "servers/activity-only/users/user-2", "other/ignored"],
    currentTenantId: "current-tenant",
    brandingDocuments: {
      root: { server: { name: "Guild Root" } },
      "points-only": { branding: { serverName: "Points Guild", communityMemberName: "Pilot" } },
    },
    balances: {
      root: { canonical: { currentPoints: 75, lifetimePoints: 400, rank: 3 }, legacyPoints: 999, legacyRank: 1 },
      "points-only": { canonical: null, legacyPoints: 250, legacyRank: 8 },
    },
  });
  assert.equal(migration.ok, true, JSON.stringify(migration.checks));
  assert.deepEqual(migration.descriptors.map((descriptor) => descriptor.id), ["activity-only", "current-tenant", "points-only", "root"]);
  assert.equal(migration.descriptors.find((d) => d.id === "activity-only").branding.serverName, "activity-only");
  assert.equal(migration.descriptors.find((d) => d.id === "root").branding.serverName, "Guild Root");
  assert.deepEqual(migration.balances.root, { currentPoints: 75, lifetimePoints: 400, rank: 3, source: "spmt" });
  assert.deepEqual(migration.balances["points-only"], { currentPoints: 250, lifetimePoints: 250, rank: 8, source: "legacy" });

  const offlineGuest = { id: "guest-x", tenantId: tenant, guildId: guild, channelId: channel, twitchLogin: "visitor", displayName: "Visitor", group: "Everyone Else", requesterUserId: "owner", state: "active", generation: 1, revision: 1, trackWhileLive: false, createdAt: at(0), updatedAt: at(0) };
  let cycles = 0;
  const goodWorker = {
    async ready() { return { schemaVersion: 1, workerId: "fake", operationMode: "read-only", egressMode: "shadow", configuredTenants: 1, pollIntervalSeconds: 600 }; },
    async runOnce() { cycles++; return { schemaVersion: 1, skipped: false, results: [{ tenantId: tenant, status: "completed", liveCount: 0, memberCount: 0, delivered: cycles === 1 ? 1 : 0, failed: 0 }] }; },
  };
  const all = await runDshAcceptance({
    effectiveSettings: { config },
    mountedWorker: { worker: goodWorker, expectedTenantIds: [tenant], configPollIntervalSeconds: 600, requireCompleted: true },
    guestMedia: { target: offlineGuest, media: {}, now: at(0) },
    tenantMigration: { collectionPath: "servers", documentPaths: ["servers/root"], currentTenantId: "root" },
  });
  assert.equal(all.report.ok, true, JSON.stringify(all.report.checks.filter((check) => !check.ok)));
  assert.equal(all.report.passed, all.report.checks.length);

  // A worker that drops a tenant and redelivers on replay fails by name,
  // and a restore that resolves differently fails instead of passing.
  const badWorker = {
    async ready() { return { schemaVersion: 1, workerId: "bad", operationMode: "active", egressMode: "provider", configuredTenants: 2, pollIntervalSeconds: 600 }; },
    async runOnce() { return { schemaVersion: 1, skipped: false, results: [{ tenantId: tenant, status: "completed", liveCount: 0, memberCount: 0, delivered: 2, failed: 0 }] }; },
  };
  const bad = await runDshMountedWorkerAcceptance({ worker: badWorker, expectedTenantIds: [tenant, "tenant-b"], configPollIntervalSeconds: 600 });
  assert.equal(bad.ok, false);
  assert.ok(bad.checks.some((check) => check.id === "mounted-worker.cycle-coverage" && !check.ok));
  assert.ok(bad.checks.some((check) => check.id === "mounted-worker.replay-idempotent" && !check.ok));

  const saved = { pollIntervalSeconds: 60, spotlightEnabled: true, groupChannels: {}, revision: 2 };
  const mismatchedRestore = evaluateDshEffectiveSettingsAcceptance({ config, saved, restored: { ...saved, revision: 1 } });
  assert.equal(mismatchedRestore.ok, false);
  assert.ok(mismatchedRestore.checks.some((check) => check.id === "effective-settings.restore" && !check.ok));
});
