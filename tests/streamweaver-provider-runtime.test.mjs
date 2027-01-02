import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ChatGatewayRuntime, SqliteChatGatewayStore } from "../apps/chat-gateway/dist/index.js";
import { SupervisedChatGatewayService, validateChatGatewayWorkerEnvironment } from "../apps/chat-gateway/dist/service.js";
import { createSpmtService } from "../apps/spmt-service/dist/index.js";
import { StreamWeaverFlowPackageStore, StreamWeaverPersonaSettingsStore, StreamWeaverProviderRuntime, StreamWeaverRuntimeSettingsStore } from "../apps/streamweaver/dist/index.js";

const iso = (seconds = 0) => new Date(Date.parse("2026-08-29T08:00:00.000Z") + seconds * 1_000).toISOString();

function configurePersona(path, tenantId, displayName, ownerCanonicalUserId) {
  const settings = new StreamWeaverPersonaSettingsStore(path, () => iso());
  try {
    settings.patch(tenantId, { schemaVersion: 1, expectedRevision: 0, values: { personaId: `persona-${tenantId}`, displayName, aliases: displayName.toLowerCase(), ownerCanonicalUserId, homeChannelIds: "home", summonWindowMinutes: 10, instructions: `Present as ${displayName}.`, memoryPolicy: "conversation" } });
  } finally { settings.close(); }
}

function envelope({ tenantId = "tenant-a", provider = "discord", connectionId = "discord-main", channelId = "home", messageId, text, isBot = false, roles = ["member"], providerUserId = "discord-owner", canonicalUserId = "owner-a", username = "owner", displayName = "Owner" }) {
  return { schemaVersion: 1, tenantId, provider, connectionId, channelId, messageId, text, occurredAt: iso(), providerUserId, canonicalUserId, username, displayName, isBot, roles, mentions: [] };
}

test("Restream control is production-only and requires an authenticated HTTPS worker origin", () => {
  const base = { SPMT_RUNTIME_MODE: "production", SPMT_ORIGIN: "http://127.0.0.1:3000", CHAT_GATEWAY_DATABASE_PATH: "/tmp/chat-gateway-sandbox.sqlite", CHAT_GATEWAY_WORKER_CREDENTIAL: "x".repeat(32), CHAT_GATEWAY_CONNECTIONS: "[]", STREAMWEAVER_PROVIDER_RUNTIME_ENABLED: "1", STREAMWEAVER_WORKER_CREDENTIAL: "y".repeat(32), STREAMWEAVER_DATABASE_PATH: "/tmp/streamweaver.sqlite" };
  assert.throws(() => validateChatGatewayWorkerEnvironment({ ...base, STREAMWEAVER_RESTREAM_CONTROL_ORIGIN: "https://lounge.example" }), /configured together/);
  assert.throws(() => validateChatGatewayWorkerEnvironment({ ...base, STREAMWEAVER_RESTREAM_CONTROL_ORIGIN: "http://lounge.example", STREAMWEAVER_RESTREAM_CONTROL_CREDENTIAL: "z".repeat(32) }), /HTTPS origin/);
  assert.throws(() => validateChatGatewayWorkerEnvironment({ ...base, STREAMWEAVER_RESTREAM_CONTROL_ORIGIN: "https://lounge.example", STREAMWEAVER_RESTREAM_CONTROL_CREDENTIAL: "short" }), /32\+ character/);
  const configured = validateChatGatewayWorkerEnvironment({ ...base, STREAMWEAVER_RESTREAM_CONTROL_ORIGIN: "https://lounge.example", STREAMWEAVER_RESTREAM_CONTROL_CREDENTIAL: "z".repeat(32) });
  assert.equal(configured.streamweaver.restreamControl.origin, "https://lounge.example");
  assert.equal(configured.streamweaver.restreamControl.credential, "z".repeat(32));
  assert.throws(() => validateChatGatewayWorkerEnvironment({ ...base, SPMT_RUNTIME_MODE: "sandbox", SPMT_OUTBOUND_MODE: "disabled", STREAMWEAVER_RESTREAM_CONTROL_ORIGIN: "https://lounge.example", STREAMWEAVER_RESTREAM_CONTROL_CREDENTIAL: "z".repeat(32) }), /rejects live Restream control/);
});

