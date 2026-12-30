#!/usr/bin/env node
// Production supervisor for the independent Hostless node applications.
// Node services remain isolated by role; deployment concurrency is owned by the release workflow.
import { spawn, spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { mergeNebulaRuntimeConfig, resolveNebulaServerTarget, NEBULA_ARCADE_OWNER_TENANT_ID } from "./nebula-runtime-config.mjs";
import { optionalWorkerEnabled } from "./worker-flags.mjs";
import { superviseServices } from "./service-supervisor.mjs";
import { restoreLoungeState } from "./lounge-persistence.mjs";
import { restoreStreamWeaverState } from "./streamweaver-persistence.mjs";
import { devStoreEnabled } from "./dev-store.mjs";

// Hostless does not guarantee Node environment defaults. Set production explicitly
// before spawning child services so browser session cookies are shared across the
// two Hostless node subdomains and production diagnostics do not report dev mode.
process.env.NODE_ENV = "production";

// Keep Hostless runtime configuration bootstrap deterministic across the two-node release.
const role = process.env.APOLLO_NODE_ROLE;
const root = process.cwd();
const common = { cwd: root, env: process.env, stdio: "inherit" };
const hostlessPort = process.env.PORT;

// Stellar Chat is optional on Node 1. Ignore a stale enable flag when its
// existing worker credential is absent; do not require or create a new secret.
const stellarChatRequested = process.env.SPMT_STELLAR_CHAT_ENABLED === "1";
const stellarChatEnabled = optionalWorkerEnabled(process.env.SPMT_STELLAR_CHAT_ENABLED, process.env.STELLAR_WORKER_CREDENTIAL);
if (stellarChatRequested && !stellarChatEnabled) {
  console.warn("[spmt-service] Optional Stellar Chat disabled because STELLAR_WORKER_CREDENTIAL is not configured.");
}

// Ensure the dedicated browser worker can install its pinned Chromium runtime on Hostless,
// which does not preserve empty directories in the checked-out build context.
if (role === "node1") {
  // Non-fatal: on the current Hostless builder this mkdir throws ENOENT
  // (since 2026-12-19) and took the whole Node 1 deployment down with it.
  // The browser worker provisions its runtime later; the node must start.
  try { mkdirSync(resolve(root, "scripts/local-browser"), { recursive: true }); }
  catch (error) { console.warn("[start-node] could not create scripts/local-browser; continuing", error?.code ?? error); }
}

function writeVersionedRuntimeConfig({ json, path, fallbackPath, label, emptyConfig, allowEmpty = true }) {
  const configPath = path || fallbackPath;
  let config = emptyConfig;
  if (json) {
    try { config = JSON.parse(json); }
    catch { throw new Error(`${label}_RUNTIME_CONFIG_JSON must contain valid JSON.`); }
  }
  if (!config || config.schemaVersion !== 1 || !Array.isArray(config.tenants)) {
    throw new Error(`${label} runtime config must be a version 1 tenant configuration.`);
  }
  if (!allowEmpty && config.tenants.length === 0) {
    throw new Error(`${label} runtime config must contain at least one tenant.`);
  }
  mkdirSync(resolve(configPath, ".."), { recursive: true });
  writeFileSync(configPath, JSON.stringify(config), { mode: 0o600 });
  return { configPath, config };
}

const node1 = [
  ["apps/spmt-service/dist/provider-identity-start.js", { PORT: "3000", DATABASE_PATH: process.env.DATABASE_PATH ?? "/tmp/apollo-spmt.sqlite", SPMT_STELLAR_CHAT_ENABLED: stellarChatEnabled ? "1" : "", STELLAR_EXECUTION_TARGET: process.env.STELLAR_EXECUTION_TARGET ?? "hosted" }, { restartOnExit: true, nodeArgs: ["--max-old-space-size=448", "--expose-gc"] }],
  // MT Man Cave (MT ruling, 2026-12-28): the crew's command post and Crew
  // Room on MT's own node, following the apollo-bulletin pattern — a small
  // plain-JavaScript service on port 3211, proxied at /cave by
  // spacemountain-web. Its entrance reuses the existing
  // APOLLO_PREVIEW_PASSWORD credential (env sync maps it to Node 1). The
  // bell's sending credential MT picked himself (2026-12-28): Resend from
  // ping.spmt.live primary, Gmail SMTP fallback — env sync maps the
  // MAN_CAVE_PING_* values to Node 1 and this process's env carries them
  // to the ping script at spawn. Node 1 only.
  ["tools/man-cave/server.mjs", { MAN_CAVE_PORT: "3211", MAN_CAVE_STATE_PATH: process.env.MAN_CAVE_STATE_PATH ?? "/tmp/man-cave/state.json" }, { restartOnExit: true, nodeArgs: ["--max-old-space-size=128"] }],
];

// Discord-forward parity: proven shared bot + home guild self-provisions
// the single tenant. Twitch stays optional until bot OAuth lands.
const dshBotReady = Boolean(process.env.DISCORD_BOT_TOKEN?.trim() && /^\d{5,30}$/.test(process.env.DISCORD_GUILD_ID ?? ""));
const dshConfigRequested = Boolean(process.env.DSH_RUNTIME_CONFIG_JSON || process.env.DSH_RUNTIME_CONFIG_PATH || process.env.SPMT_DSH_LIVE_RUNTIME_ENABLED === "1" || dshBotReady);
let dshConfig;
if (dshConfigRequested) {
  dshConfig = writeVersionedRuntimeConfig({
    json: process.env.DSH_RUNTIME_CONFIG_JSON,
    path: process.env.DSH_RUNTIME_CONFIG_PATH,
    fallbackPath: "/tmp/apollo-dsh-runtime.json",
    label: "DSH",
    emptyConfig: dshBotReady ? { schemaVersion: 1, pollIntervalSeconds: 60, tenants: [{ tenantId: "spacemountainlive", discordProviderUserId: process.env.DISCORD_CLIENT_ID ?? process.env.DISCORD_GUILD_ID, discordGuildIds: [process.env.DISCORD_GUILD_ID], branding: { communityMemberName: "SpaceMountain" }, members: [] }] } : { schemaVersion: 1, pollIntervalSeconds: 60, tenants: [] },
  });
  process.env.DSH_RUNTIME_CONFIG_PATH = dshConfig.configPath;
  if (dshConfig.config.tenants.length === 0) {
    console.warn("DSH live worker deferred: valid owner-only runtime config has no provisioned tenants or provider connections.");
  } else if ((process.env.DSH_WORKER_CREDENTIAL ?? "").length >= 32) {
    node1.push(["apps/discord-stream-hub/dist/live-worker-start.js", {
      SPMT_ORIGIN: "http://127.0.0.1:3000",
      DSH_DATABASE_PATH: process.env.DSH_DATABASE_PATH ?? "/tmp/apollo-dsh.sqlite",
      DSH_RUNTIME_CONFIG_PATH: dshConfig.configPath,
    }, { restartOnExit: true, nodeArgs: ["--max-old-space-size=160"] }]);
  } else {
    console.warn("DSH live worker deferred: web/interactions run on the shared Discord bot; worker needs DSH_WORKER_CREDENTIAL for SPMT service auth.");
  }
}
node1.push(
  ["apps/discord-stream-hub/dist/web-server.js", {
    PORT: process.env.DSH_WEB_PORT ?? "3201",
    SPMT_ORIGIN: "http://127.0.0.1:3000",
    DSH_DATABASE_PATH: process.env.DSH_DATABASE_PATH ?? "/tmp/apollo-dsh.sqlite",
    ...(dshConfig ? { DSH_RUNTIME_CONFIG_PATH: dshConfig.configPath } : {}),
  }, { restartOnExit: true, nodeArgs: ["--max-old-space-size=160"] }],
  ["apps/spacemountain-web/dist/integrated-server.js", {
    PORT: process.env.PORT ?? "8080",
    SPMT_ORIGIN: "http://127.0.0.1:3000",
    DSH_WEB_ORIGIN: process.env.DSH_WEB_ORIGIN ?? "http://127.0.0.1:3201",
    NEBULA_ARCADE_ORIGIN: process.env.NEBULA_ARCADE_ORIGIN || process.env.APOLLO_NODE2_ORIGIN || "https://apollo-node-2.hostless.app",
    STREAMWEAVER_WEB_ORIGIN: process.env.STREAMWEAVER_WEB_ORIGIN || process.env.APOLLO_NODE2_ORIGIN || "https://apollo-node-2.hostless.app",
    HEARMEOUT_WEB_ORIGIN: process.env.HEARMEOUT_WEB_ORIGIN || process.env.APOLLO_NODE2_ORIGIN || "https://apollo-node-2.hostless.app",
  }, { restartOnExit: true, nodeArgs: ["--max-old-space-size=192"] }],
);

const node2 = [];
// Dev-store persistence (MT sandbox): while Turso writes are quota-blocked,
// Nebula/StreamWeaver async record domains persist to MT's Discord DMs via
// the dev-store instead of ephemeral /tmp SQLite or write-blocked Turso.
// Only on Node 2 and only when the bot token is provisioned; explicit
// sqlite stays as the opt-out, and turso resumes by removing this override
// once the Turso quota returns. Sync economy/Pokemon/network stores are NOT
// covered and remain ephemeral. No new secret names.
if (role === "node2" && devStoreEnabled) {
  for (const name of [
    "NEBULA_ARCADE_GAME_RUNTIME_STORE",
    "NEBULA_ARCADE_TABLETOP_STORE",
    "NEBULA_ARCADE_TAG_STORE",
    "NEBULA_ARCADE_MOSAIC_STORE",
    "STREAMWEAVER_RIDE_STORE",
    "STREAMWEAVER_BIC_STORE",
    "STREAMWEAVER_SOCIAL_REACTIONS_STORE",
    "STREAMWEAVER_BOT_ACTION_REPLIES_STORE",
    "STREAMWEAVER_GENERATION_STORE",
  ]) {
    if (!process.env[name] || process.env[name] === "turso") process.env[name] = "dev-store";
  }
  console.info("[dev-store] Nebula/StreamWeaver async record stores -> dev-store (MT sandbox); sync economy/Pokemon/network remain ephemeral.");
} else if (role === "node2") {
  console.warn("[dev-store] deferred: DISCORD_BOT_TOKEN not provisioned on Node 2; Nebula/StreamWeaver records stay ephemeral/Turso.");
}
let nebulaConfigForServer;
let sharedBotChannelForServer;
let sharedBotTenantIdForServer;
// Nebula Discord-forward parity (like DSH #802): the proven shared bot +
// home guild self-provisions one guild-wide Discord connection. No Twitch
// connect is required; Twitch stays optional and shares the same game
// state when present. Absent bot/guild/credential degrades with a warning,
// never a crash loop. Existing env names only; no new secrets.
const nebulaDiscordGuildId = /^\d{5,30}$/.test(process.env.DISCORD_GUILD_ID ?? "") ? process.env.DISCORD_GUILD_ID : "";
const nebulaDiscordReady = Boolean(process.env.DISCORD_BOT_TOKEN?.trim() && nebulaDiscordGuildId);
if (role === "node2" && !process.env.SPMT_ORIGIN?.trim()) {
  process.env.SPMT_ORIGIN = "https://apollo-node-1.hostless.app";
}
if (role === "node2" && nebulaDiscordReady &&
    process.env.NEBULA_ARCADE_PROVIDER_RUNTIME_ENABLED !== "0" &&
    (process.env.NEBULA_ARCADE_WORKER_CREDENTIAL ?? "").length >= 32) {
  if (process.env.NEBULA_ARCADE_PROVIDER_RUNTIME_ENABLED === undefined) {
    process.env.NEBULA_ARCADE_PROVIDER_RUNTIME_ENABLED = "1";
  }
  process.env.NEBULA_ARCADE_DATABASE_PATH ||= "/tmp/apollo-nebula-arcade.sqlite";
} else if (role === "node2" && process.env.NEBULA_ARCADE_PROVIDER_RUNTIME_ENABLED === "1" && !nebulaDiscordReady) {
  console.warn("[nebula-arcade] Discord forward deferred: DISCORD_BOT_TOKEN/DISCORD_GUILD_ID not provisioned on Node 2; other lanes stay up.");
}
const nebulaConfigRequested = Boolean(
  process.env.NEBULA_ARCADE_RUNTIME_CONFIG_JSON ||
  process.env.NEBULA_ARCADE_RUNTIME_CONFIG_PATH ||
  process.env.NEBULA_ARCADE_PROVIDER_RUNTIME_ENABLED === "1",
);
if (nebulaConfigRequested) {
  const nebulaConnections = (() => {
    try {
      const value = JSON.parse(process.env.CHAT_GATEWAY_CONNECTIONS || "[]");
      return Array.isArray(value) ? value : [];
    } catch {
      throw new Error("CHAT_GATEWAY_CONNECTIONS must be valid JSON before Nebula can attach its Twitch channel.");
    }
  })();
  const sharedBotToken = process.env.TWITCH_BOT_TOKEN?.trim();
  const sharedBotChannel = (process.env.SPACEMOUNTAIN_TWITCH_CHANNEL || "spacemountainlive").trim().toLowerCase().replace(/^#/, "");
  const sharedBotUsername = (process.env.TWITCH_BOT_USERNAME || "spacemountainlive").trim().toLowerCase();
  sharedBotChannelForServer = sharedBotChannel;
  const existingChannel = nebulaConnections.find(connection => connection?.provider === "twitch" && String(connection.channelId || "").replace(/^#/, "").toLowerCase() === sharedBotChannel);
  sharedBotTenantIdForServer = existingChannel?.tenantId || process.env.NEBULA_ARCADE_TENANT_ID?.trim() || "spacemountainlive";
  if (sharedBotToken && /^[a-z0-9_]{1,25}$/.test(sharedBotChannel)) {
    const existing = nebulaConnections.find(connection => connection?.provider === "twitch" && String(connection.channelId || "").replace(/^#/, "").toLowerCase() === sharedBotChannel && String(connection.providerAccountId || "").toLowerCase() === sharedBotUsername);
    if (!existing) {
      const sharedConnection = { schemaVersion: 1, tenantId: "spacemountainlive", provider: "twitch", connectionId: "apollo-shared-spacemountain-bot", channelId: sharedBotChannel, providerAccountId: sharedBotUsername, desired: true };
      nebulaConnections.push(sharedConnection);
      sharedBotTenantIdForServer = sharedConnection.tenantId;
    } else {
      existing.desired = true;
      sharedBotTenantIdForServer = existing.tenantId;
    }
    process.env.CHAT_GATEWAY_CONNECTIONS = JSON.stringify(nebulaConnections);
    console.info("[chat-gateway] Production Twitch watcher configured for #" + sharedBotChannel + " as " + sharedBotUsername + ".");
  }
  // One guild-wide gateway session on the shared bot (channelId is the
  // guild marker; play works in every guild channel, replies land in the
  // originating channel). Skipped when a Discord connection is already
  // provisioned for the tenant, so there is never a second session.
  // MT choice pending: dashboard channel vs guild-wide only. Default is
  // guild-wide play with the dashboard deferred; setting the existing
  // NEBULA_ARCADE_CHANNEL_ID to a channel id adds the dashboard there
  // without restricting play.
  const nebulaDashboardChannelId = /^\d{5,30}$/.test(process.env.NEBULA_ARCADE_CHANNEL_ID ?? "") &&
    process.env.NEBULA_ARCADE_CHANNEL_ID !== nebulaDiscordGuildId
    ? process.env.NEBULA_ARCADE_CHANNEL_ID : undefined;
  if (nebulaDiscordReady &&
      !nebulaConnections.some(connection => connection?.provider === "discord" && connection.desired === true && connection.tenantId === sharedBotTenantIdForServer)) {
    nebulaConnections.push({
      schemaVersion: 1,
      tenantId: sharedBotTenantIdForServer,
      provider: "discord",
      connectionId: "apollo-shared-discord-bot",
      channelId: nebulaDiscordGuildId,
      providerAccountId: /^\d{5,30}$/.test(process.env.DISCORD_CLIENT_ID ?? "") ? process.env.DISCORD_CLIENT_ID : nebulaDiscordGuildId,
      desired: true,
    });
    process.env.CHAT_GATEWAY_CONNECTIONS = JSON.stringify(nebulaConnections);
    console.info("[chat-gateway] Shared Discord bot configured guild-wide for Nebula Arcade" +
      (nebulaDashboardChannelId ? " with dashboard channel." : "; dashboard deferred until NEBULA_ARCADE_CHANNEL_ID is set."));
  }
  const supportedProviders = new Set(["twitch", "discord", "kick", "youtube"]);
  // Owner-central fence (MT ruling, 2026-12-29): Nebula's generated
  // configuration takes channels from the owner tenant's connections
  // only. Other tenants' connections still serve their own apps through
  // the Chat Gateway; they never become Nebula tenants or channels.
  const tenantsById = new Map();
  for (const connection of nebulaConnections) {
    if (!connection || connection.schemaVersion !== 1 || connection.desired !== true ||
        !supportedProviders.has(connection.provider) || connection.tenantId !== NEBULA_ARCADE_OWNER_TENANT_ID ||
        typeof connection.tenantId !== "string" || !connection.tenantId.trim() ||
        typeof connection.connectionId !== "string" || !connection.connectionId.trim() ||
        typeof connection.channelId !== "string" || !connection.channelId.trim()) continue;
    let tenant = tenantsById.get(connection.tenantId);
    if (!tenant) {
      tenant = { tenantId: connection.tenantId, channels: [] };
      tenantsById.set(connection.tenantId, tenant);
    }
    const sharedDiscord = connection.provider === "discord" && connection.connectionId === "apollo-shared-discord-bot";
    tenant.channels.push({
      provider: connection.provider,
      connectionId: connection.connectionId,
      channelId: connection.channelId,
      // Shared Discord+Twitch game state: the Discord lane keys state by
      // the Twitch channel name, so both transports play one game.
      stateChannelId: sharedDiscord ? sharedBotChannel : (connection.stateChannelId || connection.channelId),
      ...(sharedDiscord ? { guildWide: true, ...(nebulaDashboardChannelId ? { dashboardChannelId: nebulaDashboardChannelId } : {}) } : {}),
      enabledGameIds: ["tag","quackverse","bingo","chaosmode","chatgarden","chatwars","chickenroyale","colorsymphony","colorwars","dancingparade","emojirain","emojitower","memorylane","petrace","phraseguess","pixelbattle","rhythmpulse","treasurehunt","wordchain","wordstorm"],
    });
  }
  const autoConfig = {
    schemaVersion: 1,
    revision: "hostless-chat-gateway-connection-registry-v3",
    tenants: [...tenantsById.values()],
  };
  let suppliedConfig = autoConfig;
  if (process.env.NEBULA_ARCADE_RUNTIME_CONFIG_JSON) {
    try { suppliedConfig = JSON.parse(process.env.NEBULA_ARCADE_RUNTIME_CONFIG_JSON); }
    catch { throw new Error("NEBULA_ARCADE_RUNTIME_CONFIG_JSON must contain valid JSON."); }
  }
  // A saved runtime config may carry owner-tenant settings but be stale or
  // channel-empty. Always merge the owner tenant's live Chat Gateway
  // channels into it so the Nebula ingress consumer is attached to the
  // exact active owner channels; the merge fences out every other tenant.
  const mergedConfig = mergeNebulaRuntimeConfig(suppliedConfig, autoConfig);
  const nebulaConfig = writeVersionedRuntimeConfig({
    json: JSON.stringify(mergedConfig),
    path: process.env.NEBULA_ARCADE_RUNTIME_CONFIG_PATH,
    fallbackPath: "/tmp/apollo-nebula-runtime.json",
    label: "NEBULA_ARCADE",
    emptyConfig: autoConfig,
    allowEmpty: true,
  });
  process.env.NEBULA_ARCADE_RUNTIME_CONFIG_PATH = nebulaConfig.configPath;
  nebulaConfigForServer = nebulaConfig;
}
// HearMeOut remains a separate room/voice authority. Parity bring-over
// (MT, 2026-12-15): the old apps need to run on Hostless with Apollo now
// that dev-store persistence exists. Start HearMeOut by default on Node 2
// with an ephemeral /tmp room database (room state is development state;
// durable user state rides the dev-store / Turso lanes, never implied
// persistent here) and the Node 1 SPMT authority as default origin.
// Explicit env still wins; HEARMEOUT_ENABLED=0 opts out entirely.
const hearMeOutDatabasePath = process.env.HEARMEOUT_ROOM_DATABASE_PATH?.trim() || "/tmp/apollo-hearmeout-rooms.db";
// Gap #15: restore Lounge queues/program/watch-state from the dev-store
// (MT sandbox) before HearMeOut opens its SQLite files, so a redeploy no
// longer wipes them. Existing live files always win; any failure degrades
// to empty state with a warning and never blocks the node. Bounded wait so
// a slow Discord API cannot stall Node 2 boot.
// Only when the dev-store can actually save/load (bot token present);
// otherwise skip entirely — no boot delay, no useless always-on process.
if (role === "node2" && process.env.HEARMEOUT_ENABLED !== "0" && devStoreEnabled) {
  try {
    await Promise.race([
      restoreLoungeState(),
      new Promise((resolveRace) => { const timer = setTimeout(resolveRace, 15000); timer.unref?.(); }),
    ]);
  } catch (error) {
    console.warn("[lounge-persistence] restore skipped: " + error.message);
  }
  node2.push(["scripts/hostless/lounge-persistence.mjs", { LOUNGE_PERSISTENCE_WATCH: "1" }, { restartOnExit: true, nodeArgs: ["--max-old-space-size=64"] }]);
} else if (role === "node2") {
  console.warn("[lounge-persistence] deferred: DISCORD_BOT_TOKEN not provisioned on Node 2.");
}
// StreamWeaver's runtime database holds each tenant's installed command
// flows, persona settings, automation configuration and economy state —
// the streamer's own configuration, which the donor kept as files on the
// streamer's PC disk. On Node 2 it sits on ephemeral /tmp, so every
// redeploy erased it and the Chat Gateway booted to an empty store (no
// command or persona summon could fire even with the bot connected).
// Restore it from the dev-store before the gateway worker and the
// StreamWeaver web host open it, and run the snapshot watcher alongside.
// Existing live file always wins; any failure degrades to a warning and
// never blocks the node. Bounded wait, same as the Lounge restore.
if (role === "node2" && devStoreEnabled && process.env.STREAMWEAVER_DATABASE_PATH?.trim()) {
  try {
    await Promise.race([
      restoreStreamWeaverState(),
      new Promise((resolveRace) => { const timer = setTimeout(resolveRace, 15000); timer.unref?.(); }),
    ]);
  } catch (error) {
    console.warn("[streamweaver-persistence] restore skipped: " + error.message);
  }
  node2.push(["scripts/hostless/streamweaver-persistence.mjs", { STREAMWEAVER_PERSISTENCE_WATCH: "1" }, { restartOnExit: true, nodeArgs: ["--max-old-space-size=64"] }]);
} else if (role === "node2" && process.env.STREAMWEAVER_DATABASE_PATH?.trim()) {
  console.warn("[streamweaver-persistence] deferred: DISCORD_BOT_TOKEN not provisioned on Node 2.");
}
const hearMeOutSpmtOrigin = process.env.SPMT_ORIGIN?.trim() || "https://apollo-node-1.hostless.app";
if (process.env.HEARMEOUT_ENABLED !== "0") {
  // HEARMEOUT_WORKER_CREDENTIAL is a self-provisioned shared secret between
  // HearMeOut (Node 2, presents it) and SPMT (Node 1, verifies it at
  // /v1/auth/service-token) — same pattern as every other *_WORKER_CREDENTIAL.
  // It is generated once, sealed into Actions secrets, and synced to both
  // nodes by hostless-env-sync; nobody hand-mints it (MT, 2026-12-16: a gate
  // with no provisioning path is meaningless). The non-secret binding pieces
  // default here so the only real prerequisite is that one secret: tenant,
  // execution user (media billing identity), and guild allowlist (from the
  // existing DISCORD_GUILD_ID). Explicit env still wins.
  const hearMeOutTenantId = process.env.HEARMEOUT_ACTIVITY_TENANT_ID?.trim() || "spacemountainlive";
  const hearMeOutExecutionUserId = process.env.HEARMEOUT_BROADCAST_EXECUTION_USER_ID?.trim() || hearMeOutTenantId;
  const hearMeOutGuildIds = process.env.HEARMEOUT_DISCORD_GUILD_IDS?.trim() || process.env.DISCORD_GUILD_ID?.trim() || "";
  const hearMeOutCredentialReady = Boolean(process.env.HEARMEOUT_WORKER_CREDENTIAL?.trim());
  // Discord interactions additionally need the genuine external auth pieces:
  // DISCORD_PUBLIC_KEY (signature verification), DISCORD_CLIENT_ID, and a
  // guild allowlist. HearMeOut throws at boot on any partial combination,
  // which crash-loops Node 2 — so degrade, don't die: strip the public key
  // (interactions off, rooms up) until the full set is present.
  const hearMeOutDiscordReady = hearMeOutCredentialReady
    && Boolean(process.env.DISCORD_PUBLIC_KEY?.trim())
    && Boolean(process.env.DISCORD_CLIENT_ID?.trim())
    && Boolean(hearMeOutGuildIds);
  if (!hearMeOutDiscordReady) {
    console.warn("[hearmeout] Discord interactions deferred: needs HEARMEOUT_WORKER_CREDENTIAL + DISCORD_PUBLIC_KEY + DISCORD_CLIENT_ID + guild id; room runtime stays up without them.");
  }
  // Lean voice worker (MT, 2026-12-20): Discord voice bridge + persona
  // publisher, reusing the proven DISCORD_BOT_TOKEN and LiveKit Cloud.
  // No Twitch, no Chromium/ffmpeg/yt-dlp; native deps load lazily on
  // first bridge start so idle memory is a bare Node HTTP server.
  // Self-provisioned like the worker credential: loopback origin +
  // Bearer credential default here, explicit env still wins. Starts
  // only when every genuine external piece is present; otherwise
  // HearMeOut rooms/activity/music stay up without the bridge.
  const hearMeOutVoicePort = process.env.HEARMEOUT_VOICE_PORT ?? "3215";
  // Normalize LiveKit URL (https:// -> wss://); an unusable value must
  // degrade to peer voice, never crash-loop HearMeOut at boot.
  const rawLiveKitUrl = (process.env.LIVEKIT_URL ?? process.env.NEXT_PUBLIC_LIVEKIT_URL ?? "").trim();
  const hearMeOutLiveKitUrl = rawLiveKitUrl.replace(/^https:\/\//, "wss://").replace(/^http:\/\//, "ws://");
  const hearMeOutLiveKitReady = /^wss:\/\/[^\s/]+/.test(hearMeOutLiveKitUrl)
    && Boolean(process.env.LIVEKIT_API_KEY?.trim())
    && Boolean(process.env.LIVEKIT_API_SECRET?.trim());
  const hearMeOutVoiceReady = role === "node2"
    && hearMeOutCredentialReady
    && Boolean(process.env.DISCORD_BOT_TOKEN?.trim())
    && hearMeOutLiveKitReady;
  if (hearMeOutVoiceReady) {
    node2.push(["services/hearmeout-voice/server.mjs", {
      HEARMEOUT_VOICE_PORT: hearMeOutVoicePort,
      LIVEKIT_URL: hearMeOutLiveKitUrl,
      // LiveKit primary; PeerJS/wrtc fallback binary is not shipped
      // (it bloated the deploy tar past Hostless upload limits).
      DISCORD_BRIDGE_TRANSPORT: process.env.DISCORD_BRIDGE_TRANSPORT ?? "livekit",
    }, { restartOnExit: true, nodeArgs: ["--max-old-space-size=128"] }]);
    console.info("[hearmeout-voice] Discord voice bridge + persona worker configured on Node 2 (loopback).");
  } else if (role === "node2") {
    console.warn("[hearmeout-voice] deferred: needs HEARMEOUT_WORKER_CREDENTIAL + DISCORD_BOT_TOKEN + LIVEKIT_URL/API_KEY/API_SECRET; rooms stay up without the Discord bridge.");
  }
  node2.push(["apps/hearmeout/dist/web-server.js", {
    PORT: process.env.HEARMEOUT_WEB_PORT ?? "3203",
    HOST: "127.0.0.1",
    SPMT_ORIGIN: hearMeOutSpmtOrigin,
    HEARMEOUT_ROOM_DATABASE_PATH: hearMeOutDatabasePath,
    HEARMEOUT_ACTIVITY_TENANT_ID: hearMeOutTenantId,
    HEARMEOUT_BROADCAST_EXECUTION_USER_ID: hearMeOutExecutionUserId,
    HEARMEOUT_DISCORD_GUILD_IDS: hearMeOutGuildIds,
    // Pass normalized LiveKit URL, or strip it so RTC falls back to
    // peer voice instead of throwing on a malformed value.
    ...(hearMeOutLiveKitReady ? { LIVEKIT_URL: hearMeOutLiveKitUrl } : { LIVEKIT_URL: "", LIVEKIT_API_KEY: "", LIVEKIT_API_SECRET: "" }),
    ...(hearMeOutVoiceReady && !process.env.HEARMEOUT_VOICE_BRIDGE_ORIGIN?.trim()
      ? {
          HEARMEOUT_VOICE_BRIDGE_ORIGIN: `http://127.0.0.1:${hearMeOutVoicePort}`,
          HEARMEOUT_VOICE_BRIDGE_AUTHORIZATION: `Bearer ${process.env.HEARMEOUT_WORKER_CREDENTIAL.trim()}`,
          HEARMEOUT_VOICE_BRIDGE_TENANT_ID: process.env.HEARMEOUT_VOICE_BRIDGE_TENANT_ID?.trim() || hearMeOutTenantId,
          // Donor prepared-media routes ride the same loopback worker.
          HEARMEOUT_PREPARED_MEDIA_ENABLED: process.env.HEARMEOUT_PREPARED_MEDIA_ENABLED ?? "1",
          HEARMEOUT_MEDIA_TENANT_ID: process.env.HEARMEOUT_MEDIA_TENANT_ID?.trim() || hearMeOutTenantId,
          HEARMEOUT_BROADCAST_CACHE_PATH: process.env.HEARMEOUT_BROADCAST_CACHE_PATH?.trim() || "/tmp/hearmeout-broadcast-cache",
        }
      : {}),
    ...(hearMeOutDiscordReady ? {} : { DISCORD_PUBLIC_KEY: "" }),
    // Single-broadcast (Lounge media/spotlight program) rides the same
    // credential; without it, strip the flag and keep rooms up.
    ...(hearMeOutCredentialReady
      ? { HEARMEOUT_SINGLE_BROADCAST: process.env.HEARMEOUT_SINGLE_BROADCAST ?? "1" }
      : { HEARMEOUT_SINGLE_BROADCAST: "" }),
  }, { restartOnExit: true, nodeArgs: ["--max-old-space-size=160"] }]);
  console.info("[hearmeout] Room and voice web runtime configured on Node 2.");
} else {
  console.warn("[hearmeout] Web runtime disabled via HEARMEOUT_ENABLED=0.");
}

// The Lounge broadcast controller (Restream) joins Node 2 only when its
// dedicated control credential AND the vaulted Restream login secrets are
// provisioned together: on Hostless the browser profile is ephemeral /tmp
// storage, and the automated re-login from those secrets (the owner's
// design) is the compensating control, so neither piece starts without the
// other. Provisioning follows the local-browser precedent — service
// dependencies and a Chromium executable are resolved at startup, and any
// failure defers the controller with a warning instead of failing the node.
// No local preview rendering is started: Restream renders the OverlayBay
// browser source on its own servers.
if (role === "node2") {
  const writeWatchdogStatus = (status) => {
    try { writeFileSync(process.env.RESTREAM_WATCHDOG_STATUS_PATH || "/tmp/restream-watchdog-status.json", JSON.stringify(status)); } catch {}
  };
  // Monitor mode needs no browser/credentials: when the full control
  // service cannot run on this node, arm the observe-only monitor instead
  // of leaving the Lounge unwatched. Active mode never falls back silently.
  const armMonitorFallback = (reason) => {
    // Only arm the always-on monitor on a provisioned node (control
    // credential present); unprovisioned boots just record the deferral.
    // An explicitly armed active mode that cannot run records a deferral
    // instead of silently downgrading to monitor.
    if (restreamArmed || !process.env.RESTREAM_CONTROL_CREDENTIAL?.trim()) {
      writeWatchdogStatus({ mode: restreamArmed ? "active" : "monitor", state: "deferred", reason, checkedAt: new Date().toISOString() });
      return;
    }
    console.warn("[restream-control] arming browser-free watchdog monitor instead: " + reason);
    node2.push(["scripts/hostless/lounge-watchdog-monitor.mjs", { LOUNGE_WATCHDOG_MONITOR: "1" }, { restartOnExit: true, nodeArgs: ["--max-old-space-size=64"] }]);
  };
  // Monitor is the default until the shrunk live hold is proven on Node 2:
  // the browser service processes exist ONLY when active mode and
  // automation are both explicitly set. Unset/partial env = browser-free
  // monitor, never an armed-by-default Chromium on the tiny node.
  const restreamArmed = process.env.RESTREAM_WATCHDOG_MODE === "active" && process.env.RESTREAM_AUTOMATION_ENABLED === "true";
  const restreamControlCredential = process.env.RESTREAM_CONTROL_CREDENTIAL?.trim() || "";
  const restreamLoginConfigured = Boolean(process.env.RESTREAM_EMAIL?.trim() && process.env.RESTREAM_PASSWORD);
  if (restreamArmed && restreamControlCredential.length >= 32 && restreamLoginConfigured) {
    const restreamServiceDir = resolve(root, "services/restream-control");
    let restreamDepsReady = existsSync(resolve(restreamServiceDir, "node_modules/express")) || existsSync(resolve(root, "node_modules/express"));
    if (!restreamDepsReady) {
      const install = spawnSync("npm", ["install", "--omit=dev", "--no-audit", "--no-fund", "--prefix", restreamServiceDir], {
        cwd: root, stdio: "inherit", timeout: 180000,
        env: { ...process.env, PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "true" },
      });
      restreamDepsReady = install.status === 0 && existsSync(resolve(restreamServiceDir, "node_modules/express"));
    }
    let restreamChromiumPath = process.env.PLAYWRIGHT_EXECUTABLE_PATH?.trim() || "";
    if (!restreamChromiumPath || !existsSync(restreamChromiumPath)) {
      const localRuntime = resolve(root, "scripts/local-browser/runtime/chromium");
      restreamChromiumPath = existsSync(localRuntime) ? localRuntime : (existsSync("/usr/bin/chromium") ? "/usr/bin/chromium" : "");
    }
    // Chromium provisioning is lazy (first browser use, in the controller):
    // blocking supervisor boot on it wedges Node 2 ingress for minutes and
    // the watchdog retries anyway. Empty path = provision on demand.
    if (restreamDepsReady) {
      const restreamPort = process.env.RESTREAM_CONTROL_PORT ?? "3018";
      // Reached only on explicit arming (both env switches above): the
      // legacy Fly worker's always-on shape, opt-in until proven here.
      const automationEnabled = true;
      node2.push(["services/restream-control/src/server.js", {
        PORT: restreamPort,
        HOST: "127.0.0.1",
        RESTREAM_PROFILE_DIR: process.env.RESTREAM_PROFILE_DIR ?? "/tmp/apollo-restream-profile",
        RESTREAM_PROFILE_EPHEMERAL: "1",
        PLAYWRIGHT_EXECUTABLE_PATH: restreamChromiumPath,
        RESTREAM_AUTOMATION_ENABLED: automationEnabled ? "true" : "false",
      }, { restartOnExit: true, nodeArgs: ["--max-old-space-size=256"] }]);
      const watchdogMode = "active";
      node2.push(["services/restream-control/src/watchdog-start.js", {
        RESTREAM_CONTROL_ORIGIN: "http://127.0.0.1:" + restreamPort,
        RESTREAM_WATCHDOG_MODE: watchdogMode,
      }, { restartOnExit: true, nodeArgs: ["--max-old-space-size=64"] }]);
      console.info("[restream-control] Lounge broadcast controller and watchdog configured on Node 2 (loopback only; watchdog " + watchdogMode + "; automation " + (automationEnabled ? "enabled" : "disabled") + ").");
    } else {
      const reason = "service dependencies could not be installed";
      console.warn("[restream-control] Lounge broadcast controller deferred: " + reason + ".");
      armMonitorFallback(reason);
    }
  } else {
    const reason = !restreamArmed ? "monitor mode (default; active requires RESTREAM_WATCHDOG_MODE=active and RESTREAM_AUTOMATION_ENABLED=true)"
      : !restreamControlCredential ? "RESTREAM_CONTROL_CREDENTIAL not provisioned on Node 2"
      : restreamControlCredential.length < 32 ? "RESTREAM_CONTROL_CREDENTIAL shorter than 32 characters"
      : "RESTREAM_EMAIL/RESTREAM_PASSWORD not provisioned on Node 2";
    console.warn("[restream-control] Lounge broadcast controller deferred: " + reason + ".");
    armMonitorFallback(reason);
  }
}

// Node 3 is the Lounge keeper's own home (MT, 2026-12-26): a whole Hostless
// account and free pool of its own, so Node 1 and Node 2 builds and
// redeploys never restart the keeper's browser. The composition mirrors
// Node 2's restream block with two deliberate differences: the keeper entry
// is keeper-bootstrap.js, which fetches the Restream login triple from
// SPMT's keeper-login endpoint at start (the template card road) instead of
// reading RESTREAM_PASSWORD from this node's environment; and the arming
// gate therefore checks the SPMT fetch configuration, not vaulted env
// secrets. Until that fetch configuration is provisioned, the node runs
// the browser-free watchdog monitor — dormant, never armed by default.
const node3 = [];
if (role === "node3") {
  const writeWatchdogStatus = (status) => {
    try { writeFileSync(process.env.RESTREAM_WATCHDOG_STATUS_PATH || "/tmp/restream-watchdog-status.json", JSON.stringify(status)); } catch {}
  };
  // Monitor mode needs no browser/credentials: when the full keeper service
  // cannot run on this node, arm the observe-only monitor instead of
  // leaving the Lounge unwatched. Active mode never falls back silently.
  const armMonitorFallback = (reason) => {
    // Only arm the always-on monitor on a provisioned node (control
    // credential present); unprovisioned boots just record the deferral.
    // An explicitly armed active mode that cannot run records a deferral
    // instead of silently downgrading to monitor.
    if (keeperArmed || !process.env.RESTREAM_CONTROL_CREDENTIAL?.trim()) {
      writeWatchdogStatus({ mode: keeperArmed ? "active" : "monitor", state: "deferred", reason, checkedAt: new Date().toISOString() });
      return;
    }
    console.warn("[restream-control] arming browser-free watchdog monitor instead: " + reason);
    node3.push(["scripts/hostless/lounge-watchdog-monitor.mjs", { LOUNGE_WATCHDOG_MONITOR: "1" }, { restartOnExit: true, nodeArgs: ["--max-old-space-size=64"] }]);
  };
  // Monitor is the default until the card + keeper fetch are provisioned
  // and MT flips the switches: the browser processes exist ONLY when
  // active mode and automation are both explicitly set. Unset/partial env
  // = browser-free monitor, never an armed-by-default Chromium.
  const keeperArmed = process.env.RESTREAM_WATCHDOG_MODE === "active" && process.env.RESTREAM_AUTOMATION_ENABLED === "true";
  const keeperControlCredential = process.env.RESTREAM_CONTROL_CREDENTIAL?.trim() || "";
  const keeperFetchConfigured = Boolean(process.env.SPMT_KEEPER_SERVICE_TOKEN?.trim() && process.env.SPMT_TENANT_ID?.trim() && process.env.RESTREAM_EMAIL?.trim());
  if (keeperArmed && keeperControlCredential.length >= 32 && keeperFetchConfigured) {
    const restreamServiceDir = resolve(root, "services/restream-control");
    let restreamDepsReady = existsSync(resolve(restreamServiceDir, "node_modules/express")) || existsSync(resolve(root, "node_modules/express"));
    if (!restreamDepsReady) {
      const install = spawnSync("npm", ["install", "--omit=dev", "--no-audit", "--no-fund", "--prefix", restreamServiceDir], {
        cwd: root, stdio: "inherit", timeout: 180000,
        env: { ...process.env, PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "true" },
      });
      restreamDepsReady = install.status === 0 && existsSync(resolve(restreamServiceDir, "node_modules/express"));
    }
    let restreamChromiumPath = process.env.PLAYWRIGHT_EXECUTABLE_PATH?.trim() || "";
    if (!restreamChromiumPath || !existsSync(restreamChromiumPath)) {
      const localRuntime = resolve(root, "scripts/local-browser/runtime/chromium");
      restreamChromiumPath = existsSync(localRuntime) ? localRuntime : (existsSync("/usr/bin/chromium") ? "/usr/bin/chromium" : "");
    }
    // Chromium provisioning is lazy (first browser use, in the controller):
    // blocking supervisor boot on it wedges ingress for minutes and the
    // watchdog retries anyway. Empty path = provision on demand.
    if (restreamDepsReady) {
      const restreamPort = process.env.RESTREAM_CONTROL_PORT ?? "3018";
      // Reached only on explicit arming (both env switches above): the
      // bootstrap fetches the login triple from SPMT, then spawns the
      // keeper service with it — no Restream password ever sits in this
      // node's environment.
      node3.push(["services/restream-control/src/keeper-bootstrap.js", {
        PORT: restreamPort,
        HOST: "127.0.0.1",
        SPMT_ORIGIN: process.env.SPMT_ORIGIN ?? "https://apollo-node-1.hostless.app",
        RESTREAM_PROFILE_DIR: process.env.RESTREAM_PROFILE_DIR ?? "/tmp/apollo-restream-profile",
        RESTREAM_PROFILE_EPHEMERAL: "1",
        PLAYWRIGHT_EXECUTABLE_PATH: restreamChromiumPath,
        RESTREAM_AUTOMATION_ENABLED: "true",
      }, { restartOnExit: true, nodeArgs: ["--max-old-space-size=256"] }]);
      node3.push(["services/restream-control/src/watchdog-start.js", {
        RESTREAM_CONTROL_ORIGIN: "http://127.0.0.1:" + restreamPort,
        RESTREAM_WATCHDOG_MODE: "active",
      }, { restartOnExit: true, nodeArgs: ["--max-old-space-size=64"] }]);
      console.info("[restream-control] Lounge keeper and watchdog configured on Node 3 (loopback only; watchdog active; login fetched from SPMT at start).");
    } else {
      const reason = "service dependencies could not be installed";
      console.warn("[restream-control] Lounge keeper deferred on Node 3: " + reason + ".");
      armMonitorFallback(reason);
    }
  } else {
    const reason = !keeperArmed ? "monitor mode (default; active requires RESTREAM_WATCHDOG_MODE=active and RESTREAM_AUTOMATION_ENABLED=true)"
      : !keeperControlCredential ? "RESTREAM_CONTROL_CREDENTIAL not provisioned on Node 3"
      : keeperControlCredential.length < 32 ? "RESTREAM_CONTROL_CREDENTIAL shorter than 32 characters"
      : "SPMT keeper fetch not provisioned on Node 3 (SPMT_KEEPER_SERVICE_TOKEN / SPMT_TENANT_ID / RESTREAM_EMAIL)";
    console.warn("[restream-control] Lounge keeper deferred on Node 3: " + reason + ".");
    armMonitorFallback(reason);
  }
  node3.push(["scripts/hostless/node3-ingress.mjs", { PORT: hostlessPort || "8000" }, { restartOnExit: true, nodeArgs: ["--max-old-space-size=64"] }]);
}

// The standalone keeper app (MT, 2026-12-26): Hostless's first-resource
// card rule keeps the apollo-node-3 app from being created on Account 3,
// so the Commander moved the keeper to its own app (apollo-keeper) on
// Account 1, which already holds resources — run it there, hold it idle,
// move on. The composition is Node 3's block unchanged in shape: the
// keeper entry is keeper-bootstrap.js fetching the Restream login triple
// from SPMT's keeper-login endpoint on Node 1, and the arming gate checks
// the SPMT fetch configuration. Until that fetch configuration is
// provisioned (the restream-control service token registration is the
// Commander's own step), the app runs the browser-free watchdog monitor —
// dormant, never armed by default. Node 3's machinery stays in place; the
// keeper can move home when Account 3 can hold an app.
const keeper = [];
if (role === "keeper") {
  const writeWatchdogStatus = (status) => {
    try { writeFileSync(process.env.RESTREAM_WATCHDOG_STATUS_PATH || "/tmp/restream-watchdog-status.json", JSON.stringify(status)); } catch {}
  };
  // Monitor mode needs no browser/credentials: when the full keeper service
  // cannot run on this app, arm the observe-only monitor instead of
  // leaving the Lounge unwatched. Active mode never falls back silently.
  const armMonitorFallback = (reason) => {
    // Only arm the always-on monitor on a provisioned app (control
    // credential present); unprovisioned boots just record the deferral.
    // An explicitly armed active mode that cannot run records a deferral
    // instead of silently downgrading to monitor.
    if (keeperArmed || !process.env.RESTREAM_CONTROL_CREDENTIAL?.trim()) {
      writeWatchdogStatus({ mode: keeperArmed ? "active" : "monitor", state: "deferred", reason, checkedAt: new Date().toISOString() });
      return;
    }
    console.warn("[restream-control] arming browser-free watchdog monitor instead: " + reason);
    keeper.push(["scripts/hostless/lounge-watchdog-monitor.mjs", { LOUNGE_WATCHDOG_MONITOR: "1" }, { restartOnExit: true, nodeArgs: ["--max-old-space-size=64"] }]);
  };
  // Monitor is the default until the card + keeper fetch are provisioned
  // and MT flips the switches: the browser processes exist ONLY when
  // active mode and automation are both explicitly set. Unset/partial env
  // = browser-free monitor, never an armed-by-default Chromium.
  const keeperArmed = process.env.RESTREAM_WATCHDOG_MODE === "active" && process.env.RESTREAM_AUTOMATION_ENABLED === "true";
  const keeperControlCredential = process.env.RESTREAM_CONTROL_CREDENTIAL?.trim() || "";
  const keeperFetchConfigured = Boolean(process.env.SPMT_KEEPER_SERVICE_TOKEN?.trim() && process.env.SPMT_TENANT_ID?.trim() && process.env.RESTREAM_EMAIL?.trim());
  if (keeperArmed && keeperControlCredential.length >= 32 && keeperFetchConfigured) {
    const restreamServiceDir = resolve(root, "services/restream-control");
    let restreamDepsReady = existsSync(resolve(restreamServiceDir, "node_modules/express")) || existsSync(resolve(root, "node_modules/express"));
    if (!restreamDepsReady) {
      const install = spawnSync("npm", ["install", "--omit=dev", "--no-audit", "--no-fund", "--prefix", restreamServiceDir], {
        cwd: root, stdio: "inherit", timeout: 180000,
        env: { ...process.env, PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "true" },
      });
      restreamDepsReady = install.status === 0 && existsSync(resolve(restreamServiceDir, "node_modules/express"));
    }
    let restreamChromiumPath = process.env.PLAYWRIGHT_EXECUTABLE_PATH?.trim() || "";
    if (!restreamChromiumPath || !existsSync(restreamChromiumPath)) {
      const localRuntime = resolve(root, "scripts/local-browser/runtime/chromium");
      restreamChromiumPath = existsSync(localRuntime) ? localRuntime : (existsSync("/usr/bin/chromium") ? "/usr/bin/chromium" : "");
    }
    // Chromium provisioning is lazy (first browser use, in the controller):
    // blocking supervisor boot on it wedges ingress for minutes and the
    // watchdog retries anyway. Empty path = provision on demand.
    if (restreamDepsReady) {
      const restreamPort = process.env.RESTREAM_CONTROL_PORT ?? "3018";
      // Reached only on explicit arming (both env switches above): the
      // bootstrap fetches the login triple from SPMT, then spawns the
      // keeper service with it — no Restream password ever sits in this
      // app's environment.
      keeper.push(["services/restream-control/src/keeper-bootstrap.js", {
        PORT: restreamPort,
        HOST: "127.0.0.1",
        SPMT_ORIGIN: process.env.SPMT_ORIGIN ?? "https://apollo-node-1.hostless.app",
        RESTREAM_PROFILE_DIR: process.env.RESTREAM_PROFILE_DIR ?? "/tmp/apollo-restream-profile",
        RESTREAM_PROFILE_EPHEMERAL: "1",
        PLAYWRIGHT_EXECUTABLE_PATH: restreamChromiumPath,
        RESTREAM_AUTOMATION_ENABLED: "true",
      }, { restartOnExit: true, nodeArgs: ["--max-old-space-size=256"] }]);
      keeper.push(["services/restream-control/src/watchdog-start.js", {
        RESTREAM_CONTROL_ORIGIN: "http://127.0.0.1:" + restreamPort,
        RESTREAM_WATCHDOG_MODE: "active",
      }, { restartOnExit: true, nodeArgs: ["--max-old-space-size=64"] }]);
      console.info("[restream-control] Lounge keeper and watchdog configured on the standalone keeper app (loopback only; watchdog active; login fetched from SPMT at start).");
    } else {
      const reason = "service dependencies could not be installed";
      console.warn("[restream-control] Lounge keeper deferred on the keeper app: " + reason + ".");
      armMonitorFallback(reason);
    }
  } else {
    const reason = !keeperArmed ? "monitor mode (default; active requires RESTREAM_WATCHDOG_MODE=active and RESTREAM_AUTOMATION_ENABLED=true)"
      : !keeperControlCredential ? "RESTREAM_CONTROL_CREDENTIAL not provisioned on the keeper app"
      : keeperControlCredential.length < 32 ? "RESTREAM_CONTROL_CREDENTIAL shorter than 32 characters"
      : "SPMT keeper fetch not provisioned on the keeper app (SPMT_KEEPER_SERVICE_TOKEN / SPMT_TENANT_ID / RESTREAM_EMAIL)";
    console.warn("[restream-control] Lounge keeper deferred on the keeper app: " + reason + ".");
    armMonitorFallback(reason);
  }
  keeper.push(["scripts/hostless/keeper-ingress.mjs", { PORT: hostlessPort || "8000" }, { restartOnExit: true, nodeArgs: ["--max-old-space-size=64"] }]);
}

if (role === "node2" && process.env.HEARMEOUT_XTREAM_BASE_URL && process.env.HEARMEOUT_XTREAM_USERNAME && process.env.HEARMEOUT_XTREAM_PASSWORD) {
  node2.push(["scripts/hostless/movie-night.mjs", { MOVIE_NIGHT_PORT: process.env.MOVIE_NIGHT_PORT ?? "3204" }, { restartOnExit: true, nodeArgs: ["--max-old-space-size=96"] }]);
  console.info("[movie-night] Movie Night search-and-play configured on Node 2.");
} else if (role === "node2") {
  console.warn("[movie-night] Movie Night deferred: HEARMEOUT_XTREAM_* secrets are not provisioned.");
}

node2.push(
  ["apps/chat-gateway/dist/service-start.js", {}, { restartOnExit: true, nodeArgs: ["--max-old-space-size=128"] }],
  ["apps/streamweaver/dist/web-server.js", { PORT: process.env.STREAMWEAVER_WEB_PORT ?? "3202", HOST: "127.0.0.1" }, { restartOnExit: true, nodeArgs: ["--max-old-space-size=192"] }],
  ["scripts/hostless/node2-ingress.mjs", { PORT: hostlessPort || "8000" }, { restartOnExit: true, nodeArgs: ["--max-old-space-size=64"] }],
);

// Derive the public Nebula game server from the live Twitch connection
// when present, otherwise from the shared Discord guild connection
// (Discord-only target; state channel is shared either way). The donor's
// existing system tenant is spacemountainlive, so no extra workspace,
// state-channel, or tenant provisioning is required.
if (nebulaConfigForServer && process.env.NEBULA_ARCADE_PROVIDER_RUNTIME_ENABLED === "1" &&
    process.env.NEBULA_ARCADE_WORKER_CREDENTIAL && process.env.NEBULA_ARCADE_DATABASE_PATH) {
  const target = resolveNebulaServerTarget(
    nebulaConfigForServer.config,
    sharedBotTenantIdForServer,
    sharedBotChannelForServer,
  );
  if (target) {
    node2.push(["apps/nebula-arcade/dist/nebula-arcade-live-server.js", {
      PORT: process.env.NEBULA_ARCADE_PORT ?? "3100",
      NEBULA_ARCADE_TENANT_ID: target.tenantId,
      NEBULA_ARCADE_CHANNEL_ID: target.channelId,
      NEBULA_ARCADE_PUBLIC_ORIGIN: process.env.NEBULA_ARCADE_PUBLIC_ORIGIN ?? "https://apollo-node-2.hostless.app",
      NEBULA_ARCADE_RUNTIME_CONFIG_PATH: nebulaConfigForServer.configPath,
    }, { restartOnExit: true, nodeArgs: ["--max-old-space-size=160"] }]);
    console.info("[nebula-arcade] Public game server configured for " + target.tenantId + " / #" + target.channelId + ".");
  }
}

const node4 = role === "node4" ? [["scripts/hostless/idle-ingress.mjs", { PORT: hostlessPort || "8000" }, { restartOnExit: true, nodeArgs: ["--max-old-space-size=64"] }]] : [];
// Hostless Node 4 runs the hosted Stellar worker (first serialized spreading move, MT live-move approval 2026-12-30). No retired local Qwen or Fly endpoint is required.
const stellarCredential = process.env.STELLAR_WORKER_CREDENTIAL?.trim();
// Strict-free chain (MT 2026-12-21): paid Venice/OpenAI/Together keys
// alone do not enable the worker.
const hasHostedChatProvider = Boolean(
  process.env.GEMINI_API_KEY?.trim() ||
  process.env.GROQ_API_KEY?.trim() || process.env.OPENROUTER_API_KEY?.trim() ||
  (process.env.CLOUDFLARE_API_TOKEN?.trim() && process.env.CLOUDFLARE_ACCOUNT_ID?.trim())
);
if (role === "node4" && stellarCredential && hasHostedChatProvider) {
  node4.push(["apps/stellar-core/dist/worker-start.js", {
    STELLAR_EXECUTION_TARGET: "hosted",
    STELLAR_WORKER_ID: process.env.STELLAR_WORKER_ID ?? "stellar-hostless-node4",
    SPMT_ORIGIN: process.env.SPMT_ORIGIN ?? "https://apollo-node-1.hostless.app",
  }, { restartOnExit: true, nodeArgs: ["--max-old-space-size=128"] }]);
  console.info("[stellar-core] Hosted worker configured: strict-free provider chain (gemini/groq/openrouter/cloudflare).");
  console.info("[stellar-core] Hosted AI worker enabled on Node 4; provider failover is active.");
} else if (role === "node4") {
  // Booleans/names only, never values: which half is missing decides the fix.
  const providerNames = ["GEMINI_API_KEY","GROQ_API_KEY","OPENROUTER_API_KEY","CLOUDFLARE_API_TOKEN"]
    .filter((name) => process.env[name]?.trim());
  console.warn(`[stellar-core] Hosted AI worker deferred: credentialPresent=${Boolean(stellarCredential)} providerKeysPresent=${providerNames.join(",") || "none"}`);
}
// Nodes 4 and 5 (step zero only, Mt 2026-12-29: plumbing, no moves
// yet): inert idle ingress and nothing else. No bulletin cron
// dispatcher, no gateway sessions, no product surface duplicates a
// live singleton. A stack lands here only on Mt's later move approval.
const node5 = role === "node5"
  ? [["scripts/hostless/idle-ingress.mjs", { PORT: hostlessPort || "8000" }, { restartOnExit: true, nodeArgs: ["--max-old-space-size=64"] }]]
  : [];
const services = ({ node1, node2, node3, node4, node5, keeper })[role];
if (!services) throw new Error("APOLLO_NODE_ROLE must be node1, node2, node3, node4, node5 or keeper");
if (!process.env.PORT) process.env.PORT = "8080";
superviseServices({
  role,
  services,
  root,
  common,
  spawnImpl: spawn,
  processImpl: process,
  logger: console,
});