test("supervised Chat Gateway validates and authenticates the separate StreamWeaver runtime", async () => {
  const dir = mkdtempSync(join(tmpdir(), "spmt-streamweaver-provider-service-"));
  const base = { SPMT_RUNTIME_MODE: "sandbox", SPMT_OUTBOUND_MODE: "disabled", SPMT_ORIGIN: "http://127.0.0.1:3000", CHAT_GATEWAY_DATABASE_PATH: join(dir, "chat-gateway-sandbox.sqlite"), CHAT_GATEWAY_WORKER_CREDENTIAL: "chat-gateway-service-credential-123456789", CHAT_GATEWAY_CONNECTIONS: "[]", STREAMWEAVER_PROVIDER_RUNTIME_ENABLED: "1", STREAMWEAVER_WORKER_CREDENTIAL: "streamweaver-service-credential-123456789", STREAMWEAVER_DATABASE_PATH: join(dir, "streamweaver-sandbox.sqlite") };
  assert.throws(() => validateChatGatewayWorkerEnvironment({ ...base, STREAMWEAVER_WORKER_CREDENTIAL: "short" }), /32\+ character STREAMWEAVER/);
  assert.throws(() => validateChatGatewayWorkerEnvironment({ ...base, STREAMWEAVER_DATABASE_PATH: join(dir, "streamweaver.sqlite") }), /sandbox-named/);
  const environment = validateChatGatewayWorkerEnvironment(base);
  const authenticated = [];
  const service = new SupervisedChatGatewayService(environment, async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? "{}")); authenticated.push(body.serviceId);
    return new Response(JSON.stringify({ accessToken: `${body.serviceId}-access-token-${"x".repeat(32)}`, accessExpiresAt: "2099-01-01T00:00:00.000Z" }), { status: 200, headers: { "content-type": "application/json" } });
  });
  try {
    const ready = await service.ready();
    assert.deepEqual(authenticated.sort(), ["chat-gateway", "streamweaver"]);
    assert.deepEqual(ready.consumers, ["commlink-live-chat", "discord.public-embed", "lounge.commands", "streamweaver.bot-actions", "streamweaver.bot-relay", "streamweaver.donor-commands", "streamweaver.economy", "streamweaver.installed-flows", "streamweaver.persona", "streamweaver.provider-awards"]);
  } finally { await service.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("live provider ingress runs installed StreamWeaver bundles into shadow rooms only", async () => {
  const dir = mkdtempSync(join(tmpdir(), "spmt-streamweaver-shadow-live-"));
  const streamweaverPath = join(dir, "streamweaver-sandbox.sqlite");
  const flowStore = new StreamWeaverFlowPackageStore(streamweaverPath, () => iso());
  try { flowStore.install("tenant-a", "mtman1987.lurk-chat"); }
  finally { flowStore.close(); }
  const environment = validateChatGatewayWorkerEnvironment({ SPMT_RUNTIME_MODE: "sandbox", SPMT_OUTBOUND_MODE: "disabled", SPMT_LIVE_INGRESS_MODE: "enabled", SPMT_ORIGIN: "http://127.0.0.1:3000", CHAT_GATEWAY_DATABASE_PATH: join(dir, "chat-gateway-sandbox.sqlite"), CHAT_GATEWAY_WORKER_CREDENTIAL: "chat-gateway-service-credential-123456789", CHAT_GATEWAY_CONNECTIONS: "[]", STREAMWEAVER_PROVIDER_RUNTIME_ENABLED: "1", STREAMWEAVER_WORKER_CREDENTIAL: "streamweaver-service-credential-123456789", STREAMWEAVER_DATABASE_PATH: streamweaverPath });
  const requests = [];
  const service = new SupervisedChatGatewayService(environment, async (url, init) => {
    requests.push({ url: String(url), method: init?.method ?? "GET" });
    const body = JSON.parse(String(init?.body ?? "{}"));
    return new Response(JSON.stringify({ accessToken: `${body.serviceId ?? "service"}-access-token-${"x".repeat(32)}`, accessExpiresAt: "2099-01-01T00:00:00.000Z" }), { status: 200, headers: { "content-type": "application/json" } });
  });
  try {
    const ready = await service.ready();
    assert.equal(ready.egressMode, "shadow");
    assert.equal(ready.consumers.includes("streamweaver.installed-flows"), true);
    assert.equal(ready.consumers.includes("streamweaver.persona"), false);
    const result = await service.gateway.ingest(envelope({ messageId: "live-unlurk-1", text: "!unlurk" }));
    assert.equal(result.delivery.failed, 0);
    assert.equal(requests.some((request) => /^https:\/\/(?:api\.)?(?:twitch|discord|kick)\b/i.test(request.url)), false);
    assert.deepEqual(service.listShadowMessages("tenant-a").map((message) => ({ provider: message.provider, text: message.text, replyToMessageId: message.replyToMessageId })), [{ provider: "discord", text: "@Owner is back from lurking!", replyToMessageId: "live-unlurk-1" }]);
    // The Lounge table yields StreamWeaver-owned bang triggers (installed
    // flow above, economy consumer here) instead of replying beside it,
    // while a Lounge-only command still answers exactly once.
    await service.gateway.ingest(envelope({ messageId: "live-points-1", text: "!points" }));
    await service.gateway.ingest(envelope({ messageId: "live-hug-1", text: "!hug" }));
    const shadowTexts = service.listShadowMessages("tenant-a").map((message) => message.text);
    assert.equal(shadowTexts.filter((text) => /lounge points/.test(text)).length, 0);
    assert.equal(shadowTexts.filter((text) => /sends chat a hug/.test(text)).length, 1);
  } finally { await service.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("SPMT grants the supervised StreamWeaver identity only its required runtime scopes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "spmt-streamweaver-service-identity-"));
  const credential = "streamweaver-service-credential-123456789";
  const service = createSpmtService({ databasePath: join(dir, "authority.sqlite"), webhookKey: Buffer.alloc(32, 7), port: 0, runtimeMode: "sandbox", streamweaverProviderRuntimeEnabled: true, streamweaverWorkerCredential: credential });
  await service.listen();
  try {
    const token = service.auth.issueServiceAccess("streamweaver", credential).accessToken;
    for (const scope of ["identity:read", "identity:write", "assistants:invoke", "jobs:read", "xp:write", "runtime:write", "providers:grant"]) assert.equal(service.auth.authorize(token, scope, "tenant-a").actorId, "streamweaver");
    assert.throws(() => service.auth.authorize(token, "commlink:write", "tenant-a"), /scope/i);
    assert.throws(() => service.auth.issueServiceAccess("streamweaver", "wrong-credential-with-enough-characters-123"), /credential/i);
  } finally { await service.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("StreamWeaver commands and persona results traverse one restart-safe provider route", async () => {
  const dir = mkdtempSync(join(tmpdir(), "spmt-streamweaver-provider-runtime-"));
  const streamweaverPath = join(dir, "streamweaver.sqlite"), gatewayPath = join(dir, "gateway.sqlite");
  configurePersona(streamweaverPath, "tenant-a", "Athena", "owner-a");
  const setupFlows = new StreamWeaverFlowPackageStore(streamweaverPath, () => iso());
  try {
    assert.equal(setupFlows.listInstalledPackages("tenant-a").length, 0);
    setupFlows.install("tenant-a", "mtman1987.coinflip");
    assert.equal(setupFlows.listInstalledPackages("tenant-a").length, 1);
  } finally { setupFlows.close(); }
  const jobStates = new Map();
  const invocations = [];
  const client = {
    async invokeCommunityAssistant(tenantId, input, idempotencyKey) { const jobId = `job-${idempotencyKey}`; invocations.push({ tenantId, input, idempotencyKey, jobId }); jobStates.set(jobId, "running"); return { status: "accepted", jobId }; },
    async getExecutionJob(tenantId, jobId) { const state = jobStates.get(jobId) ?? "running"; return { schemaVersion: 1, id: jobId, tenantId, ownerAppId: "stellar-core", capabilityId: "stellar-core.ai-chat.v1", requestedByType: "service", requestedById: "streamweaver", billedUserId: "owner-a", input: { callerAppId: "streamweaver" }, executionOwner: "stellar-core", executionTarget: "sprite", meteringTarget: "hosted", meteredResource: "ai-chat-requests", meteredQuantity: 1, state, attempt: 1, maxAttempts: 3, fencingEpoch: 1, createdAt: iso(), updatedAt: iso(), ...(state === "succeeded" ? { result: { kind: "stellar-chat-result.v1", text: "A durable answer." } } : {}) }; },
    async request() { throw new Error("canonical provider lookup was not expected for linked fixtures"); },
    async awardXp() { throw new Error("SPMT exchange was not expected"); },
  };
  const sent = [];
  let clockMs = Date.parse(iso());
  let gateway;
  const openRuntime = () => new StreamWeaverProviderRuntime({ databasePath: streamweaverPath, client, egress: { send: (message) => gateway.send(message) }, now: () => new Date(clockMs).toISOString(), nowMs: () => clockMs, retryDelayMs: 100 });
  let runtime = openRuntime();
  let gatewayStore = new SqliteChatGatewayStore(gatewayPath);
  gateway = new ChatGatewayRuntime(gatewayStore, runtime.consumers, [{ provider: "discord", async send(message) { sent.push(structuredClone(message)); return { providerMessageId: `discord-out-${sent.length}` }; } }]);
  try {
    const accepted = await gateway.ingest(envelope({ messageId: "persona-1", text: "Athena, are you there?" }));
    assert.equal(accepted.delivery.delivered, 1);
    assert.equal(invocations.length, 1);
    assert.equal(invocations[0].input.presentation.displayName, "Athena");
    assert.equal((await runtime.reconcile()).waiting, 1);
    runtime.close();

    runtime = openRuntime();
    gateway = new ChatGatewayRuntime(gatewayStore, runtime.consumers, [{ provider: "discord", async send(message) { sent.push(structuredClone(message)); return { providerMessageId: `discord-out-${sent.length}` }; } }]);
    jobStates.set(invocations[0].jobId, "succeeded");
    clockMs += 1_000;
    assert.equal((await runtime.reconcile()).sent, 1);
    assert.equal((await runtime.reconcile()).sent, 0);
    assert.equal(sent[0].text, "A durable answer.");
    assert.equal(sent[0].replyToMessageId, "persona-1");
    assert.match(sent[0].idempotencyKey, /^streamweaver-persona-result:[0-9a-f]{64}$/); // gateway delivery id is hashed (channel-aware dedupe), key stays stable across restart per reconcile sent=0 above

    await gateway.ingest(envelope({ messageId: "command-1", text: "!coinflip" }));
    assert.match(sent[1].text, /^@Owner flipped (heads|tails)\.$/);
    const duplicate = await gateway.ingest(envelope({ messageId: "command-1", text: "!coinflip" }));
    assert.equal(duplicate.duplicate, true);
    assert.equal(sent.length, 2);

    await gateway.ingest(envelope({ messageId: "currency-1", text: "!currencyname Star Bits", roles: ["broadcaster", "member"] }));
    await gateway.ingest(envelope({ messageId: "currency-2", text: "!points" }));
    assert.match(sent.at(-2).text, /currency is now Star Bits/);
    assert.match(sent.at(-1).text, /0 Star Bits/);
    const bot = await gateway.ingest(envelope({ messageId: "bot-1", text: "Athena hello", isBot: true }));
    assert.equal(bot.delivery.attempted, 0);
  } finally { runtime.close(); gatewayStore.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("production Restream configuration builds a verified Go Live handler without an injected test adapter", async () => {
  const dir = mkdtempSync(join(tmpdir(), "spmt-streamweaver-golive-production-"));
  const databasePath = join(dir, "streamweaver.sqlite");
  const gatewayPath = join(dir, "gateway.sqlite");
  const settings = new StreamWeaverRuntimeSettingsStore(databasePath);
  settings.setTwitchBroadcaster("spacemountainlive", "100");
  settings.close();
  const sent = [];
  const calls = [];
  let live = false;
  let gateway;
  const client = {
    async issueProviderGrant(...args) {
      calls.push(["grant", ...args]);
      return { expiresAt: "2099-01-01T00:00:00Z", credential: { accessToken: "short-lived-provider-grant", metadata: { clientId: "shared-client" } } };
    },
    async request() { throw new Error("unexpected SPMT request"); },
    async awardXp() { throw new Error("unexpected XP award"); },
    async invokeCommunityAssistant() { throw new Error("unexpected assistant call"); },
    async getExecutionJob() { throw new Error("unexpected execution job"); },
  };
  const runtime = new StreamWeaverProviderRuntime({
    databasePath, client, providerGrants: client, egress: { send: (message) => gateway.send(message) },
    connections: [{ tenantId: "spacemountainlive", provider: "twitch", connectionId: "tw-main", channelId: "provider-channel", desired: true }],
    allowProviderWrites: true,
    restreamControl: { origin: "https://lounge.example", credential: "r".repeat(40) },
    providerFetch: async (url, init) => {
      const parsed = new URL(url);
      if (parsed.origin === "https://lounge.example") {
        assert.equal(parsed.pathname, "/restream/start");
        assert.equal(init.method, "POST");
        assert.equal(init.headers.authorization, `Bearer ${"r".repeat(40)}`);
        calls.push(["restream-start"]);
        live = true;
        return Response.json({ ok: true });
      }
      assert.equal(parsed.origin, "https://api.twitch.tv");
      assert.equal(parsed.pathname, "/helix/streams");
      assert.equal(init.headers.authorization, "Bearer short-lived-provider-grant");
      return Response.json({ data: live ? [{ id: "stream-1", started_at: iso(), title: "Live", game_name: "Just Chatting", viewer_count: 12 }] : [] });
    },
  });
  const gatewayStore = new SqliteChatGatewayStore(gatewayPath);
  gateway = new ChatGatewayRuntime(gatewayStore, runtime.consumers, [{ provider: "twitch", async send(message) { sent.push(structuredClone(message)); return { providerMessageId: `twitch-out-${sent.length}` }; } }]);
  try {
    const accepted = await gateway.ingest(envelope({ tenantId: "spacemountainlive", provider: "twitch", connectionId: "tw-main", channelId: "provider-channel", messageId: "golive-production-1", text: "!golive", roles: ["broadcaster"], providerUserId: "100", canonicalUserId: "owner-id", username: "spacemountainlive" }));
    assert.equal(accepted.delivery.delivered, 1);
    assert.equal(calls.filter(call => call[0] === "restream-start").length, 1);
    assert.equal(calls.filter(call => call[0] === "grant").length, 2);
    assert.match(sent.at(-1).text, /Twitch confirms SpaceMountainLive is live/);
  } finally {
    runtime.close(); gatewayStore.close(); rmSync(dir, { recursive: true, force: true });
  }
});

test("SpaceMountainLive !golive is wired to provider ingress and only reports verified start results", async () => {
  const dir = mkdtempSync(join(tmpdir(), "spmt-streamweaver-golive-runtime-"));
  const databasePath = join(dir, "streamweaver.sqlite");
  const gatewayPath = join(dir, "gateway.sqlite");
  const sent = [];
  let starts = 0;
  let gateway;
  const client = {
    async request() { throw new Error("unexpected SPMT request"); },
    async awardXp() { throw new Error("unexpected XP award"); },
    async invokeCommunityAssistant() { throw new Error("unexpected assistant call"); },
    async getExecutionJob() { throw new Error("unexpected execution job"); },
  };
  const runtime = new StreamWeaverProviderRuntime({
    databasePath, client, egress: { send: (message) => gateway.send(message) },
    spaceMountainGoLive: { channelId: "provider-channel", start: async () => { starts++; return { ok: true, state: "live", verifiedAt: iso(), startedAt: iso() }; } },
  });
  const gatewayStore = new SqliteChatGatewayStore(gatewayPath);
  gateway = new ChatGatewayRuntime(gatewayStore, runtime.consumers, [{ provider: "twitch", async send(message) { sent.push(structuredClone(message)); return { providerMessageId: `twitch-out-${sent.length}` }; } }]);
  try {
    const accepted = await gateway.ingest(envelope({ tenantId: "spacemountainlive", provider: "twitch", connectionId: "tw-main", channelId: "provider-channel", messageId: "golive-1", text: "!golive", roles: ["broadcaster", "member"], providerUserId: "twitch-owner-id", canonicalUserId: "owner-id", username: "spacemountainlive", displayName: "SpaceMountainLive" }));
    assert.equal(accepted.delivery.delivered, 1);
    assert.equal(starts, 1);
    assert.equal(sent.length, 2);
    assert.match(sent[0].text, /checking the saved Restream browser/);
    assert.match(sent[1].text, /Twitch confirms SpaceMountainLive is live/);

    await gateway.ingest(envelope({ tenantId: "spacemountainlive", provider: "twitch", connectionId: "tw-main", channelId: "provider-channel", messageId: "golive-2", text: "!golive", roles: ["member"], providerUserId: "viewer-id", canonicalUserId: "viewer-id", username: "viewer", displayName: "Viewer" }));
    assert.equal(starts, 1);
    assert.equal(sent.length, 2);

    // The reserved owner command is Twitch-only. A Discord message cannot
    // borrow the system tenant/channel labels to invoke the Restream control.
    const crossProvider = await gateway.ingest(envelope({ tenantId: "spacemountainlive", provider: "discord", connectionId: "discord-main", channelId: "provider-channel", messageId: "golive-discord-1", text: "!golive", roles: ["broadcaster", "member"], providerUserId: "twitch-owner-id", canonicalUserId: "owner-id", username: "spacemountainlive", displayName: "SpaceMountainLive" }));
    assert.equal(crossProvider.delivery.attempted, 0);
    assert.equal(starts, 1);
    assert.equal(sent.length, 2);
  } finally {
    runtime.close(); gatewayStore.close(); rmSync(dir, { recursive: true, force: true });
  }
});
