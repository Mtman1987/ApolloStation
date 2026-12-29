import { HumanReferenceApi, HumanReferenceService } from "./human-reference-api.js";
import {TwitchBotApi,parseTwitchBotRoles,TWITCH_BOT_SEAT_ROLES,buildTwitchConsolePrograms,type TwitchBotRole,type TwitchBotSeatRole,type TwitchConsoleProgram} from "./twitch-bot-api.js";
import {createTwitchBotPresence} from "./bot-presence.js";
import {RestreamLoginApi} from "./restream-login-api.js";
import {normalizeTikTokLiveEvent} from "@spmt/commlink-core";
import {PublicPersonaApi} from "./public-persona-api.js";
import {normalizeCommlinkProviderMutation,type CommlinkProviderMutationV1} from "@spmt/contracts";
import {YouTubeOAuthApi} from "./youtube-oauth-api.js";
import {StellarPublicMemory} from "@spmt/stellar-core";
import {CommlinkSocialStreamApi} from "./social-stream-api.js";
import {CommlinkForumApi} from "./commlink-forum-api.js";
import {CommlinkForumForwardingApi} from "./commlink-forum-forwarding-api.js";
import {CommlinkSocialStreamStore,CommlinkForumStore,CommlinkForumForwardingStore} from "@spmt/commlink-core";
import {StellarSpeechPresence} from "@spmt/stellar-core";
import { CommlinkOperatorApi } from "./commlink-operator-api.js";
import { CommlinkOperatorStore } from "@spmt/commlink-core";
import { SpmtAssistantApi } from "./assistant-api.js";
import { StellarAssistantStore, StellarPrivateAssistant } from "@spmt/stellar-core";
import { SpmtMediaApi } from "./media-api.js";
import { streamWeaverWidgetManifests } from "@spmt/streamweaver/dist/overlay-widgets.js";
import { ensureFirstPartyOverlayWidgets } from "./overlay-widget-registration.js";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFileSync } from "node:fs";
import { basename, isAbsolute, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { AccountRecoveryService, AccountSetupError, SqliteAccountSetupStore } from "@spmt/account-recovery-core";
import { AuthorityService } from "@spmt/authority-core";
import { SqliteAuthorityStore } from "@spmt/authority-sqlite";
import { AuthDeniedError, AuthService } from "@spmt/auth-core";
import { ControlService } from "@spmt/control-core";
import { CommlinkLiveChatStore } from "@spmt/commlink-core";
import { ExecutionJobService } from "@spmt/execution-core";
import { MonetizationService } from "@spmt/monetization";
import { OutboxDispatcher } from "@spmt/outbox-core";
import { PlatformDataError, PlatformDataService, type OAuthClientV1 } from "@spmt/platform-data-core";
import { SqliteMediaAssetStore, SqlitePlatformDataStore } from "@spmt/platform-data-sqlite";
import { PlatformOperations, type CoderRuntimeV1, type CommunityAssistantRuntimeV1 } from "@spmt/platform-ops";
import { hydrateSpmtFromTurso, type TursoHydrateReport } from "./turso-hydrate.js";
import { createTursoSyncDriver, describeTursoSyncHealth, syncSpmtToTurso, type TursoSyncDriver, type TursoSyncReport } from "./turso-sync.js";
import {
  ProviderGrantBroker,
  ProviderGrantError,
  SqliteProviderCredentialAuthority,
  createFirstPartyProviderRefreshAdapters,
  type ProviderGrantIssuerV1,
  type ProviderOAuthClientsV1,
} from "@spmt/provider-grants-core";
import { PlatformApiAdapter } from "@spmt/api-adapter";
import { HealthRegistry } from "@spmt/runtime";
import { assertAppCatalogRegistrationV1, assertBillingManifestV1, assertNormalizedChatMessageV1, BILLING_PLAN_IDS, type AppCatalogRegistrationV1, type BillingManifestV1, type BillingPlanIdV1, type ChatProviderV1, type NormalizedChatMessageV1, type ExecutionTargetV1 } from "@spmt/contracts";
import { STELLAR_CHAT_CAPABILITY_ID, StellarCommunityAssistantRuntime, StellarDataPrivacyService } from "@spmt/stellar-core";
import { streamweaverCatalogRegistration, STREAMWEAVER_TWITCH_BROADCASTER_SCOPES, STREAMWEAVER_TWITCH_COMMAND_SCOPES } from "@spmt/streamweaver";
import { nebulaArcadeCatalogRegistration } from "@spmt/nebula-arcade";
import { discordStreamHubCatalogRegistration } from "@spmt/discord-stream-hub";
import { hearMeOutCatalogRegistration } from "@spmt/hearmeout";
import { stellarCoreCatalogRegistration } from "@spmt/stellar-core";

const USER_SCOPES = ["media:read","media:write","identity:read","identity:write","workspace:read","workspace:write","xp:read","apps:read","apps:install","entitlements:read","usage:read","events:read","jobs:read","jobs:write","commlink:read","commlink:write","notifications:read","notifications:write","devices:read","devices:pair","devices:command","webhooks:read","webhooks:write","assistants:read","assistants:invoke","stellar:context:read","stellar:context:write","stellar:capabilities:read","stellar:data:read","stellar:data:write"];
// Development entrance pair, set by MT's direct instruction (main chat,
// 2026-12-28 ~21:11 CST): his chosen dev-phase credential for this one-user
// system, checked server-side by the /v1/auth/dev-door route below. The door
// is development-phase by his ruling; retiring it is a production-phase step
// on his word.
const DEV_DOOR_NAME = "Admin";
const DEV_DOOR_PASSWORD = "admin";
const SANDBOX_OWNER_SCOPES = ["apps:register","jobs:any","operations:logs:read","operations:coder:read","operations:coder:invoke","overlay:widgets:read","overlay:outputs:read","overlay:outputs:write"];

export interface SpmtServiceOptions {
  databasePath: string;
  webhookKey: Uint8Array;
  port?: number;
  host?: string;
  buildSha?: string;
  fetchImpl?: typeof fetch;
  publicBaseUrl?: string;
  appLaunchBaseUrl?: string;
  spacemountainClientSecret?: string;
  twitchClientId?: string;
  twitchClientSecret?: string;
  discordBotToken?: string;
  sendDiscordDm?: (discordUserId: string, message: { title: string; description: string; url: string }) => Promise<void>;
  runtimeMode?: "production" | "sandbox";
  sandboxFixtures?: boolean;
  sandboxOwnerUsername?: string;
  sandboxApps?: AppCatalogRegistrationV1[];
  coderRuntime?: CoderRuntimeV1;
  communityAssistant?: CommunityAssistantRuntimeV1;
  billingManifest?: BillingManifestV1;
  providerGrants?: ProviderGrantIssuerV1;
  providerCredentialKey?: Uint8Array;
  providerOAuthClients?: ProviderOAuthClientsV1;
  twitchBotRoles?: TwitchBotRole[];
  twitchBotSeatRoles?: TwitchBotSeatRole[];
  stellarChatEnabled?: boolean;
  stellarExecutionTarget?: ExecutionTargetV1;
  speechEnabled?: boolean;
  stellarWorkerCredential?: string;
  chatGatewayEnabled?: boolean;
  chatGatewayCredential?: string;
  streamweaverProviderRuntimeEnabled?: boolean;
  streamweaverWorkerCredential?: string;
  dshLiveRuntimeEnabled?: boolean;
  dshWorkerCredential?: string;
  nebulaArcadeProviderRuntimeEnabled?: boolean;
  nebulaArcadeWorkerCredential?: string;
  hearMeOutRuntimeEnabled?: boolean;
  hearMeOutWorkerCredential?: string;
  athenaWorkerCredential?: string;
  stellaWorkerCredential?: string;
  hermesWorkerCredential?: string;
  restreamControlWorkerCredential?: string;
}

export function createSpmtService(options: SpmtServiceOptions) {
  const runtimeMode = options.runtimeMode ?? "production";
  const stellarExecutionTarget = (options.stellarExecutionTarget ?? process.env.STELLAR_EXECUTION_TARGET ?? "sprite") as ExecutionTargetV1;
  if (!["sprite", "fly", "companion", "hosted"].includes(stellarExecutionTarget)) throw new Error("STELLAR_EXECUTION_TARGET is invalid");
  if (runtimeMode === "sandbox" && (options.twitchClientId || options.twitchClientSecret || options.discordBotToken || options.sendDiscordDm)) {
    throw new Error("Sandbox mode rejects Twitch and Discord provider integrations");
  }
  if (runtimeMode === "sandbox" && options.providerCredentialKey) throw new Error("Sandbox mode rejects the production provider credential authority");
  if (options.sandboxFixtures && runtimeMode !== "sandbox") throw new Error("Sandbox fixtures require sandbox runtime mode");
  if (options.sandboxApps?.length && runtimeMode !== "sandbox") throw new Error("Sandbox apps require sandbox runtime mode");
  const store = new SqliteAuthorityStore(options.databasePath);
  const platformStore = new SqlitePlatformDataStore(options.databasePath);
  const mediaAssets = new SqliteMediaAssetStore(options.databasePath);
  const assistantStore = new StellarAssistantStore(options.databasePath);
  const speechPresence=new StellarSpeechPresence();
  const setupStore = new SqliteAccountSetupStore(options.databasePath);
  const commlinkLiveChat = new CommlinkLiveChatStore(options.databasePath);
  const commlinkOperator = new CommlinkOperatorStore(options.databasePath);
  const authority = new AuthorityService({ store });
  const auth = new AuthService({ store, refreshRotationKey: options.webhookKey });
  const publicBaseUrl = (options.publicBaseUrl ?? "https://apollo-node-1.hostless.app").replace(/\/$/, "");
  const appLaunchBaseUrl = (options.appLaunchBaseUrl ?? process.env.SPMT_APP_LAUNCH_BASE_URL ?? "https://spacemountain.live").replace(/\/$/, "");
  const control = new ControlService({ store, outputBaseUrl: publicBaseUrl });
  // Keep the production Shipyard catalog populated from the first-party app manifests.
  // registerApp is an idempotent upsert: it preserves existing tenant installs and data.
  // The OAuth Console program list is built from these SAME first-party
  // catalog registrations, joined with each app's Twitch declaration.
  let twitchConsolePrograms: TwitchConsoleProgram[] = [];
  if (runtimeMode === "production") {
    const appUrl = (appId: string) => new URL(`/apps/${appId}`, appLaunchBaseUrl).toString();
    const firstPartyCatalog = [
      streamweaverCatalogRegistration(appUrl("streamweaver")),
      nebulaArcadeCatalogRegistration(appUrl("nebula-arcade")),
      discordStreamHubCatalogRegistration(appUrl("discord-stream-hub")),
      hearMeOutCatalogRegistration(appUrl("hearmeout")),
      stellarCoreCatalogRegistration(appUrl("stellar-core")),
      chatGatewayCatalogRegistration(appUrl("chat-gateway")),
      restreamControlCatalogRegistration(appUrl("restream-control")),
    ];
    for (const app of firstPartyCatalog) control.registerApp(app);
    // Companion and MountainView are first-class console programs: their
    // id + name are drawn from their package manifests
    // (companionCatalogRegistration: id "companion", name
    // "SpaceMountain Companion"; mountainViewCatalogRegistration: id
    // "mountainview", name "MountainView"). They are NOT added to the
    // production registerApp loop above — catalog registration for them
    // is a separate open question. Chat Gateway and Restream Control stay
    // registered in that loop but are plumbing, not console programs, and
    // buildTwitchConsolePrograms excludes them.
    twitchConsolePrograms = buildTwitchConsolePrograms([...firstPartyCatalog,{appId:"companion",name:"SpaceMountain Companion"},{appId:"mountainview",name:"MountainView"}]);
  }
  const billing = new MonetizationService(options.billingManifest ?? loadBillingManifest(), store, undefined, { enforceLimits: runtimeMode !== "sandbox" });
  const data = new PlatformDataService({ store: platformStore, auth, webhookKey: options.webhookKey });
  const fetchImpl = options.fetchImpl ?? fetch;
  const providerCredentials = options.providerCredentialKey ? new SqliteProviderCredentialAuthority(options.databasePath, options.providerCredentialKey, createFirstPartyProviderRefreshAdapters(fetchImpl), { ...(options.providerOAuthClients ? { clients: options.providerOAuthClients } : {}) }) : undefined;
  const humanReferenceResolver = new HumanReferenceService({ ...(providerCredentials ? { credentials: providerCredentials } : {}), fetchImpl });
  const humanReferenceApi = new HumanReferenceApi({ resolver: humanReferenceResolver, auth, control, accessToken });
  const providerGrants = options.providerGrants ?? (providerCredentials ? new ProviderGrantBroker({resolve:async input=>{const credential=await providerCredentials.resolve(input);return credential&&await twitchBots.validateManagedCredential(input.tenantId,credential)?credential:undefined;}}) : undefined);
  const accounts = new AccountRecoveryService({ authority, authorityStore: store, control, platformStore, setupStore });
  const executionJobs = new ExecutionJobService({
    store: platformStore,
    usage: billing,
    resolvePlan: (tenantId) => billingPlan(control.listEntitlements(tenantId)),
    onTransition: (job, previousState) => data.createOperationsLog({ tenantId: job.tenantId, sourceAppId: job.ownerAppId, reporterId: "spmt-execution", level: job.state === "failed" || job.state === "dead-letter" ? "error" : job.state === "cancelled" ? "warn" : "info", kind: `execution.${job.state}`, summary: `${job.capabilityId} ${previousState ? `${previousState} -> ` : ""}${job.state} on ${job.executionTarget}`, labels: ["execution-job", job.executionTarget, job.meteredResource], ...(job.correlationId ? { correlationId: job.correlationId } : {}), idempotencyKey: `${job.id}:${job.state}:${job.fencingEpoch}:${job.attempt}:${job.updatedAt}:${job.progress?.percent ?? "none"}` }),
  });
  if (options.stellarChatEnabled && (!options.stellarWorkerCredential || options.stellarWorkerCredential.length < 32)) throw new Error("An enabled Stellar chat runtime requires a 32+ character worker credential");
  if (options.stellarWorkerCredential) ensureStellarWorkerIdentity(auth, options.stellarWorkerCredential);
  // The SPMT sign-in road's OAuth client, registered on this authority: the
  // /v1/auth/spmt/start → /v1/oauth/authorize → /v1/auth/spmt/callback
  // exchange is served by the nodes themselves, and data.authorize only
  // issues codes for a registered client whose redirect URIs match. The
  // registration is an idempotent upsert of the system's own public PKCE
  // client (no secret), ensured at construction like the worker identities.
  if (runtimeMode === "production") {
    try {
      data.registerOAuthClient({ clientId: SPMT_APOLLO_CLIENT_ID, name: "Apollo sign-in (SPMT road)", redirectUris: [`${publicBaseUrl}/v1/auth/spmt/callback`], scopes: USER_SCOPES, requirePkce: true });
    } catch (error) {
      console.error("[spmt-service] SPMT sign-in client registration failed:", error instanceof Error ? error.message : "unknown error");
    }
  }
  if (options.chatGatewayEnabled && (!options.chatGatewayCredential || options.chatGatewayCredential.length < 32)) throw new Error("An enabled Chat Gateway requires a 32+ character service credential");
  if (options.chatGatewayCredential) ensureChatGatewayIdentity(auth, options.chatGatewayCredential);
  if (options.streamweaverProviderRuntimeEnabled && (!options.streamweaverWorkerCredential || options.streamweaverWorkerCredential.length < 32)) throw new Error("An enabled StreamWeaver provider runtime requires a 32+ character service credential");
  if (options.streamweaverWorkerCredential) ensureStreamWeaverIdentity(auth, options.streamweaverWorkerCredential);
  if (options.dshLiveRuntimeEnabled && (!options.dshWorkerCredential || options.dshWorkerCredential.length < 32)) throw new Error("An enabled Discord Stream Hub live runtime requires a 32+ character service credential");
  if (options.dshWorkerCredential) ensureDshIdentity(auth, options.dshWorkerCredential, runtimeMode === "production");
  if (options.nebulaArcadeProviderRuntimeEnabled && (!options.nebulaArcadeWorkerCredential || options.nebulaArcadeWorkerCredential.length < 32)) throw new Error("An enabled Nebula Arcade provider runtime requires a 32+ character service credential");
  if (options.nebulaArcadeWorkerCredential) ensureNebulaArcadeIdentity(auth, options.nebulaArcadeWorkerCredential);
  if (options.hearMeOutRuntimeEnabled && (!options.hearMeOutWorkerCredential || options.hearMeOutWorkerCredential.length < 32)) throw new Error("An enabled HearMeOut runtime requires a 32+ character service credential");
  if (options.hearMeOutWorkerCredential) ensureHearMeOutIdentity(auth, options.hearMeOutWorkerCredential);
  if (options.athenaWorkerCredential) ensureAthenaIdentity(auth, options.athenaWorkerCredential);
  if (options.stellaWorkerCredential) ensureStellaIdentity(auth, options.stellaWorkerCredential);
  if (options.hermesWorkerCredential) ensureHermesIdentity(auth, options.hermesWorkerCredential);
  if (options.restreamControlWorkerCredential) ensureRestreamControlIdentity(auth, options.restreamControlWorkerCredential);
  const communityAssistant = options.communityAssistant ?? new StellarCommunityAssistantRuntime(executionJobs, { enabled: Boolean(options.stellarChatEnabled), executionTarget: stellarExecutionTarget, resolveRoute: (input) => resolveStellarRoute(control, executionJobs, input.tenantId, input.routingPreference ?? "automatic", stellarExecutionTarget) });
  const stellarPrivacy = new StellarDataPrivacyService(executionJobs, data, {assistantStore});
  const operations = new PlatformOperations(auth, authority, control, data, communityAssistant, options.coderRuntime, executionJobs, stellarPrivacy, stellarExecutionTarget, (tenantId) => { ensureFirstPartyOverlayWidgets(control, tenantId, publicBaseUrl); }, (tenantId) => { ensureFirstPartyInstalls(control, tenantId); });
  const api = new PlatformApiAdapter(operations);
  const publicPersonas=new PublicPersonaApi({path:options.databasePath,auth,authority,control,runtime:communityAssistant,accessToken});
  const socialStreamStore=new CommlinkSocialStreamStore(options.databasePath);
  const commlinkForumStore=new CommlinkForumStore(options.databasePath);
  const commlinkForumForwardingStore=new CommlinkForumForwardingStore(options.databasePath);
  const operatorApi = new CommlinkOperatorApi({store:commlinkOperator,chat:commlinkLiveChat,auth,control,authority,accessToken,resolveReferences:(tenant,references)=>humanReferenceResolver.resolveMany(tenant,references)});
  const operatorTimer=setInterval(()=>{for(const tenant of store.listTenants())if(tenant.status === "active")try{operatorApi.publish(tenant.id);}catch{/* A failed publication retries with the same revision. */}},1000);operatorTimer.unref();
  const mediaApi = new SpmtMediaApi({ assets: mediaAssets, auth, control, jobs: platformStore, publicBaseUrl, accessToken, limitBytes: (tenantId) => (billing.manifest.plans.find(plan => plan.planId === billingPlan(control.listEntitlements(tenantId)))?.limits["storage-gb"] ?? 0) * 1024 ** 3 });
  const socialStreamApi=new CommlinkSocialStreamApi({store:socialStreamStore,chat:commlinkLiveChat,operator:commlinkOperator,auth,control,accessToken,publish:tenant=>{operatorApi.publish(tenant)}});
  const commlinkForumApi=new CommlinkForumApi({store:commlinkForumStore,auth,control,accessToken});
  const commlinkForumForwardingApi=new CommlinkForumForwardingApi({store:commlinkForumForwardingStore,auth,control,accessToken});
  const publicMemory=new StellarPublicMemory(options.databasePath,executionJobs,communityAssistant,tenant=>commlinkLiveChat.list({tenantId:tenant,limit:500}),tenant=>control.getTenant(tenant).ownerUserId);
  const twitchBots=new TwitchBotApi({databasePath:options.databasePath,auth,authority,control,publicBaseUrl,enabled:runtimeMode==="production",fetchImpl,accessToken,roles:parseTwitchBotRoles(JSON.stringify(options.twitchBotRoles??[])),seatRoles:options.twitchBotSeatRoles??TWITCH_BOT_SEAT_ROLES,programs:twitchConsolePrograms,...(providerCredentials?{credentials:providerCredentials}:{}),...(accountProviderOAuthClient(options,"twitch")?{client:accountProviderOAuthClient(options,"twitch")!}:{})});
  const youtubeOAuth=new YouTubeOAuthApi({databasePath:options.databasePath,auth,authority,control,publicBaseUrl,enabled:runtimeMode==="production",fetchImpl,accessToken,...(providerCredentials?{credentials:providerCredentials}:{}),...(options.providerOAuthClients?.youtube?{client:options.providerOAuthClients.youtube}:{})});
  const restreamLogin=new RestreamLoginApi({auth,control,accessToken,...(providerCredentials?{credentials:providerCredentials}:{})});
  const assistantApi = new SpmtAssistantApi({store:assistantStore,publicMemory,speechPresence,privateAssistant:new StellarPrivateAssistant(assistantStore,executionJobs,communityAssistant),auth,control,jobs:executionJobs,assets:mediaAssets,enabled:runtimeMode === "production" || options.speechEnabled === true,executionTarget:stellarExecutionTarget,accessToken});
  mediaAssets.sweep();
  const mediaSweepTimer = setInterval(() => {mediaAssets.sweep();socialStreamStore.sweepPrivate();}, 15 * 60_000); mediaSweepTimer.unref();
  const health = new HealthRegistry();
  health.setDependency("authority-storage", "ready", `sqlite:${store.journalMode()}`);
  let tursoHydrateReport: TursoHydrateReport | undefined;
  health.setDependency("turso-hydrate", "degraded", "not started");
  let tursoSyncReport: TursoSyncReport | undefined;
  health.setDependency("turso-sync", "degraded", "not started");
  health.setDependency("outbound-integrations", runtimeMode === "sandbox" ? "degraded" : "ready", runtimeMode === "sandbox" ? "disabled by sandbox contract" : "enabled");
  health.setDependency("twitch-bot-presence", "degraded", "not started");
  // Bot presence, the normal road (MT's order, 2026-12-29 05:41 CST),
  // transport settled by the donor-code read (his 05:58 CST
  // direction: the code is the spec): his in-chat bot connects over
  // IRC and speaks IRC in normal chat, switching to Twitch's Send
  // Chat Message API — source-only — only inside a shared session.
  // This service holds the bot credentials in its own store, so it —
  // not the Chat Gateway's reconcile machinery — puts the bot to
  // work itself, in-process, the way his legacy apps do. Started in
  // listen() after the Turso hydrate, like the sync driver.
  const botPresence = createTwitchBotPresence({
    listSessions: () => twitchBots.desiredBotSessions(),
    getAppToken: () => twitchBots.appAccessToken(),
    fetchImpl,
    onStatus: (state, detail) => health.setDependency("twitch-bot-presence", state, detail),
  });
  const sendDiscordDm = options.sendDiscordDm ?? (options.discordBotToken ? createDiscordDmSender(options.discordBotToken, fetchImpl) : undefined);

  if (options.sandboxFixtures) seedSandboxFixtures(control, data, publicBaseUrl);
  if (options.sandboxApps?.length) seedSandboxApps(control, store.listTenants(), options.sandboxApps);
  let lastCommunityStatusKey = "";
  const refreshCommunityAssistantCapability = () => { const status = communityAssistant.status(), key = status.availability === "available" ? "available" : `unavailable:${status.unavailableReason}`; if (key === lastCommunityStatusKey) return; syncCommunityAssistantCapability(data, status); lastCommunityStatusKey = key; };
  refreshCommunityAssistantCapability();
  stellarPrivacy.sweep(store.listTenants().map((tenant) => tenant.id));
  const stellarCapabilityTimer = setInterval(refreshCommunityAssistantCapability, 10_000); stellarCapabilityTimer.unref();
  const stellarPrivacyTimer = setInterval(() => stellarPrivacy.sweep(store.listTenants().map((tenant) => tenant.id)), 15 * 60_000); stellarPrivacyTimer.unref();

  const outbox = new OutboxDispatcher({
    authority,
    workerId: "spmt-webhooks",
    deliver: async (record) => data.deliverWebhookEvent(
      { eventId: record.eventId, tenantId: record.tenantId, type: record.topic, payload: record.payload },
      async (url, body, headers) => {
        if (runtimeMode === "sandbox") throw new Error("Sandbox mode blocks outbound webhook delivery");
        const response = await fetchImpl(url, { method: "POST", headers, body });
        if (!response.ok) throw new Error(`Webhook delivery failed with ${response.status}`);
      },
    ),
  });

  // Shared owner resolution for SPMT donor identities: provider links (Discord, then
  // Twitch), then username. Verified owner identity may bootstrap; non-owners require
  // an existing workspace unless APOLLO_SPMT_BRIDGE_BOOTSTRAP=1.
  type DonorWorkspace =
    | { ok: true; profile: ReturnType<PlatformDataService["getProfileByUsername"]> & object; tenantIds: string[] }
    | { ok: false; status: number; body: Record<string, unknown> };
  const OWNER_SPMT_USERNAME = "mtman1987";
  const OWNER_DISCORD_ID = "767875979561009173";
  const OWNER_TWITCH_ID = "94371378";
  // Password sign-in issues the session straight from the profile's stored
  // tenantIds. Recovery and import paths can restore an owned tenant without
  // restoring that array (resolveDonorWorkspace documents the same state for
  // donor bridge sign-ins and repairs it there), which leaves the verified
  // owner holding a session that tenant-scoped authorization rejects for
  // their own tenant. Heal the array from tenant ownership at login: owned
  // active tenants are added, nothing listed is ever removed, and the healed
  // array is persisted so the profile itself is repaired.
  const healProfileTenantIds = (profile: { userId: string; tenantIds: string[] }): string[] => {
    const activeOwnedTenantIds = store.listTenants()
      .filter((tenant) => tenant.status === "active" && tenant.ownerUserId === profile.userId)
      .map((tenant) => tenant.id);
    const tenantIds = [...new Set([...profile.tenantIds, ...activeOwnedTenantIds])];
    if (tenantIds.length !== profile.tenantIds.length) data.setUserTenants(profile.userId, tenantIds);
    return tenantIds;
  };

  const resolveDonorWorkspace = (donor: { id: string; username: string; discordId?: unknown; twitchId?: unknown }, allowBootstrap = true): DonorWorkspace => {
    const donorUsername = donor.username.trim().toLowerCase();
    const donorDiscordId = typeof donor.discordId === "string" ? donor.discordId.trim() : "";
    const donorTwitchId = typeof donor.twitchId === "string" ? donor.twitchId.trim() : "";
    // The verified owner's canonical SPMT username takes precedence over any
    // stale provider-link mapping. For everyone else, retain provider-link-first
    // resolution so linked Discord/Twitch identities continue to work as before.
    const ownerBootstrap = donorUsername === OWNER_SPMT_USERNAME
      || donorDiscordId === OWNER_DISCORD_ID
      || donorTwitchId === OWNER_TWITCH_ID;
    const usernameProfile = data.getProfileByUsername(donorUsername);
    // Provider IDs are the account key for recovery. A stale shell username must
    // never outrank the database link, because the shell's tenant context is what
    // this handoff is intended to repair.
    const linkedUserIds = [...new Set(([
      ["discord", donorDiscordId],
      ["twitch", donorTwitchId],
    ] as const).flatMap(([provider, providerUserId]) => {
      if (!providerUserId) return [];
      const link = store.getProviderLink(provider, providerUserId);
      return link && !link.revokedAt ? [link.userId] : [];
    }))];
    if (linkedUserIds.length > 1) {
      return { ok: false, status: 409, body: { error: "identity_account_mismatch", message: "The verified Discord and Twitch identities point to different Apollo accounts. No account or tenant was changed." } };
    }
    const linkedUserId = linkedUserIds[0];
    const linkedProfile = linkedUserId ? (() => { try { return data.getProfile(linkedUserId); } catch { return undefined; } })() : undefined;
    if (linkedUserId && !linkedProfile) {
      return { ok: false, status: 409, body: { error: "linked_account_unavailable", message: "The verified provider identity is linked, but its Apollo account record could not be loaded." } };
    }
    // Verified owner: canonical username profile wins over a stale
    // provider-link mapping (see ownerBootstrap note above).
    let profile: ReturnType<PlatformDataService["getProfileByUsername"]> | undefined =
      (ownerBootstrap && usernameProfile) ? usernameProfile : linkedProfile ?? usernameProfile;
    if (!profile && (!allowBootstrap || (!ownerBootstrap && process.env.APOLLO_SPMT_BRIDGE_BOOTSTRAP !== "1"))) {
      return { ok: false, status: 403, body: { error: "workspace_not_linked", message: "No existing Apollo workspace is linked to this SPMT account. Sign-in will not create an empty workspace." } };
    }
    if (!profile) {
      const userId = `usr_${donor.id.replace(/[^a-zA-Z0-9]/g, "")}`;
      const tenantId = `tenant_${userId}`;
      authority.ensureUser(userId);
      if (!store.getUser(userId)) throw new Error("Apollo user could not be created.");
      control.registerTenant({ tenantId, ownerUserId: userId, displayName: donor.username });
      authority.getOrCreateWorkspace(tenantId);
      // The profile is created without a credential, so password login
      // stays closed for it until the account holder sets a password
      // through recovery. A fabricated placeholder credential would be
      // mirrored to the durable store and hydrated back as a real one
      // (Slice 21 owner lockout, 2026-12-29).
      profile = data.registerProfileOnly({ userId, username: donorUsername, displayName: donor.username, tenantIds: [tenantId] });
      installSandboxApps(control, tenantId, options.sandboxApps ?? []);
      ensureFirstPartyInstalls(control, tenantId);
    }
    if (!profile) return { ok: false, status: 403, body: { error: "workspace_not_linked", message: "No Apollo profile is linked to this SPMT account." } };
    let resolvedProfile = profile;
    const ownerUserId = resolvedProfile.userId;
    // Reconcile profile links against the authoritative tenant ownership records.
    // Recovery/import paths can restore an owned tenant without restoring the profile's
    // tenantIds array; requiring both to be perfect locks the verified owner out.
    const activeOwnedTenantIds = store.listTenants()
      .filter((tenant) => tenant.status === "active" && tenant.ownerUserId === ownerUserId)
      .map((tenant) => tenant.id);
    const linkedActiveTenantIds = resolvedProfile.tenantIds.filter((tenantId) => {
      try { const tenant = control.getTenant(tenantId); return tenant.status === "active" && tenant.ownerUserId === ownerUserId; }
      catch { return false; }
    });
    const tenantIds = [...new Set([...linkedActiveTenantIds, ...activeOwnedTenantIds])];
    if (!tenantIds.length) return { ok: false, status: 403, body: { error: "workspace_not_linked", message: "No active owner workspace is linked to this SPMT account." } };
    if (tenantIds.length !== resolvedProfile.tenantIds.length || tenantIds.some((tenantId) => !resolvedProfile.tenantIds.includes(tenantId))) {
      resolvedProfile = data.setUserTenants(ownerUserId, tenantIds);
    }
    return { ok: true, profile: resolvedProfile, tenantIds };
  };

  // Resume an Apollo browser session from the donor cookie when the browser has
  // none (or an expired one). The cookie's token is an Apollo access token —
  // every road that sets it (the SPMT callback, the bridge sign-in) now mints
  // Apollo tokens — and it is re-validated against this authority in-process
  // every time. (It used to be re-validated against spmt.live's
  // /api/auth/me. That sign-in is real and works — MT has used it thousands
  // of times — but the bridge from these node addresses into it was never
  // connected on the spmt.live side (MT, main chat 2026-12-28 ~22:14 CST),
  // and the token this cookie now holds is Apollo's own, so the validation
  // happens here.)
  const resumeDonorSession = async (request: IncomingMessage, allowBootstrap = true): Promise<string | undefined> => {
    const donorToken = cookie(request, "spmt_donor_session");
    if (!donorToken) return undefined;
    const principal = auth.authenticateAccessToken(donorToken);
    if (!principal || principal.actorType !== "user") return undefined;
    let profile: ReturnType<PlatformDataService["getProfile"]>;
    try { profile = data.getProfile(principal.actorId); }
    catch { return undefined; }
    const tenantIds = healProfileTenantIds(profile);
    const issued = auth.issueHumanSession({ userId: profile.userId, scopes: USER_SCOPES, tenantIds });
    return auth.issueBrowserSession(issued.accessToken).accessToken;
  };

  const server = createServer(async (request, response) => {
    try {
      const path = request.url ?? "/";
      const url = new URL(`http://spmt.local${path}`);
      const browserToken = cookie(request, "spmt_token");
      if (browserToken && auth.isBrowserSession(browserToken)) response.setHeader("set-cookie", browserSessionCookie(browserToken));
      else if (browserToken && request.method === "GET" && url.pathname === "/v1/session" && request.headers["x-spmt-app"] === "spacemountain" && auth.authenticateAccessToken(browserToken)?.actorType === "user") {
        const persistent = auth.issueBrowserSession(browserToken);
        response.setHeader("set-cookie", browserSessionCookie(persistent.accessToken));
      }
      if (await humanReferenceApi.handle(request, response, url)) return;
      if (await mediaApi.handle(request, response, url)) return;
      if (await publicPersonas.handle(request,response,url)) return;
      if (await twitchBots.handle(request,response,url)) return;
      if (await youtubeOAuth.handle(request,response,url)) return;
      if (await restreamLogin.handle(request,response,url)) return;
      if (await assistantApi.handle(request,response,url)) return;
      if (await commlinkForumApi.handle(request,response,url)) return;
      if (await commlinkForumForwardingApi.handle(request,response,url)) return;
      if (await socialStreamApi.handle(request,response,url)) return;
      if (await operatorApi.handle(request,response,url)) return;

      if (request.method === "GET" && url.pathname === "/health/live") return json(response, 200, { live: true, service: "spmt", runtimeMode, outboundIntegrations: runtimeMode === "sandbox" ? "disabled" : "enabled", buildSha: options.buildSha ?? "dev" });
      if (request.method === "GET" && url.pathname === "/health/ready") {
        const probe = store.probe();
        if (!probe.ready) health.setDependency("authority-storage", "unavailable", "authority epoch unavailable");
        else health.setDependency("authority-storage", "ready", `sqlite:${probe.journalMode}`);
        const state = health.snapshot();
        const ready = probe.ready && state.state !== "unavailable";
        return json(response, ready ? 200 : 503, { ...state, storage: probe, runtimeMode, usageLimitsEnforced: billing.limitsEnforced, outboundIntegrations: runtimeMode === "sandbox" ? "disabled" : "enabled", sandboxFixtures: Boolean(options.sandboxFixtures), buildSha: options.buildSha ?? "dev" });
      }
      if (request.method === "GET" && url.pathname === "/health/stellar") {
        const status = communityAssistant.status();
        const workers = executionJobs.listWorkers({ executionOwner: "stellar-core", executionTarget: stellarExecutionTarget, capabilityId: STELLAR_CHAT_CAPABILITY_ID, freshOnly: true });
        return json(response, status.availability === "available" ? 200 : 503, { schemaVersion: 1, availability: status.availability, ...(status.availability === "unavailable" ? { reason: status.unavailableReason } : {}), workers: workers.map((worker) => ({ workerId: worker.workerId, state: worker.state, providerHealthy: worker.providerHealthy, executionTarget: worker.executionTarget, lastHeartbeatAt: worker.lastHeartbeatAt, leaseExpiresAt: worker.leaseExpiresAt, metrics: worker.metrics })), buildSha: options.buildSha ?? "dev" });
      }

      if (request.method === "GET" && url.pathname === "/v1/auth/setup-options") {
        return json(response, 200, {
          options: [
            {
              id: "spacemountain-invite",
              primary: true,
              title: "First time here? Start with SpaceMountain",
              description: "Open the SpaceMountain welcome channel and use the invite. Your Discord click is verified first, then Twitch is linked, then you set your SPMT password.",
              actionLabel: "Open SpaceMountain welcome",
            },
            {
              id: "discord-dm-reset",
              primary: false,
              title: "Already an SPMT member?",
              description: "Send a one-time password reset link to the Discord account already linked to your SPMT identity.",
              actionLabel: "Send password reset to my Discord DM",
            },
          ],
        });
      }

      if (request.method === "GET" && url.pathname === "/v1/usage/me") {
        const token = accessToken(request), tenantId = header(request, "x-spmt-tenant");
        if (!token || !tenantId) return json(response, 401, { error: "unauthorized" });
        try {
          let principal;
          try { principal = auth.authorize(token, "usage:read", tenantId); }
          catch { principal = auth.authorize(token, "entitlements:read", tenantId); }
          if (principal.actorType !== "user") return json(response, 403, { error: "user_required" });
          return json(response, 200, billing.summary(tenantId, principal.actorId, billingPlan(control.listEntitlements(tenantId))));
        } catch { return json(response, 403, { error: "forbidden" }); }
      }

      if (request.method === "POST" && url.pathname === "/v1/accounts/provision") {
        const body = await readBody(request);
        const tenantId = str(body.tenantId, "tenantId");
        const token = accessToken(request);
        if (!token) return json(response, 401, { error: "unauthorized" });
        const principal = auth.authorize(token, "identity:provision", tenantId);
        const result = accounts.provisionAccount({
          tenantId,
          sourceAppId: principal.actorId,
          ...(typeof body.username === "string" ? { username: body.username } : {}),
          ...(typeof body.displayName === "string" ? { displayName: body.displayName } : {}),
          ...(isIdentity(body.discord) ? { discord: body.discord } : {}),
          ...(isIdentity(body.twitch) ? { twitch: body.twitch } : {}),
        });
        return json(response, result.createdUser || result.createdTenant ? 201 : 200, result);
      }

      if (request.method === "POST" && url.pathname === "/v1/devices/bootstrap/exchange") {
        try { const body = await readBody(request); return json(response, 200, data.exchangeDeviceBootstrap(str(body.code, "code"))); }
        catch (error) { return json(response, 400, { error: "invalid_bootstrap", message: error instanceof Error ? error.message : "Device bootstrap failed" }); }
      }

      if (request.method === "POST" && url.pathname === "/v1/onboarding/discord-invite") {
        const body = await readBody(request);
        const tenantId = str(body.tenantId, "tenantId");
        const token = accessToken(request);
        if (!token) return json(response, 401, { error: "unauthorized" });
        const principal = auth.authorize(token, "identity:onboard", tenantId);
        if (!isIdentity(body.discord)) return json(response, 400, { error: "discord_identity_required" });
        const community=principal.actorType==="service"&&principal.actorId==="discord-stream-hub";
        if(community&&!control.listInstalls(tenantId).some(i=>i.appId==="discord-stream-hub"&&i.enabled))return json(response,403,{error:"app_not_installed"});
        const result = (community?accounts.createDiscordCommunityInvite.bind(accounts):accounts.createDiscordInvite.bind(accounts))({
          tenantId,
          sourceAppId: principal.actorId,
          discord: body.discord,
          ...(typeof body.username === "string" ? { username: body.username } : {}),
          ...(typeof body.displayName === "string" ? { displayName: body.displayName } : {}),
        });
        const displayName = result.account.profile.displayName;
        const setupUrl = `${publicBaseUrl}/v1/onboarding/twitch/start?ticket=${encodeURIComponent(result.ticket)}`;
        return json(response, 201, {
          account: result.account,
          welcome: {
            title: `Welcome to SpaceMountain, ${displayName}`,
            description: "Click below to link your Twitch account to this verified Discord identity. After Twitch verifies you, SpaceMountain will bring you back to finish setting your SPMT password.",
            actionLabel: "Link Twitch & finish setup",
            setupUrl,
          },
        });
      }

      const providerLinkStart = request.method === "GET" ? url.pathname.match(/^\/v1\/identity\/providers\/(twitch|discord)\/start$/) : null;
      if (providerLinkStart) {
        const token = accessToken(request);
        if (!token) return json(response, 401, { error: "unauthorized" });
        const provider = providerLinkStart[1] as "twitch" | "discord";
        const client = accountProviderOAuthClient(options, provider);
        if (!client) return json(response, 503, { error: "provider_link_unavailable", message: `${provider} account linking is not configured` });
        const principal = auth.authorize(token, "identity:write");
        if (principal.actorType !== "user") return json(response, 403, { error: "user_required" });
        const requestedTenantId = url.searchParams.get("tenantId") ?? principal.tenantIds[0];
        if (!requestedTenantId) return json(response, 400, { error: "tenant_required" });
        auth.authorize(token, "identity:write", requestedTenantId);
        // The pending-link cookie is host-only and the shared OAuth callback is
        // anchored to publicBaseUrl, so a start served on any other browser host
        // (a Node 2 shell host, spacemountain.live) must re-anchor to the
        // canonical host first, exactly like the linked-provider recovery
        // start below. Without this hop the cookie is set on the wrong host,
        // the callback arrives cookieless, and the owner is misreported as a
        // failed new-user setup.
        const returnTo = url.searchParams.get("returnTo") === "streamweaver" ? "streamweaver" as const : undefined;
        const browserHost = header(request, "x-spmt-browser-host");
        const canonicalHost = new URL(publicBaseUrl).host;
        if (browserHost && browserHost.toLowerCase() !== canonicalHost.toLowerCase()) {
          const canonicalStart = new URL(`/v1/identity/providers/${provider}/start`, publicBaseUrl);
          canonicalStart.searchParams.set("tenantId", requestedTenantId);
          if (returnTo) canonicalStart.searchParams.set("returnTo", returnTo);
          response.writeHead(302, { location: canonicalStart.toString(), "cache-control": "no-store" });
          return response.end();
        }
        const state = randomBytes(24).toString("base64url");
        const pending = encodeProviderLinkCookie({ schemaVersion: 1, provider, tenantId: requestedTenantId, userId: principal.actorId, state, ...(returnTo ? { returnTo } : {}) });
        const redirectUri = `${publicBaseUrl}/v1/onboarding/twitch/callback`;
        const authorizationUrl = provider === "twitch" ? new URL("https://id.twitch.tv/oauth2/authorize") : new URL("https://discord.com/oauth2/authorize");
        authorizationUrl.searchParams.set("client_id", client.clientId);
        authorizationUrl.searchParams.set("redirect_uri", redirectUri);
        authorizationUrl.searchParams.set("response_type", "code");
        // MT's ruling, 2026-12-29 00:54 CST (the donor's shape: one
        // authorize per account carrying its full set up front): the
        // Twitch link IS the broadcaster's one authorization, so it
        // asks for the full command scope set now — there is no later
        // permissions step. The link callback below stores the
        // broadcaster credential the command grants draw on. Every
        // name in the set is verified against the scopes Twitch
        // issues (SLICE-21 audit, 2026-12-29).
        authorizationUrl.searchParams.set("scope", provider === "twitch" ? ["user:read:email", ...STREAMWEAVER_TWITCH_BROADCASTER_SCOPES].join(" ") : "identify");
        authorizationUrl.searchParams.set("state", state);
        // Donor parity (Mtman1987/streamweaver @911595db, src/app/api/auth/twitch/route.ts):
        // every donor Twitch authorize URL carries force_verify=true, so Twitch
        // always shows its verify screen and the account authorized there is
        // explicit — without it, an already-signed-in browser silently links
        // whichever account it happens to be signed in as.
        if (provider === "twitch") authorizationUrl.searchParams.set("force_verify", "true");
        response.writeHead(302, { location: authorizationUrl.toString(), "cache-control": "no-store", "set-cookie": setupCookie("spmt_provider_link", pending) });
        return response.end();
      }

      if (request.method === "GET" && url.pathname === "/v1/onboarding/twitch/start") {
        const ticket = url.searchParams.get("ticket") ?? "";
        if (!options.twitchClientId || !options.twitchClientSecret) return json(response, 503, { error: "twitch_setup_unavailable" });
        const started = accounts.beginTwitchVerification(ticket);
        const redirectUri = `${publicBaseUrl}/v1/onboarding/twitch/callback`;
        const twitchUrl = new URL("https://id.twitch.tv/oauth2/authorize");
        twitchUrl.searchParams.set("client_id", options.twitchClientId);
        twitchUrl.searchParams.set("redirect_uri", redirectUri);
        twitchUrl.searchParams.set("response_type", "code");
        twitchUrl.searchParams.set("scope", "user:read:email");
        twitchUrl.searchParams.set("state", started.state);
        twitchUrl.searchParams.set("force_verify", "true"); // donor parity, see the provider-link start above
        response.writeHead(302, {
          location: twitchUrl.toString(),
          "cache-control": "no-store",
          "set-cookie": setupCookie("spmt_setup_ticket", ticket),
        });
        return response.end();
      }

      if (request.method === "GET" && url.pathname === "/v1/onboarding/twitch/callback") {
        const recoveryRaw = cookie(request, "__Host-spmt_linked_recovery");
        if (recoveryRaw) {
          const recovery = decodeLinkedProviderRecoveryCookie(recoveryRaw, options.webhookKey);
          const code = url.searchParams.get("code") ?? "";
          const state = url.searchParams.get("state") ?? "";
          const failRecovery = (reason: string) => {
            const target = new URL("/", publicBaseUrl);
            target.searchParams.set("recoveryError", reason);
            if (recovery?.username) target.searchParams.set("recoveryUsername", recovery.username);
            response.writeHead(302, {
              location: target.toString(),
              "cache-control": "no-store",
              "set-cookie": [clearSetupCookie("__Host-spmt_linked_recovery"), clearSetupCookie("__Host-spmt_linked_recovery_ticket")],
            });
            return response.end();
          };
          if (url.searchParams.get("error")) return failRecovery("provider_verification_failed");
          if (!recovery || !code || code.length > 512 || !state || state.length !== recovery.state.length
            || !timingSafeEqual(Buffer.from(state), Buffer.from(recovery.state))) {
            return failRecovery("invalid_state");
          }
          let stage = "oauth_exchange";
          try {
            const provider = recovery.provider;
            const client = accountProviderOAuthClient(options, provider);
            if (!client) throw new Error("provider_unavailable");
            const identity = await exchangeProviderIdentity(provider, code, `${publicBaseUrl}/v1/onboarding/twitch/callback`, client, fetchImpl);
            stage = "linked_identity_match";
            const reset = accounts.createLinkedProviderPasswordReset(recovery.username, provider, identity.id, state);
            const target = new URL("/", publicBaseUrl);
            target.searchParams.set("recovery", "verified");
            target.searchParams.set("recoveryUsername", recovery.username);
            response.writeHead(302, {
              location: target.toString(),
              "cache-control": "no-store",
              "set-cookie": [setupCookie("__Host-spmt_linked_recovery_ticket", reset.ticket, 900), clearSetupCookie("__Host-spmt_linked_recovery")],
            });
            return response.end();
          } catch (error) {
            console.warn("[spmt-account-recovery] failed", {
              provider: recovery.provider,
              stage,
              error: error instanceof Error ? error.name : "unknown",
            });
            return failRecovery(stage === "oauth_exchange" ? "provider_verification_failed" : "recovery_failed");
          }
        }
        const pendingLink = decodeProviderLinkCookie(cookie(request, "spmt_provider_link"));
        if (pendingLink) {
          try {
            const token = accessToken(request);
            const state = url.searchParams.get("state") ?? "";
            const code = url.searchParams.get("code") ?? "";
            const client = accountProviderOAuthClient(options, pendingLink.provider);
            if (!token || !state || !code || !client || state !== pendingLink.state) throw new Error("That account-link request expired. Start again from Account.");
            const principal = auth.authorize(token, "identity:write", pendingLink.tenantId);
            if (principal.actorType !== "user" || principal.actorId !== pendingLink.userId) throw new Error("Sign in with the account that started this link request.");
            const identity = await exchangeProviderIdentity(pendingLink.provider, code, `${publicBaseUrl}/v1/onboarding/twitch/callback`, client, fetchImpl);
            authority.linkProvider(principal.actorId, pendingLink.provider, identity.id);
            // MT's ruling, 2026-12-29 00:54 CST: this link is the
            // broadcaster's ONE authorization and its start asked for
            // the full scope set up front, so the tokens it returns
            // are the broadcaster credential the command grants draw
            // on — stored here in the exact shape the retired
            // permissions step used to store, so nothing downstream
            // can tell the difference. A credential another owner
            // already manages for this Twitch account in this tenant
            // is never overwritten (the link itself still succeeds);
            // a token lifetime outside the accepted window skips the
            // store rather than failing a link that already proved
            // the identity — re-linking retries the store.
            if (pendingLink.provider === "twitch" && providerCredentials && identity.authorization?.refreshToken) {
              const seconds = identity.authorization.expiresIn;
              if (typeof seconds === "number" && Number.isFinite(seconds) && seconds >= 30 && seconds <= 86400) {
                const prior = providerCredentials.get(pendingLink.tenantId, "twitch", identity.id);
                if (!prior || !prior.metadata.botOwner || prior.metadata.botOwner === principal.actorId) {
                  providerCredentials.put({ schemaVersion: 1, tenantId: pendingLink.tenantId, provider: "twitch", providerUserId: identity.id, accessToken: identity.authorization.accessToken, refreshToken: identity.authorization.refreshToken, refreshMode: "oauth", metadata: { ...(identity.username ? { username: identity.username } : {}), clientId: client.clientId, botOwner: principal.actorId, roleId: "broadcaster" }, scopes: identity.authorization.scopes.length ? identity.authorization.scopes : ["user:read:email", ...STREAMWEAVER_TWITCH_BROADCASTER_SCOPES], expiresAt: new Date(Date.now() + seconds * 1000).toISOString(), allowedAppIds: ["streamweaver", "chat-gateway"], allowedCapabilities: Object.keys(STREAMWEAVER_TWITCH_COMMAND_SCOPES), ...(prior ? { expectedRevision: prior.revision } : {}) });
                }
              }
            }
            authority.audit({ tenantId: pendingLink.tenantId, actorType: "user", actorId: principal.actorId, action: "identity.providers.link", target: `provider:${pendingLink.provider}:${identity.id}`, outcome: "accepted" });
            const target = pendingLink.returnTo === "streamweaver" ? new URL("/apps/streamweaver", publicBaseUrl) : new URL("/", publicBaseUrl);
            if (pendingLink.returnTo !== "streamweaver") target.searchParams.set("view", "account");
            target.searchParams.set("providerLinked", pendingLink.provider);
            response.writeHead(302, { location: target.toString(), "cache-control": "no-store", "set-cookie": clearSetupCookie("spmt_provider_link") });
            return response.end();
          } catch (error) {
            if (pendingLink.returnTo === "streamweaver") { const target = new URL("/apps/streamweaver", publicBaseUrl); target.searchParams.set("providerLinkError", (error instanceof Error ? error.message : "Account linking failed").slice(0, 300)); response.writeHead(302, { location: target.toString(), "cache-control": "no-store", "set-cookie": clearSetupCookie("spmt_provider_link") }); return response.end(); }
            return redirectProviderLinkError(response, publicBaseUrl, error instanceof Error ? error.message : "Account linking failed");
          }
        }
        // The setup-ticket cookie is set by the onboarding start on this same
        // origin, so a callback that arrives without it never came through
        // that start in this browser. The only road that can arrive here
        // cookieless is the signed-in account-link road (its host-only cookie
        // was set on another host, or it aged out), and that road's error
        // belongs on the Account page. Falling through to the ticket branch
        // misreports a signed-in owner as a failed new-user setup.
        if (!cookie(request, "spmt_setup_ticket")) return redirectProviderLinkError(response, publicBaseUrl, "That account-link request expired. Start again from Account.");
        const ticket = cookie(request, "spmt_setup_ticket");
        const state = url.searchParams.get("state") ?? "";
        const code = url.searchParams.get("code") ?? "";
        if (!ticket || !state || !code || !options.twitchClientId || !options.twitchClientSecret) return redirectSetupError(response, publicBaseUrl, "That setup link expired. Start again from SpaceMountain.");
        const redirectUri = `${publicBaseUrl}/v1/onboarding/twitch/callback`;
        const tokenResponse = await fetchImpl("https://id.twitch.tv/oauth2/token", {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ client_id: options.twitchClientId, client_secret: options.twitchClientSecret, code, grant_type: "authorization_code", redirect_uri: redirectUri }),
        });
        const tokenPayload = await tokenResponse.json().catch(() => ({})) as Record<string, unknown>;
        if (!tokenResponse.ok || typeof tokenPayload.access_token !== "string") return redirectSetupError(response, publicBaseUrl, "Twitch could not verify your account. Try again.");
        const userResponse = await fetchImpl("https://api.twitch.tv/helix/users", { headers: { "Client-Id": options.twitchClientId, Authorization: `Bearer ${tokenPayload.access_token}` } });
        const userPayload = await userResponse.json().catch(() => ({})) as { data?: Array<{ id?: string; login?: string }> };
        const twitch = userPayload.data?.[0];
        if (!userResponse.ok || !twitch?.id) return redirectSetupError(response, publicBaseUrl, "Twitch identity verification failed. Try again.");
        accounts.completeTwitchVerification(ticket, state, { id: twitch.id, ...(twitch.login ? { username: twitch.login } : {}) });
        response.writeHead(302, { location: `${publicBaseUrl}/first-time-setup?verified=1`, "cache-control": "no-store", "set-cookie": setupCookie("spmt_setup_ticket", ticket) });
        return response.end();
      }

      if (request.method === "POST" && url.pathname === "/v1/onboarding/password") {
        const body = await readBody(request);
        const ticket = cookie(request, "spmt_setup_ticket") ?? (typeof body.ticket === "string" ? body.ticket : undefined);
        if (!ticket) return json(response, 400, { error: "setup_ticket_required" });
        const result = accounts.completeFirstTimePassword(ticket, str(body.password, "password"));
        return json(response, 200, result, { "set-cookie": clearSetupCookie("spmt_setup_ticket") });
      }

      if (request.method === "POST" && url.pathname === "/v1/auth/dm-reset") {
        const body = await readBody(request);
        const identifier = str(body.username, "username");
        const reset = accounts.createDmPasswordReset(identifier);
        if (reset && sendDiscordDm) {
          const openUrl = `${publicBaseUrl}/v1/auth/dm-reset/open?token=${encodeURIComponent(reset.ticket)}`;
          await sendDiscordDm(reset.discordUserId, { title: "SPMT • Password setup", description: "Use this one-time link to set a new SPMT password. If you did not request it, ignore this message.", url: openUrl });
        }
        return json(response, 202, { ok: true, message: "If that SPMT account has a linked Discord identity, a one-time password setup link has been sent." });
      }

      if (request.method === "GET" && url.pathname === "/v1/auth/dm-reset/open") {
        const ticket = url.searchParams.get("token") ?? "";
        accounts.openDmPasswordReset(ticket);
        response.writeHead(302, { location: `${publicBaseUrl}/first-time-setup?mode=reset`, "cache-control": "no-store", "set-cookie": setupCookie("spmt_reset_ticket", ticket) });
        return response.end();
      }

      if (request.method === "POST" && url.pathname === "/v1/auth/dm-reset/password") {
        const body = await readBody(request);
        const ticket = cookie(request, "spmt_reset_ticket") ?? (typeof body.ticket === "string" ? body.ticket : undefined);
        if (!ticket) return json(response, 400, { error: "reset_ticket_required" });
        const result = accounts.completeDmPasswordReset(ticket, str(body.password, "password"));
        return json(response, 200, result, { "set-cookie": clearSetupCookie("spmt_reset_ticket") });
      }

      if (request.method === "POST" && url.pathname === "/v1/auth/register") {
        const body = await readBody(request);
        const username = str(body.username, "username");
        const password = str(body.password, "password");
        const displayName = str(body.displayName ?? body.username, "displayName");
        const userId = `usr_${randomBytes(12).toString("hex")}`;
        const tenantId = `tenant_${userId}`;
        authority.ensureUser(userId);
        control.registerTenant({ tenantId, ownerUserId: userId, displayName });
        authority.getOrCreateWorkspace(tenantId);
        const profile = data.registerUser({ userId, username, displayName, password, tenantIds: [tenantId] });
        installSandboxApps(control, tenantId, options.sandboxApps ?? []);
        ensureFirstPartyInstalls(control, tenantId);
        if (options.sandboxFixtures) seedSandboxOperationsLog(data, tenantId);
        return json(response, 201, { profile, tenantId });
      }

      if (request.method === "GET" && url.pathname === "/v1/auth/session/check") {
        // Apollo browser sessions are canonical. Do not require retired SPMT donor validation.
        const browserToken = cookie(request, "spmt_token");
        const principal = browserToken && auth.isBrowserSession(browserToken)
          ? auth.authenticateAccessToken(browserToken)
          : undefined;
        if (!principal || principal.actorType !== "user") {
          return json(response, 401, { authenticated: false, cookiePresent: Boolean(browserToken), apolloValidated: false });
        }
        return json(response, 200, { authenticated: true, cookiePresent: true, apolloValidated: true, actorId: principal.actorId, tenantIds: principal.tenantIds });
      }

      if (request.method === "GET" && url.pathname === "/v1/auth/token/introspect") {
        const token = accessToken(request);
        const principal = token ? auth.authenticateAccessToken(token) : undefined;
        if (!principal) return json(response, 401, { active: false, error: "invalid_token" });
        // This is the one canonical validation result for Apollo-owned apps. Do not
        // return the token, session rows, refresh material, or password/profile data.
        return json(response, 200, {
          active: true,
          actorType: principal.actorType,
          actorId: principal.actorId,
          scopes: principal.scopes,
          tenantMode: principal.tenantMode,
          tenantIds: principal.tenantIds,
          sessionId: principal.sessionId,
        }, { "cache-control": "no-store" });
      }

      if (request.method === "POST" && url.pathname === "/v1/auth/session/bridge") return json(response, 404, { error: "not_found" });
      if (request.method === "POST" && url.pathname === "/v1/auth/session/bridge-login") {
        if (runtimeMode !== "production") return json(response, 404, { error: "not_found" });
        const body = await readBody(request);
        const raw = typeof body.bridgeJson === "string" ? body.bridgeJson.trim() : "";
        if (!raw || raw.length > 30000) return json(response, 400, { error: "invalid_bridge_json", message: "Paste the complete SPMT session bridge JSON (maximum 30 KB)." });
        try {
          const bridgePayload = JSON.parse(raw) as Record<string, unknown>;
          const bridgeToken = typeof bridgePayload.token === "string" ? bridgePayload.token.trim() : "";
          if (!bridgeToken || bridgeToken.length > 8192) return json(response, 400, { error: "missing_bridge_token", message: "The pasted JSON does not contain a valid token field." });
          // The token is validated by this authority, in-process: Apollo is
          // the identity authority now. This road used to call spmt.live's
          // /api/auth/me; that sign-in exists and works for its connected
          // clients, but the node addresses were never connected to it as
          // clients (MT, main chat 2026-12-28 ~22:13 CST), so the call went
          // unanswered. A pasted Apollo session token resolves to the very profile
          // it was issued to; the session is minted for that profile with
          // its tenants healed, as the other sign-in roads do. No profile
          // is created here.
          const principal = auth.authenticateAccessToken(bridgeToken);
          if (!principal || principal.actorType !== "user") return json(response, 401, {
            error: "spmt_token_rejected",
            message: "Apollo says this token is expired or invalid. Paste a current session bridge JSON.",
          });
          let profile: ReturnType<PlatformDataService["getProfile"]>;
          try { profile = data.getProfile(principal.actorId); }
          catch { return json(response, 401, { error: "invalid_spmt_identity", message: "Apollo validated the token but it does not map to a usable user identity." }); }
          const tenantIds = healProfileTenantIds(profile);
          const issued = auth.issueHumanSession({ userId: profile.userId, scopes: USER_SCOPES, tenantIds });
          const browser = auth.issueBrowserSession(issued.accessToken);
          return json(response, 200, {
            authenticated: true,
            spmtIdentity: { id: profile.userId, username: profile.username },
            profile,
            tenantIds,
            accessExpiresAt: issued.accessExpiresAt,
          }, { "set-cookie": [browserSessionCookie(browser.accessToken), donorSessionCookie(bridgeToken)] });
        } catch (error) {
          if (error instanceof SyntaxError) return json(response, 400, { error: "invalid_bridge_json", message: "The pasted value is not valid JSON. Paste the complete SPMT_SESSION_BRIDGE_JSON value." });
          return json(response, 503, { error: "identity_unavailable", message: "Apollo could not complete identity validation. Try again." });
        }
      }

      if (request.method === "GET" && url.pathname === "/v1/auth/spmt/start") {
        if (runtimeMode !== "production") return json(response, 404, { error: "not_found" });
        // The authorize road lives on this authority now — Apollo's own
        // /v1/oauth/authorize on the node address. The spmt.live sign-in
        // this start used to point at is real and works (MT has signed in
        // there thousands of times); what was never built is the BRIDGE
        // from these Hostless subdomains into it — the node addresses were
        // never connected as clients on the spmt.live side, so this start's
        // knock went unanswered (a 404 to an unconnected client; MT, main
        // chat 2026-12-28 ~22:13-22:14 CST). Under MT's geography ruling
        // the fixed system's roads live on the node addresses, so the
        // exchange is served here rather than bridged there, and no
        // sign-in road in the fixed system points off-system. The authority's authorize
        // endpoint answers a signed-in browser; a browser without a
        // session is sent to the shell's own sign-in surface with the
        // reason named, where every sign-in road lives.
        const sessionToken = cookie(request, "spmt_token");
        const principal = sessionToken ? auth.authenticateAccessToken(sessionToken) : undefined;
        if (!principal || principal.actorType !== "user") {
          const home = new URL("/", publicBaseUrl);
          home.searchParams.set("spmtError", "session_required");
          response.writeHead(302, { location: home.toString(), "cache-control": "no-store" });
          response.end();
          return;
        }
        const verifier = randomBytes(32).toString("base64url");
        const state = randomBytes(24).toString("base64url");
        const authorize = new URL(`${publicBaseUrl}/v1/oauth/authorize`);
        authorize.searchParams.set("client_id", SPMT_APOLLO_CLIENT_ID);
        authorize.searchParams.set("redirect_uri", `${publicBaseUrl}/v1/auth/spmt/callback`);
        authorize.searchParams.set("state", state);
        authorize.searchParams.set("code_challenge", createHash("sha256").update(verifier).digest("base64url"));
        authorize.searchParams.set("code_challenge_method", "S256");
        response.writeHead(302, { location: authorize.toString(), "cache-control": "no-store", "set-cookie": spmtPendingCookie(Buffer.from(JSON.stringify({ state, verifier })).toString("base64url")) });
        response.end();
        return;
      }

      if (request.method === "GET" && url.pathname === "/v1/auth/spmt/callback") {
        if (runtimeMode !== "production") return json(response, 404, { error: "not_found" });
        const pending = parseSpmtPending(cookie(request, SPMT_PENDING_COOKIE));
        const failed = (reason: string) => {
          const home = new URL("/", publicBaseUrl);
          home.searchParams.set("spmtError", reason);
          response.writeHead(302, { location: home.toString(), "cache-control": "no-store", "set-cookie": spmtPendingCookie("", 0) });
          response.end();
        };
        const code = url.searchParams.get("code") ?? "";
        const state = url.searchParams.get("state") ?? "";
        if (url.searchParams.get("error")) return failed("spmt_denied");
        if (!pending || !code || code.length > 512 || state.length !== pending.state.length || !timingSafeEqual(Buffer.from(state), Buffer.from(pending.state))) return failed("spmt_state_mismatch");
        try {
          // Public PKCE client: no client secret. The verifier proves this browser started the flow.
          // The exchange is served by this same authority — Apollo's own
          // OAuth token machinery (data.exchangeCode, the same call the
          // /v1/oauth/token endpoint makes), in-process. The profile comes
          // back with the exchange; no road leaves the node addresses.
          let exchanged: ReturnType<PlatformDataService["exchangeCode"]>;
          try {
            exchanged = data.exchangeCode({ code, clientId: SPMT_APOLLO_CLIENT_ID, redirectUri: `${publicBaseUrl}/v1/auth/spmt/callback`, codeVerifier: pending.verifier });
          } catch { return failed("spmt_token_rejected"); }
          const profile = exchanged.user;
          const tenantIds = healProfileTenantIds(profile);
          const issued = auth.issueHumanSession({ userId: profile.userId, scopes: USER_SCOPES, tenantIds });
          const browser = auth.issueBrowserSession(issued.accessToken);
          response.writeHead(302, {
            location: new URL("/", publicBaseUrl).toString(),
            "cache-control": "no-store",
            "set-cookie": [browserSessionCookie(browser.accessToken), donorSessionCookie(exchanged.accessToken), spmtPendingCookie("", 0)],
          });
          response.end();
          return;
        } catch {
          return failed("identity_unavailable");
        }
      }

      if (request.method === "GET" && url.pathname === "/v1/auth/linked-provider-recovery/start") {
        const provider = url.searchParams.get("provider");
        if (provider !== "discord" && provider !== "twitch") return json(response, 400, { error: "recovery_provider_invalid" });
        const username = (url.searchParams.get("username") ?? "").trim().toLowerCase().replace(/@spmt\.live$/, "");
        if (!/^[a-z0-9._-]{3,64}$/.test(username)) return json(response, 400, { error: "recovery_username_required", message: "Enter your Apollo username first." });
        const browserHost = header(request, "x-spmt-browser-host");
        const canonicalHost = new URL(publicBaseUrl).host;
        if (browserHost && browserHost.toLowerCase() !== canonicalHost.toLowerCase()) {
          const canonicalStart = new URL("/v1/auth/linked-provider-recovery/start", publicBaseUrl);
          canonicalStart.searchParams.set("provider", provider);
          canonicalStart.searchParams.set("username", username);
          response.writeHead(302, { location: canonicalStart.toString(), "cache-control": "no-store" });
          return response.end();
        }
        const client = accountProviderOAuthClient(options, provider);
        if (!client) return json(response, 503, { error: "provider_recovery_unavailable" });
        const state = randomBytes(24).toString("base64url");
        const pending = encodeLinkedProviderRecoveryCookie({ provider, state, username }, options.webhookKey);
        // Keep the provider's already-registered callback URI; OAuth state is bound to
        // this browser's HttpOnly cookie and the resulting short-lived reset ticket.
        const redirectUri = `${publicBaseUrl}/v1/onboarding/twitch/callback`;
        const authorizationUrl = provider === "twitch" ? new URL("https://id.twitch.tv/oauth2/authorize") : new URL("https://discord.com/oauth2/authorize");
        authorizationUrl.searchParams.set("client_id", client.clientId);
        authorizationUrl.searchParams.set("redirect_uri", redirectUri);
        authorizationUrl.searchParams.set("response_type", "code");
        authorizationUrl.searchParams.set("scope", provider === "twitch" ? "user:read:email" : "identify");
        authorizationUrl.searchParams.set("state", state);
        if (provider === "twitch") authorizationUrl.searchParams.set("force_verify", "true"); // donor parity, see the provider-link start above
        response.writeHead(302, {
          location: authorizationUrl.toString(),
          "cache-control": "no-store",
          "set-cookie": [setupCookie("__Host-spmt_linked_recovery", pending, 900), clearSetupCookie("__Host-spmt_linked_recovery_ticket")],
        });
        return response.end();
      }

      if (request.method === "POST" && url.pathname === "/v1/auth/linked-provider-recovery/password") {
        const ticket = cookie(request, "__Host-spmt_linked_recovery_ticket");
        if (!ticket) return json(response, 400, { error: "recovery_failed", message: "The recovery attempt is missing or expired. Start again." }, { "set-cookie": clearSetupCookie("__Host-spmt_linked_recovery_ticket") });
        try {
          const body = await readBody(request);
          const username = str(body.username, "username").trim().toLowerCase().replace(/@spmt\.live$/, "");
          const password = str(body.password, "password");
          const completed = accounts.completeLinkedProviderPasswordReset(ticket, username, password);
          const result = data.login(username, password, USER_SCOPES, healProfileTenantIds);
          if (result.profile.userId !== completed.userId) throw new Error("recovery_account_mismatch");
          const browser = auth.issueBrowserSession(result.tokens.accessToken);
          return json(response, 200, { ok: true }, {
            "set-cookie": [browserSessionCookie(browser.accessToken), clearSetupCookie("__Host-spmt_linked_recovery_ticket"), clearSetupCookie("__Host-spmt_linked_recovery")],
          });
        } catch (error) {
          const passwordMessage = error instanceof Error && error.message === "Password must be at least 12 characters"
            ? error.message
            : "The username and linked provider could not be verified, or this recovery attempt expired. Start again.";
          return json(response, 400, { error: "recovery_failed", message: passwordMessage });
        }
      }

      if (request.method === "POST" && url.pathname === "/v1/auth/browser-login") {
        const origin = header(request, "origin");
        const allowedOrigins = new Set(["https://spacemountain.live", "http://spacemountain.live", "https://www.spacemountain.live", "http://www.spacemountain.live", "https://spmt.live", "http://spmt.live", "https://www.spmt.live", "http://www.spmt.live", "https://apollo-node-1.hostless.app"]);
        if (!origin || !allowedOrigins.has(origin)) return json(response, 403, { error: "invalid_origin" });
        if (runtimeMode !== "production") return json(response, 404, { error: "not_found" });
        let body: Record<string, string>;
        try { body = await readFormBody(request); }
        catch { return json(response, 400, { error: "invalid_form" }); }
        const username = String(body.username ?? "").trim().toLowerCase().replace(/@spmt\.live$/, "");
        const password = body.password ?? "";
        if (!username || !password || username.length > 80 || password.length > 1024) {
          const target = new URL("/", origin);
          target.searchParams.set("loginError", "1");
          response.writeHead(303, { location: target.toString(), "cache-control": "no-store", "referrer-policy": "no-referrer" });
          return response.end();
        }
        try {
          const result = data.login(username, password, USER_SCOPES, healProfileTenantIds);
          const browser = auth.issueBrowserSession(result.tokens.accessToken);
          const home = process.env.SPMT_PUBLIC_URL ?? "https://apollo-node-1.hostless.app";
          response.writeHead(303, {
            location: new URL("/", home).toString(),
            "cache-control": "no-store",
            "referrer-policy": "no-referrer",
            "set-cookie": browserSessionCookie(browser.accessToken),
          });
          return response.end();
        } catch {
          const target = new URL("/", origin);
          target.searchParams.set("loginError", "1");
          response.writeHead(303, { location: target.toString(), "cache-control": "no-store", "referrer-policy": "no-referrer" });
          return response.end();
        }
      }

      if (request.method === "POST" && url.pathname === "/v1/auth/dev-door") {
        // Development entrance (MT's order, main chat 2026-12-28 ~21:11 CST):
        // one name-and-password pair that opens a full session as the owner,
        // ADDED alongside the existing authentication. Nothing existing is
        // removed, disabled, or altered in behavior; the production sign-in
        // roads stay exactly as they are. The check is server-side here on
        // the authority — no door material ships in served JS — and the
        // session it opens is a real one, minted through the same
        // issueHumanSession road the SPMT bridge sign-in uses, for the
        // owner's existing profile only (the door never creates an account).
        const origin = header(request, "origin");
        const allowedOrigins = new Set(["https://spacemountain.live", "http://spacemountain.live", "https://www.spacemountain.live", "http://www.spacemountain.live", "https://spmt.live", "http://spmt.live", "https://www.spmt.live", "http://www.spmt.live", "https://apollo-node-1.hostless.app"]);
        // The door's check is the name-and-password pair below, not the
        // Origin: an in-app browser can send an opaque ("null") Origin —
        // or none — for a form post, and the door exists to admit the
        // owner's own post. Absent/opaque origins are admitted for this
        // route only; a named foreign origin is still refused.
        if (origin && origin !== "null" && !allowedOrigins.has(origin)) return json(response, 403, { error: "invalid_origin" });
        if (runtimeMode !== "production") return json(response, 404, { error: "not_found" });
        let body: Record<string, string>;
        try { body = await readFormBody(request); }
        catch { return json(response, 400, { error: "invalid_form" }); }
        const fail = () => {
          const target = new URL("/", origin && origin !== "null" ? origin : (process.env.SPMT_PUBLIC_URL ?? "https://apollo-node-1.hostless.app"));
          target.searchParams.set("devDoorError", "1");
          response.writeHead(303, { location: target.toString(), "cache-control": "no-store", "referrer-policy": "no-referrer" });
          return response.end();
        };
        const name = String(body.name ?? "");
        const password = body.password ?? "";
        if (!name || !password || name.length > 80 || password.length > 1024) return fail();
        const matches = (given: string, expected: string) => {
          const a = Buffer.from(given);
          const b = Buffer.from(expected);
          return a.length === b.length && timingSafeEqual(a, b);
        };
        if (!matches(name.trim().toLowerCase(), DEV_DOOR_NAME.toLowerCase()) || !matches(password, DEV_DOOR_PASSWORD)) return fail();
        const profile = data.getProfileByUsername("mtman1987");
        if (!profile) return fail();
        const tenantIds = healProfileTenantIds(profile);
        const issued = auth.issueHumanSession({ userId: profile.userId, scopes: USER_SCOPES, tenantIds });
        const browser = auth.issueBrowserSession(issued.accessToken);
        const home = process.env.SPMT_PUBLIC_URL ?? "https://apollo-node-1.hostless.app";
        response.writeHead(303, {
          location: new URL("/", home).toString(),
          "cache-control": "no-store",
          "referrer-policy": "no-referrer",
          "set-cookie": browserSessionCookie(browser.accessToken),
        });
        return response.end();
      }

      if (request.method === "POST" && url.pathname === "/v1/auth/login") {
        const body = await readBody(request);
        const username = str(body.username, "username").trim().toLowerCase().replace(/@spmt\.live$/, "");
        const password = str(body.password, "password");

        // Apollo-owned credentials are the primary sign-in path. The browser receives
        // the same existing HttpOnly Apollo session cookie used by every app; no
        // manually copied token, new secret, or provider key is required.
        if (runtimeMode === "production") {
          try {
            const result = data.login(username, password, USER_SCOPES, healProfileTenantIds);
            const browser = auth.issueBrowserSession(result.tokens.accessToken);
            return json(response, 200, result, { "set-cookie": browserSessionCookie(browser.accessToken) });
          } catch {
            // Apollo is the sole production identity authority. Do not fall back
            // to the retired SPMT/Fly donor login when local credentials fail.
            return json(response, 401, { error: "invalid_credentials", message: "This Apollo account does not have a valid local password yet." });
          }
        }

        const inspection = accounts.inspectSignIn(username);
        if (inspection.state === "setup-required") {
          return json(response, 409, { error: "setup_required", flow: "first-time-setup", next: "spacemountain-invite", optionsUrl: "/v1/auth/setup-options", tenantId: inspection.tenantId });
        }
        try {
          const ownerUsername = options.sandboxOwnerUsername?.trim().toLowerCase();
          const isSandboxOwner = runtimeMode === "sandbox" && Boolean(ownerUsername) && username === ownerUsername;
          const result = data.login(username, password, isSandboxOwner ? [...USER_SCOPES, ...SANDBOX_OWNER_SCOPES] : USER_SCOPES, healProfileTenantIds);
          const browser = auth.issueBrowserSession(result.tokens.accessToken);
          return json(response, 200, result, { "set-cookie": browserSessionCookie(browser.accessToken) });
        } catch { return json(response, 401, { error: "invalid_credentials" }); }
      }

      if (request.method === "POST" && url.pathname === "/v1/auth/logout") {
        const browserToken = cookie(request, "spmt_token");
        if (browserToken) auth.revokeBrowserSession(browserToken);
        return json(response, 200, { ok: true }, { "set-cookie": clearCookie("spmt_token") });
      }

      if (request.method === "POST" && url.pathname === "/v1/auth/refresh") {
        const body = await readBody(request);
        try {
          const result = auth.rotateHumanRefresh(str(body.refreshToken, "refreshToken"));
          return json(response, 200, result, { "set-cookie": sessionCookie(result.accessToken) });
        } catch { return json(response, 401, { error: "invalid_refresh" }); }
      }

      if (request.method === "POST" && url.pathname === "/v1/auth/service-token") {
        const body = await readBody(request);
        if (typeof body.serviceId !== "string" || typeof body.credential !== "string") return json(response, 400, { error: "invalid_request" });
        try { return json(response, 200, auth.issueServiceAccess(body.serviceId, body.credential)); }
        catch { return json(response, 401, { error: "invalid_credentials" }); }
      }

      if (request.method === "GET" && url.pathname === "/v1/oauth/authorize") {
        const session = accessToken(request);
        if (!session) return json(response, 401, { error: "login_required" });
        const clientId = url.searchParams.get("client_id") ?? "";
        const redirectUri = url.searchParams.get("redirect_uri") ?? "";
        const state = url.searchParams.get("state") ?? "";
        if (!state || state.length > 500) return json(response, 400, { error: "invalid_state" });
        const challenge = url.searchParams.get("code_challenge") ?? undefined;
        const method = url.searchParams.get("code_challenge_method");
        if (challenge && method !== "S256") return json(response, 400, { error: "unsupported_code_challenge_method" });
        const scopes = (url.searchParams.get("scope") ?? "").split(/\s+/).filter(Boolean);
        try {
          const grant = data.authorize({ sessionAccessToken: session, clientId, redirectUri, ...(scopes.length ? { scopes } : {}), ...(challenge ? { codeChallenge: challenge } : {}) });
          const callback = new URL(redirectUri);
          callback.searchParams.set("code", grant.code);
          callback.searchParams.set("state", state);
          response.writeHead(302, { location: callback.toString(), "cache-control": "no-store" });
          return response.end();
        } catch (error) { return json(response, 400, { error: "invalid_request", message: error instanceof Error ? error.message : "OAuth authorization failed" }); }
      }

      if (request.method === "POST" && url.pathname === "/v1/oauth/token") {
        const body = await readBody(request);
        if (body.grant_type !== "authorization_code") return json(response, 400, { error: "unsupported_grant_type" });
        try {
          const result = data.exchangeCode({ code: str(body.code, "code"), clientId: str(body.client_id, "client_id"), redirectUri: str(body.redirect_uri, "redirect_uri"), ...(typeof body.client_secret === "string" ? { clientSecret: body.client_secret } : {}), ...(typeof body.code_verifier === "string" ? { codeVerifier: body.code_verifier } : {}) });
          return json(response, 200, { access_token: result.accessToken, refresh_token: result.refreshToken, expires_at: result.accessExpiresAt, user: result.user });
        } catch (error) { return json(response, 400, { error: "invalid_grant", message: error instanceof Error ? error.message : "Token exchange failed" }); }
      }

      if (request.method === "GET" && url.pathname === "/v1/oauth/userinfo") {
        const token = accessToken(request);
        if (!token) return json(response, 401, { error: "unauthorized" });
        try { return json(response, 200, data.userinfo(token)); }
        catch { return json(response, 401, { error: "unauthorized" }); }
      }

      if (request.method === "GET" && url.pathname === "/v1/commlink/live") {
        const token = accessToken(request), tenantId = header(request, "x-spmt-tenant");
        if (!token || !tenantId) return json(response, 401, { error: "unauthorized" });
        try {
          auth.authorize(token, "commlink:read", tenantId);
          const provider = url.searchParams.get("provider") ?? undefined;
          if (provider && !["twitch", "discord", "kick", "youtube", "social-stream", "tiktok"].includes(provider)) return json(response, 400, { error: "invalid_provider" });
          const limitValue = url.searchParams.get("limit");
          const limit = limitValue === null ? undefined : Number(limitValue);
          return json(response, 200, commlinkLiveChat.list({ tenantId, ...(provider ? { provider: provider as ChatProviderV1 | "social-stream" | "tiktok" } : {}), ...(url.searchParams.get("channelId") ? { channelId: url.searchParams.get("channelId")! } : {}), ...(url.searchParams.get("messageId") ? { messageId: url.searchParams.get("messageId")! } : {}), ...(url.searchParams.get("search") ? { search: url.searchParams.get("search")! } : {}), ...(limit === undefined ? {} : { limit }) }));
        } catch (error) {
          if (error instanceof Error && /limit|channelId|messageId|provider/.test(error.message)) return json(response, 400, { error: "invalid_query", message: error.message });
          return json(response, 403, { error: "forbidden" });
        }
      }

      if(["GET","POST"].includes(request.method??"")&&url.pathname==="/v1/commlink/live/tiktok"){
        const token=accessToken(request),tenantId=header(request,"x-spmt-tenant");if(!token||!tenantId)return json(response,401,{error:"unauthorized"});
        try{const principal=auth.authorize(token,"commlink:live:write",tenantId);if(principal.actorType!=="service"||principal.actorId!=="chat-gateway")return json(response,403,{error:"chat_gateway_required"});
          const installed=control.listInstalls(tenantId),enabled=control.getTenant(tenantId).status==="active"&&["chat-gateway","streamweaver"].every(app=>installed.some(i=>i.appId===app&&i.enabled));if(request.method==="GET")return json(response,200,{enabled});if(!enabled)return json(response,403,{error:"app_not_installed"});
          const record=normalizeTikTokLiveEvent(await readBody(request) as unknown as import("@spmt/contracts").CommlinkTikTokEventV1);if(record.tenantId!==tenantId)return json(response,403,{error:"tenant_mismatch"});
          const result=commlinkLiveChat.ingestMirror(record,"message");operatorApi.publish(tenantId);return json(response,200,result);
        }catch(error){return json(response,error instanceof AuthDeniedError?403:400,{error:"invalid_tiktok_event",message:error instanceof Error?error.message:"TikTok event rejected"});}
      }
      if(request.method==="POST"&&url.pathname==="/v1/commlink/live/mutations"){
        const token=accessToken(request),tenantId=header(request,"x-spmt-tenant");if(!token||!tenantId)return json(response,401,{error:"unauthorized"});
        try{const principal=auth.authorize(token,"commlink:live:write",tenantId);if(principal.actorType!=="service"||principal.actorId!=="chat-gateway")return json(response,403,{error:"chat_gateway_required"});
          if(control.getTenant(tenantId).status!=="active"||!control.listInstalls(tenantId).some(i=>i.appId==="chat-gateway"&&i.enabled))return json(response,403,{error:"app_not_installed"});
          const value=normalizeCommlinkProviderMutation(await readBody(request) as unknown as CommlinkProviderMutationV1);if(value.tenantId!==tenantId)return json(response,403,{error:"tenant_mismatch"});
          const result=commlinkLiveChat.mutate(value);if(result.record){const r=result.record,id=createHash("sha256").update(JSON.stringify([r.provider,r.connectionId,r.channelId,r.messageId])).digest("hex");commlinkOperator.reviseMessage(tenantId,{...r,id},r.rich?.deleted===true);operatorApi.publish(tenantId);}
          return json(response,200,result);
        }catch(error){return json(response,error instanceof AuthDeniedError?403:400,{error:"invalid_chat_mutation",message:error instanceof Error?error.message:"Chat correction failed"});}
      }

      if (request.method === "POST" && url.pathname === "/v1/commlink/live") {
        const token = accessToken(request), tenantId = header(request, "x-spmt-tenant");
        if (!token || !tenantId) return json(response, 401, { error: "unauthorized" });
        let replayMessage:NormalizedChatMessageV1|undefined;
        try {
          const principal = auth.authorize(token, "commlink:live:write", tenantId);
          if (principal.actorType !== "service" || principal.actorId !== "chat-gateway") return json(response, 403, { error: "chat_gateway_required" });
          control.getApp(principal.actorId);
          if (!control.listInstalls(tenantId).some((install) => install.appId === principal.actorId && install.enabled)) return json(response, 403, { error: "app_not_installed" });
          const body = await readBody(request);
          const message = assertNormalizedChatMessageV1(body as unknown as NormalizedChatMessageV1);
          if (message.tenantId !== tenantId) return json(response, 403, { error: "tenant_mismatch" });
          replayMessage=message;const ingested=commlinkLiveChat.ingest(message),record=ingested.record;
          // Metadata references the one Commlink history. Retried ingestion repairs a failed event publication.
          authority.publishEvent({tenantId,sourceAppId:"chat-gateway",type:"spmt.chat.message.received.v1",idempotencyKey:`chat-received:${createHash("sha256").update(JSON.stringify([record.provider,record.connectionId,record.channelId,record.messageId])).digest("hex")}`,payload:{schemaVersion:1,provider:record.provider,connectionId:record.connectionId,channelId:record.channelId,...(record.guildId?{guildId:record.guildId}:{}),messageId:record.messageId,occurredAt:record.occurredAt,actor:{providerUserId:record.providerUserId,username:record.username,...(record.displayName?{displayName:record.displayName}:{}),isBot:record.isBot,roles:record.roles},...(message.supportEvent?{supportEvent:message.supportEvent}:{})}});
          return json(response, 201, ingested);
        } catch (error) {
          if (error instanceof AuthDeniedError) return json(response, 403, { error: "forbidden" });
          commlinkOperator.recordFailure(tenantId,"Chat message was rejected during ingestion",replayMessage);
          if (error instanceof Error && /chat|message|actor|version|invalid/i.test(error.message)) return json(response, 400, { error: "invalid_message", message: error.message });
          return json(response, 403, { error: "forbidden" });
        }
      }

      if (request.method === "POST" && url.pathname === "/v1/provider-grants") {
        const token = accessToken(request), tenantId = header(request, "x-spmt-tenant");
        if (!token || !tenantId) return json(response, 401, { error: "unauthorized" });
        if (!providerGrants) return json(response, 503, { error: "provider_grants_unavailable" });
        try {
          const principal = auth.authorize(token, "providers:grant", tenantId);
          if (principal.actorType !== "service") return json(response, 403, { error: "service_required" });
          control.getApp(principal.actorId);
          if (!control.listInstalls(tenantId).some((install) => install.appId === principal.actorId && install.enabled)) return json(response, 403, { error: "app_not_installed" });
          const body = await readBody(request);
          const grant = await providerGrants.issue({ schemaVersion: 1, tenantId, requesterAppId: principal.actorId, provider: str(body.provider, "provider") as "discord" | "twitch" | "kick" | "youtube" | "xbox" | "github" | "livekit", providerUserId: str(body.providerUserId, "providerUserId"), capabilityId: str(body.capabilityId, "capabilityId"), requiredScopes: stringValues(body.requiredScopes, "requiredScopes"), ...(body.ttlSeconds === undefined ? {} : { ttlSeconds: safeInteger(body.ttlSeconds, "ttlSeconds") }) });
          authority.audit({ tenantId, actorType: "service", actorId: principal.actorId, action: "provider-grants.issue", target: `provider:${grant.provider}:${grant.providerUserId}:${grant.capabilityId}`, outcome: "accepted" });
          return json(response, 201, grant);
        } catch (error) {
          if (error instanceof ProviderGrantError) return json(response, error.code === "unavailable" ? 503 : error.code === "denied" ? 403 : 400, { error: error.code, message: error.message });
          return json(response, 403, { error: "forbidden" });
        }
      }

      // The Lounge keeper's start-time fetch of the stored Restream login
      // triple (owner design, MT 2026-12-26). Guarded exactly like the
      // grants route above, and additionally pinned to the restream-control
      // service principal: it is the only caller, because the record's
      // second sealed value (the authenticator secret) leaves the store
      // through SqliteProviderCredentialAuthority.resolveLoginSecrets and
      // this endpoint only. Values are never logged and never included in
      // an error; the audit entry names the target, never the values.
      if (request.method === "POST" && url.pathname === "/v1/provider-grants/keeper-login") {
        const token = accessToken(request), tenantId = header(request, "x-spmt-tenant");
        if (!token || !tenantId) return json(response, 401, { error: "unauthorized" });
        if (!providerCredentials) return json(response, 503, { error: "provider_grants_unavailable" });
        try {
          const principal = auth.authorize(token, "providers:grant", tenantId);
          if (principal.actorType !== "service") return json(response, 403, { error: "service_required" });
          control.getApp(principal.actorId);
          if (!control.listInstalls(tenantId).some((install) => install.appId === principal.actorId && install.enabled)) return json(response, 403, { error: "app_not_installed" });
          if (principal.actorId !== "restream-control") return json(response, 403, { error: "app_not_authorized" });
          const body = await readBody(request);
          const providerUserId = str(body.providerUserId, "providerUserId").trim();
          const projection = providerCredentials.get(tenantId, "restream", providerUserId);
          if (!projection || projection.state !== "ready") return json(response, 409, { error: "credential_unavailable" });
          // resolve() owns the store's state and expiry semantics; the
          // password comes back through it, exactly as a grant carries it.
          const credential = await providerCredentials.resolve({ tenantId, provider: "restream", providerUserId });
          if (!credential) return json(response, 409, { error: "credential_unavailable" });
          const secrets = providerCredentials.resolveLoginSecrets({ tenantId, provider: "restream", providerUserId });
          if (!secrets || secrets.accessToken !== credential.accessToken) return json(response, 503, { error: "unavailable" });
          authority.audit({ tenantId, actorType: "service", actorId: principal.actorId, action: "provider-grants.keeper-login", target: `provider:restream:${projection.providerUserId}:restream-login`, outcome: "accepted" });
          return json(response, 200, { email: projection.providerUserId, password: credential.accessToken, totpSecret: secrets.refreshToken ?? null });
        } catch (error) {
          if (error instanceof ProviderGrantError) return json(response, error.code === "unavailable" ? 503 : error.code === "denied" ? 403 : 400, { error: error.code, message: error.message });
          return json(response, 403, { error: "forbidden" });
        }
      }

      if (request.method === "POST" && url.pathname === "/v1/provider-grants/recover") {
        const token = accessToken(request), tenantId = header(request, "x-spmt-tenant");
        if (!token || !tenantId) return json(response, 401, { error: "unauthorized" });
        if (!providerCredentials) return json(response, 503, { error: "provider_refresh_unavailable" });
        try {
          const principal = auth.authorize(token, "providers:grant", tenantId);
          if (principal.actorType !== "service") return json(response, 403, { error: "service_required" });
          control.getApp(principal.actorId);
          if (!control.listInstalls(tenantId).some((install) => install.appId === principal.actorId && install.enabled)) return json(response, 403, { error: "app_not_installed" });
          const body = await readBody(request);
          const provider = str(body.provider, "provider") as "discord" | "twitch" | "kick" | "youtube" | "xbox" | "github" | "livekit";
          const providerUserId = str(body.providerUserId, "providerUserId");
          const result = await providerCredentials.recover({ tenantId, provider, providerUserId, reason: str(body.reason, "reason") });
          authority.audit({ tenantId, actorType: "service", actorId: principal.actorId, action: "provider-grants.recover", target: `provider:${provider}:${providerUserId}`, outcome: result.status === "ready" ? "accepted" : "denied" });
          return json(response, result.status === "unavailable" ? 503 : 200, result);
        } catch (error) {
          if (error instanceof ProviderGrantError) return json(response, error.code === "unavailable" ? 503 : error.code === "denied" ? 403 : 400, { error: error.code, message: error.message });
          return json(response, 403, { error: "forbidden" });
        }
      }

      // Browser has no usable Apollo session but holds the SPMT donor cookie: rebuild the
      // Apollo browser session from it so returning visitors land signed in.
      let resumedToken: string | undefined;
      const existingBrowserToken = cookie(request, "spmt_token");
      const existingPrincipal = existingBrowserToken ? auth.authenticateAccessToken(existingBrowserToken) : undefined;
      // A token can still validate after recovery while its old profile ID no
      // longer exists. Revalidate the donor identity and select an EXISTING
      // profile; never create an empty replacement workspace for this repair.
      const missingProfile = url.pathname === "/v1/session" && existingPrincipal?.actorType === "user" && (() => {
        try { data.getProfile(existingPrincipal.actorId); return false; }
        catch (error) { if (error instanceof PlatformDataError) return true; throw error; }
      })();
      if (request.method === "GET" && url.pathname === "/v1/session" && runtimeMode === "production" && !request.headers.authorization && (!existingPrincipal || missingProfile)) {
        resumedToken = await resumeDonorSession(request, !missingProfile);
        if (resumedToken) response.setHeader("set-cookie", browserSessionCookie(resumedToken));
      }

      const body = request.method === "GET" || request.method === "HEAD" ? undefined : await readBody(request);
      const headers = Object.fromEntries(Object.entries(request.headers).map(([key, value]) => [key, Array.isArray(value) ? value.join(",") : value]));
      if (!headers.authorization) {
        const cookieToken = resumedToken ?? cookie(request, "spmt_token");
        if (cookieToken) headers.authorization = `Bearer ${cookieToken}`;
      }
      const result = api.handle({ method: request.method ?? "GET", path, headers, ...(body === undefined ? {} : { body }) });
      return json(response, result.status, result.body ?? null);
    } catch (error) {
      const invalid = error instanceof SyntaxError || error instanceof PlatformDataError || error instanceof AccountSetupError || (error instanceof Error && /body too large|JSON object required|required/.test(error.message));
      return json(response, invalid ? 400 : 500, { error: invalid ? "invalid_request" : "internal", message: error instanceof Error ? error.message : "unknown" });
    }
  });

  // Turso write-back: on Hostless the local SQLite file is ephemeral
  // (/tmp), so identity/session state is mirrored to Turso and the boot
  // hydrate restores it after a restart. Rebuilt 2026-12-29 (Slice 21):
  // the mirror is change-driven — a driver polls the local dirty table
  // (local reads only) and drains when change markers exist, so an idle
  // service makes no remote call at all; the old flat 60-second timer,
  // which asked Turso "anything new?" over 100k times a day and whose
  // in-memory backoff every restart forgot, is gone. One final drain is
  // attempted at shutdown, as before.
  let tursoSyncDriver: TursoSyncDriver | undefined;
  let tursoSyncInFlight = false;
  const applyTursoSyncReport = (report: TursoSyncReport) => {
    tursoSyncReport = report;
    if (report.enabled) {
      const syncHealth = describeTursoSyncHealth(report);
      health.setDependency("turso-sync", syncHealth.state, syncHealth.detail.slice(0, 200));
    } else {
      health.setDependency("turso-sync", "degraded", report.reason ?? "turso credentials not configured");
    }
  };
  const runTursoSync = async () => {
    if (tursoSyncInFlight) return;
    tursoSyncInFlight = true;
    try {
      applyTursoSyncReport(await syncSpmtToTurso({ databasePath: options.databasePath, fetchImpl }));
    } catch (error) {
      const message = error instanceof Error ? error.message : "turso sync failed";
      health.setDependency("turso-sync", "unavailable", message.slice(0, 200));
      console.error("[spmt] turso sync failed:", message);
    } finally {
      tursoSyncInFlight = false;
    }
  };
  const startTursoSync = () => {
    if (runtimeMode !== "production" || tursoSyncDriver) return;
    tursoSyncDriver = createTursoSyncDriver({
      databasePath: options.databasePath,
      fetchImpl,
      onReport: (report) => {
        try {
          applyTursoSyncReport(report);
        } catch (error) {
          const message = error instanceof Error ? error.message : "turso sync failed";
          health.setDependency("turso-sync", "unavailable", message.slice(0, 200));
          console.error("[spmt] turso sync failed:", message);
        }
      },
    });
    tursoSyncDriver.start();
  };


  // Owner sandbox tenant (2026-12-21 DM embed): every Node 2 lane defaults
  // to tenant "spacemountainlive" (DM sweep, Nebula, DSH), but that tenant
  // was never provisioned in the authority DB — identity resolve 404'd and
  // assistant invoke threw "Tenant spacemountainlive does not exist", so
  // MT's DM never got an embed. Ensure it after Turso hydrate (so a real
  // restored MT profile is adopted, never shadowed): tenant owned by MT's
  // SPMT user, his Discord identity linked to that user, first-party apps
  // installed. Idempotent; a Discord link owned by someone else is never
  // stolen. Production only, and failure degrades loudly instead of
  // taking Node 1 down.
  const ensureOwnerSandboxTenant = () => {
    if (runtimeMode !== "production") return;
    const tenantId = "spacemountainlive";
    const ownerDiscordId = "767875979561009173";
    try {
      const tenant = store.getTenant(tenantId);
      const link = store.getProviderLink("discord", ownerDiscordId);
      const activeLink = link && !link.revokedAt ? link : undefined;
      const usernameProfile = data.getProfileByUsername("mtman1987");
      // Canonical owner username wins over a stale provider mapping
      // (same doctrine as resolveDonorWorkspace); an existing tenant's
      // owner is never reassigned.
      const ownerUserId = tenant?.ownerUserId
        ?? usernameProfile?.userId
        ?? (activeLink && platformStore.getUserProfile(activeLink.userId) ? activeLink.userId : undefined)
        ?? "usr_owner_mtman1987";
      authority.ensureUser(ownerUserId);
      let profile = platformStore.getUserProfile(ownerUserId);
      if (!profile) {
        // No credential is created here: password login stays closed until
        // the owner sets a password through linked-provider recovery, and
        // that recovery write is the one the durable store adopts. The
        // earlier random-password placeholder became the durable record
        // and locked the owner out (Slice 21, 2026-12-29).
        try {
          profile = data.registerProfileOnly({ userId: ownerUserId, username: "mtman1987", displayName: "MT", tenantIds: [tenantId] });
        } catch {
          profile = data.registerProfileOnly({ userId: ownerUserId, username: "mtman1987-sandbox", displayName: "MT", tenantIds: [tenantId] });
        }
      }
      const createdTenant = !tenant;
      if (!tenant) control.registerTenant({ tenantId, ownerUserId, displayName: "SpaceMountainLive" });
      authority.getOrCreateWorkspace(tenantId);
      ensureFirstPartyInstalls(control, tenantId);
      if (!profile.tenantIds.includes(tenantId)) {
        platformStore.putUserProfile({ ...profile, tenantIds: [...profile.tenantIds, tenantId].sort(), updatedAt: new Date().toISOString() });
      }
      let linked = false;
      if (!activeLink) {
        authority.linkProvider(ownerUserId, "discord", ownerDiscordId);
        linked = true;
      } else if (activeLink.userId !== ownerUserId) {
        console.warn(`[spmt-service] owner sandbox tenant ready tenant=${tenantId} owner=${ownerUserId} createdTenant=${createdTenant}; Discord identity already linked to a different user, left untouched.`);
        return;
      }
      console.info(`[spmt-service] owner sandbox tenant ready tenant=${tenantId} owner=${ownerUserId} createdTenant=${createdTenant} discordLinked=${linked}`);
    } catch (error) {
      console.error("[spmt-service] owner sandbox tenant ensure failed:", error instanceof Error ? error.message : "unknown error");
    }
  };

  return {
    speechPresence, store, platformStore, mediaAssets, setupStore, commlinkLiveChat, authority, auth, control, billing, data, accounts, executionJobs, stellarPrivacy, operations, outbox, providerCredentials, server,
    registerOAuthClient(input: Parameters<PlatformDataService["registerOAuthClient"]>[0]): ReturnType<PlatformDataService["registerOAuthClient"]> { return data.registerOAuthClient(input); },
    runOutboxOnce() { return outbox.runOnce(); },
    runStellarPrivacySweep() { return stellarPrivacy.sweep(store.listTenants().map((tenant) => tenant.id)); },
    getTursoHydrateReport() { return tursoHydrateReport; },
    getTursoSyncReport() { return tursoSyncReport; },
    async listen(port = options.port ?? 3000, host = options.host ?? "0.0.0.0") {
      try {
        tursoHydrateReport = await hydrateSpmtFromTurso({
          authority: store as unknown as Parameters<typeof hydrateSpmtFromTurso>[0]["authority"],
          platform: platformStore as unknown as Parameters<typeof hydrateSpmtFromTurso>[0]["platform"],
          databasePath: options.databasePath,
          fetchImpl,
        });
        if (tursoHydrateReport.enabled) {
          const summary = Object.entries(tursoHydrateReport.tables).map(([name, stats]) => `${name}:${stats.inserted}/${stats.remote}`).join(",") || "no-matching-tables";
          health.setDependency("turso-hydrate", "ready", `hydrated in ${tursoHydrateReport.durationMs}ms (${summary})`);
        } else {
          health.setDependency("turso-hydrate", "degraded", tursoHydrateReport.reason ?? "turso credentials not configured");
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : "turso hydrate failed";
        health.setDependency("turso-hydrate", "unavailable", message.slice(0, 200));
        console.error("[spmt] turso hydrate failed:", message);
      }
      ensureOwnerSandboxTenant();
      return new Promise<void>((done, reject) => {
        server.once("error", reject);
        server.listen(port, host, () => {
          server.off("error", reject);
          startTursoSync();
          if (runtimeMode === "production") botPresence.start();
          done();
        });
      });
    },
    async close() {
      clearInterval(operatorTimer); clearInterval(mediaSweepTimer); clearInterval(stellarCapabilityTimer); clearInterval(stellarPrivacyTimer);
      if (tursoSyncDriver) { const driver = tursoSyncDriver; tursoSyncDriver = undefined; await driver.stop(); }
      await botPresence.stop();
      // Final write-back before the stores close, so a deploy or restart
      // does not lose the last interval of sign-ins and session changes.
      if (runtimeMode === "production") {
        try { await Promise.race([runTursoSync(), new Promise<void>((resolve) => { const timer = setTimeout(resolve, 5_000); timer.unref(); })]); } catch { /* best effort */ }
      }
      return new Promise<void>((done, reject) => server.close((error) => { providerCredentials?.close(); assistantStore.close(); publicMemory.close(); youtubeOAuth.close(); twitchBots.close(); publicPersonas.close(); socialStreamStore.close(); commlinkOperator.close(); commlinkLiveChat.close(); setupStore.close(); mediaAssets.close(); platformStore.close(); store.close(); error ? reject(error) : done(); })); },
  };
}

export function validateSandboxServiceEnvironment(environment: NodeJS.ProcessEnv) {
  if (environment.SPMT_RUNTIME_MODE !== "sandbox") throw new Error("SPMT_RUNTIME_MODE=sandbox is required");
  if (environment.SPMT_OUTBOUND_MODE !== "disabled") throw new Error("SPMT_OUTBOUND_MODE=disabled is required");
  if (!environment.SPMT_SANDBOX_ID || !/^[a-z0-9-]{3,80}$/.test(environment.SPMT_SANDBOX_ID)) throw new Error("SPMT_SANDBOX_ID must be a lowercase sandbox namespace");
  const forbidden = ["SPMT_PROVIDER_CREDENTIAL_KEY", "TWITCH_CLIENT_ID", "TWITCH_CLIENT_SECRET", "TWITCH_BOT_OAUTH_TOKEN", "DISCORD_CLIENT_ID", "DISCORD_BOT_TOKEN", "DISCORD_CLIENT_SECRET", "KICK_CLIENT_ID", "KICK_CLIENT_SECRET", "LIVEKIT_API_KEY", "LIVEKIT_API_SECRET", "FIREBASE_PRIVATE_KEY", "FIREBASE_CLIENT_EMAIL", "FIREBASE_PROJECT_ID", "NEXT_PUBLIC_YOUTUBE_INNERTUBE_API_KEY", "YOUTUBE_API_KEY", "FLY_API_TOKEN", "SPRITES_TOKEN"].filter((name) => Boolean(environment[name]));
  if (forbidden.length) throw new Error(`Sandbox SPMT rejects provider or infrastructure credentials: ${forbidden.join(", ")}`);
  const databasePath = environment.DATABASE_PATH;
  if (!databasePath || !isAbsolute(databasePath) || !basename(databasePath).toLowerCase().includes("sandbox")) throw new Error("DATABASE_PATH must be an absolute sandbox-named SQLite path");
  const publicBaseUrl = requireSandboxPublicUrl(environment.SPMT_PUBLIC_URL);
  const host = environment.SPMT_HOST ?? "127.0.0.1";
  if (!["127.0.0.1", "localhost", "::1"].includes(host)) throw new Error("Sandbox SPMT must bind only to loopback through SPMT_HOST");
  if (!["0", "1"].includes(environment.SPMT_SANDBOX_FIXTURES ?? "")) throw new Error("SPMT_SANDBOX_FIXTURES must be 0 or 1");
  const sandboxOwnerUsername = environment.SPMT_SANDBOX_OWNER_USERNAME?.trim().toLowerCase();
  if (sandboxOwnerUsername && !/^[a-z0-9][a-z0-9._-]{2,79}$/.test(sandboxOwnerUsername)) throw new Error("SPMT_SANDBOX_OWNER_USERNAME is invalid");
  const sandboxApps = parseSandboxApps(environment.SPMT_SANDBOX_APPS);
  return { databasePath, publicBaseUrl, host, sandboxApps, ...(sandboxOwnerUsername ? { sandboxOwnerUsername } : {}) };
}

function parseSandboxApps(source: string | undefined): AppCatalogRegistrationV1[] {
  if (!source) return [];
  let value: unknown;
  try { value = JSON.parse(source); } catch { throw new Error("SPMT_SANDBOX_APPS must be valid JSON"); }
  if (!Array.isArray(value) || value.length > 50) throw new Error("SPMT_SANDBOX_APPS must be an array of at most 50 app manifests");
  return value.map((entry, index) => {
    try { return assertAppCatalogRegistrationV1(entry); }
    catch (error) { throw new Error(`SPMT_SANDBOX_APPS[${index}] is invalid: ${error instanceof Error ? error.message : "invalid manifest"}`); }
  });
}

// First-party apps every fresh tenant starts with. Commlink/chat-gateway are
// shared services: they install only when present in the catalog, and stay
// hidden from Shipyard either way. Restream-control is the Lounge keeper's
// house service: it is registered in the production catalog above, installs
// the same way, and its one route additionally pins the caller to the
// restream-control service identity.
const FIRST_PARTY_APP_IDS = ["streamweaver", "nebula-arcade", "discord-stream-hub", "hearmeout", "stellar-core", "commlink", "chat-gateway", "restream-control"] as const;
function ensureFirstPartyInstalls(control: ControlService, tenantId: string) {
  control.ensureAppInstalls(tenantId, FIRST_PARTY_APP_IDS);
}

function seedSandboxApps(control: ControlService, tenants: Array<{ id: string }>, manifests: AppCatalogRegistrationV1[]) {
  manifests.forEach((manifest) => registerFixture(control, manifest));
  tenants.forEach((tenant) => installSandboxApps(control, tenant.id, manifests));
}

function installSandboxApps(control: ControlService, tenantId: string, manifests: AppCatalogRegistrationV1[]) {
  manifests.filter((manifest) => manifest.status === "active").forEach((manifest) => control.installApp(tenantId, manifest.appId, manifest.allowedScopes));
  for (const app of manifests.filter(item=>item.appId==="streamweaver"&&item.status==="active")) for (const manifest of streamWeaverWidgetManifests(new URL(app.launchUrl).origin)) control.registerOverlayWidget({tenantId,manifest});
}

function seedSandboxFixtures(control: ControlService, data: PlatformDataService, publicBaseUrl: string) {
  registerFixture(control, {
    appId: "spacemountain",
    name: "SpaceMountain",
    description: "The Green command bridge for SPMT identity, Shipyard, Commlink, workspace, and Stellar Core surfaces.",
    version: "0.1.0-sandbox",
    launchUrl: new URL("/", publicBaseUrl).toString(),
    allowedScopes: ["workspace:read", "xp:read", "apps:read", "apps:install", "entitlements:read", "usage:read", "events:read", "commlink:read", "notifications:read", "assistants:read", "assistants:invoke", "stellar:context:read", "stellar:capabilities:read", "operations:logs:read", "operations:logs:write", "operations:coder:read", "operations:coder:invoke"],
    surfaces: ["shell", "standalone"],
    status: "active",
  });
  registerFixture(control, {
    appId: "orbit-beacon",
    name: "Orbit Beacon",
    description: "An inert registry fixture proving that an approved app appears and launches without a hardcoded SpaceMountain tile.",
    version: "1.0.0-sandbox",
    launchUrl: new URL("/sandbox/beacon", publicBaseUrl).toString(),
    allowedScopes: [],
    surfaces: ["standalone"],
    status: "active",
  });
  const capability = data.listStellarCapabilities().find((item) => item.id === "sandbox.registry.inspect");
  if (!capability) data.upsertStellarCapability({ id: "sandbox.registry.inspect", sourceAppId: "spmt", title: "Inspect the sandbox app registry", description: "Read the isolated Green registry and verify dynamic SpaceMountain discovery without provider access.", requiredScopes: ["apps:read"], availability: "available" });
  const communityAssistant = data.listStellarCapabilities().find((item) => item.id === "spmt.community-assistant");
  if (!communityAssistant) data.upsertStellarCapability({ id: "spmt.community-assistant", sourceAppId: "spmt", title: "Stella Community Assistant", description: "Invoke the app-neutral SPMT Community Assistant through the public developer contracts.", requiredScopes: ["assistants:invoke"], availability: "unavailable", unavailableReason: "The isolated Green sandbox has no Stellar Core inference provider or worker connected." });
  const operationsLogs = data.listStellarCapabilities().find((item) => item.id === "spmt.operations.logs");
  if (!operationsLogs) data.upsertStellarCapability({ id: "spmt.operations.logs", sourceAppId: "spmt", title: "Consolidated operations evidence", description: "Read redacted, tenant-scoped app and Rotator operational records through the public developer contracts.", requiredScopes: ["operations:logs:read"], availability: "available" });
  const operationsCoder = data.listStellarCapabilities().find((item) => item.id === "spmt.operations.coder");
  if (!operationsCoder) data.upsertStellarCapability({ id: "spmt.operations.coder", sourceAppId: "spmt", title: "Rotator AI coder", description: "Prepare a bounded coder job from selected operational evidence without granting repository or deployment authority.", requiredScopes: ["operations:logs:read", "operations:coder:invoke"], availability: "unavailable", unavailableReason: "The isolated Green sandbox has no Rotator coder worker connected." });
}

function seedSandboxOperationsLog(data: PlatformDataService, tenantId: string) {
  data.createOperationsLog({ tenantId, sourceAppId: "spacemountain", reporterId: "spmt-sandbox", level: "info", kind: "sandbox.fixture", summary: "Synthetic sandbox fixture: the consolidated operations-log path is available; no Fly runtime or Rotator worker is connected.", labels: ["sandbox", "synthetic"], idempotencyKey: "sandbox-operations-fixture-v1" });
}

function registerFixture(control: ControlService, manifest: Parameters<ControlService["registerApp"]>[0]) {
  let existing: ReturnType<ControlService["getApp"]> | undefined;
  try { existing = control.getApp(manifest.appId); } catch { existing = undefined; }
  if (existing && existing.name === manifest.name && existing.description === manifest.description && existing.version === manifest.version && existing.launchUrl === new URL(manifest.launchUrl).toString() && existing.status === manifest.status && JSON.stringify(existing.allowedScopes) === JSON.stringify([...manifest.allowedScopes].sort()) && JSON.stringify(existing.surfaces) === JSON.stringify(manifest.surfaces)) return existing;
  return control.registerApp(manifest);
}

function requireSandboxPublicUrl(value: string | undefined) {
  if (!value) throw new Error("SPMT_PUBLIC_URL is required in sandbox mode");
  let url: URL;
  try { url = new URL(value); } catch { throw new Error("SPMT_PUBLIC_URL must be an absolute URL"); }
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  const hostlessDomain = url.hostname.endsWith(".hostless.app") || url.hostname.endsWith(".apps.hostless.cloud");
  const spriteDomain = url.hostname.endsWith(".sprites.app");
  if ((!local && url.protocol !== "https:") || (!local && !hostlessDomain && !spriteDomain)) throw new Error("SPMT_PUBLIC_URL must be a supported private HTTPS app URL or localhost");
  if (url.username || url.password || url.pathname !== "/" || url.search || url.hash) throw new Error("SPMT_PUBLIC_URL must be a credential-free origin");
  return url.origin;
}

async function readBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []; let total = 0;
  for await (const chunk of request) { const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk); total += buffer.byteLength; if (total > 1024 * 1024) throw new Error("request body too large"); chunks.push(buffer); }
  if (!chunks.length) return {};
  const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("JSON object required");
  return parsed as Record<string, unknown>;
}
async function readFormBody(request: IncomingMessage): Promise<Record<string, string>> {
  const contentType = header(request, "content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (contentType !== "application/x-www-form-urlencoded") throw new Error("application/x-www-form-urlencoded body required");
  const chunks: Buffer[] = []; let total = 0;
  for await (const chunk of request) { const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk); total += buffer.byteLength; if (total > 16 * 1024) throw new Error("request body too large"); chunks.push(buffer); }
  const params = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
  return Object.fromEntries(params.entries());
}
function str(value: unknown, name: string) { if (typeof value !== "string" || !value) throw new Error(`${name} is required`); return value; }
function stringValues(value: unknown, name: string) { if (!Array.isArray(value) || !value.length || value.some((item) => typeof item !== "string" || !item)) throw new Error(`${name} must be a non-empty string array`); return value as string[]; }
function safeInteger(value: unknown, name: string) { if (!Number.isSafeInteger(value)) throw new Error(`${name} must be a safe integer`); return value as number; }
function header(request: IncomingMessage, name: string) { const value = request.headers[name]; return typeof value === "string" && value.trim() ? value.trim() : undefined; }
function accessToken(request: IncomingMessage) { const authorization = request.headers.authorization; if (authorization?.startsWith("Bearer ")) return authorization.slice(7); return cookie(request, "spmt_token"); }
function cookie(request: IncomingMessage, name: string) { const source = request.headers.cookie ?? ""; for (const item of source.split(";")) { const [index, ...rest] = item.trim().split("="); if (index === name) return decodeURIComponent(rest.join("=")); } return undefined; }
function sessionCookie(token: string) { return `spmt_token=${encodeURIComponent(token)}; Path=/; HttpOnly; Secure; SameSite=Lax${browserCookieDomain()}`; }
function setupCookie(name: string, token: string, maxAge = 1800) { return `${name}=${encodeURIComponent(token)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`; }
function clearCookie(name: string) { return `${name}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0${browserCookieDomain()}`; }
function clearSetupCookie(name: string) { return `${name}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`; }
// Node 1 and Node 2 are Hostless subdomains. A production owner session must
// be sent to both nodes so Node 2 can forward it to the canonical Node 1
// authority for validation. Keep local/dev cookies host-only.
function browserCookieDomain() { return process.env.NODE_ENV === "production" ? "; Domain=.hostless.app" : ""; }
interface PendingProviderLinkV1 { schemaVersion: 1; provider: "twitch" | "discord"; tenantId: string; userId: string; state: string; returnTo?: "streamweaver"; }
function encodeProviderLinkCookie(value: PendingProviderLinkV1) { return Buffer.from(JSON.stringify(value), "utf8").toString("base64url"); }
function decodeProviderLinkCookie(value: string | undefined): PendingProviderLinkV1 | undefined {
  if (!value || value.length > 2_000) return undefined;
  try {
    const parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as Partial<PendingProviderLinkV1>;
    if (parsed.schemaVersion !== 1 || (parsed.provider !== "twitch" && parsed.provider !== "discord") || !parsed.tenantId || !parsed.userId || !/^[A-Za-z0-9_-]{20,100}$/.test(parsed.state ?? "") || (parsed.returnTo !== undefined && parsed.returnTo !== "streamweaver")) return undefined;
    return parsed as PendingProviderLinkV1;
  } catch { return undefined; }
}
interface PendingLinkedProviderRecoveryV1 { provider: "discord" | "twitch"; state: string; username: string; }
function linkedProviderRecoveryCookieKey(key: Uint8Array) {
  return createHmac("sha256", key).update("apollo-linked-provider-recovery-cookie-v1").digest();
}
function encodeLinkedProviderRecoveryCookie(value: PendingLinkedProviderRecoveryV1, key: Uint8Array) {
  const payload = Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
  const signature = createHmac("sha256", linkedProviderRecoveryCookieKey(key)).update(payload).digest("base64url");
  return `${payload}.${signature}`;
}
function decodeLinkedProviderRecoveryCookie(value: string | undefined, key: Uint8Array): PendingLinkedProviderRecoveryV1 | undefined {
  if (!value || value.length > 2_000) return undefined;
  const parts = value.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return undefined;
  const [payload, signature] = parts;
  const expected = createHmac("sha256", linkedProviderRecoveryCookieKey(key)).update(payload).digest();
  const actual = Buffer.from(signature, "base64url");
  if (actual.byteLength !== expected.byteLength || !timingSafeEqual(actual, expected)) return undefined;
  try {
    const parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Partial<PendingLinkedProviderRecoveryV1>;
    if ((parsed.provider !== "discord" && parsed.provider !== "twitch")
      || typeof parsed.state !== "string" || !/^[A-Za-z0-9_-]{32,100}$/.test(parsed.state)
      || typeof parsed.username !== "string" || !/^[a-z0-9._-]{3,64}$/.test(parsed.username)) return undefined;
    return { provider: parsed.provider, state: parsed.state, username: parsed.username };
  } catch { return undefined; }
}
function accountProviderOAuthClient(options: SpmtServiceOptions, provider: "twitch" | "discord") {
  if (provider === "twitch" && options.twitchClientId && options.twitchClientSecret) return { clientId: options.twitchClientId, clientSecret: options.twitchClientSecret };
  return options.providerOAuthClients?.[provider];
}
async function exchangeProviderIdentity(provider: "twitch" | "discord", code: string, redirectUri: string, client: { clientId: string; clientSecret: string }, fetchImpl: typeof fetch) {
  const tokenUrl = provider === "twitch" ? "https://id.twitch.tv/oauth2/token" : "https://discord.com/api/oauth2/token";
  const tokenResponse = await fetchImpl(tokenUrl, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ client_id: client.clientId, client_secret: client.clientSecret, code, grant_type: "authorization_code", redirect_uri: redirectUri }), redirect: "error" });
  const token = await tokenResponse.json().catch(() => ({})) as { access_token?: unknown; refresh_token?: unknown; scope?: unknown; expires_in?: unknown };
  if (!tokenResponse.ok || typeof token.access_token !== "string") throw new Error(`${provider} could not verify this account. Try again.`);
  const identityResponse = provider === "twitch"
    ? await fetchImpl("https://api.twitch.tv/helix/users", { headers: { "Client-Id": client.clientId, Authorization: `Bearer ${token.access_token}` }, redirect: "error" })
    : await fetchImpl("https://discord.com/api/v10/users/@me", { headers: { Authorization: `Bearer ${token.access_token}` }, redirect: "error" });
  const identityPayload = await identityResponse.json().catch(() => ({})) as Record<string, unknown>;
  const identity = provider === "twitch" && Array.isArray(identityPayload.data) ? identityPayload.data[0] as Record<string, unknown> | undefined : identityPayload;
  if (!identityResponse.ok || !identity || typeof identity.id !== "string") throw new Error(`${provider} identity verification failed. Try again.`);
  // The authorization the user just granted, carried alongside the
  // identity: the provider-link callback stores the Twitch grant as
  // the broadcaster credential (MT's ruling, 2026-12-29 00:54 CST —
  // the link is the one authorization). Identity-only callers (the
  // recovery road) ignore these fields, exactly as before.
  const grantedScopes = Array.isArray(token.scope) ? token.scope.filter((s): s is string => typeof s === "string") : typeof token.scope === "string" ? token.scope.split(" ").filter(Boolean) : [];
  return { id: identity.id, username: typeof identity.login === "string" ? identity.login : typeof identity.username === "string" ? identity.username : undefined, authorization: { accessToken: token.access_token, ...(typeof token.refresh_token === "string" ? { refreshToken: token.refresh_token } : {}), scopes: grantedScopes, ...(typeof token.expires_in === "number" ? { expiresIn: token.expires_in } : {}) } };
}
function isIdentity(value: unknown): value is { id: string; username?: string } { return Boolean(value && typeof value === "object" && !Array.isArray(value) && typeof (value as { id?: unknown }).id === "string"); }
function json(response: ServerResponse, status: number, body: unknown, headers: Record<string, string | string[]> = {}) { const encoded = JSON.stringify(body); response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "content-length": Buffer.byteLength(encoded), ...headers }); response.end(encoded); }
function redirectSetupError(response: ServerResponse, base: string, message: string) { const target = new URL("/first-time-setup", base); target.searchParams.set("setupError", message); response.writeHead(302, { location: target.toString(), "cache-control": "no-store" }); response.end(); }
function redirectProviderLinkError(response: ServerResponse, base: string, message: string) { const target = new URL("/", base); target.searchParams.set("view", "account"); target.searchParams.set("providerLinkError", message.slice(0, 300)); response.writeHead(302, { location: target.toString(), "cache-control": "no-store", "set-cookie": clearSetupCookie("spmt_provider_link") }); response.end(); }
function decodeKey(value: string) { const key = Buffer.from(value, "base64url"); if (key.byteLength !== 32) throw new Error("SPMT_WEBHOOK_KEY must be base64url for exactly 32 bytes"); return key; }
function loadBillingManifest() { return assertBillingManifestV1(JSON.parse(readFileSync(new URL("../../../config/billing-plans.v1.json", import.meta.url), "utf8")) as BillingManifestV1); }
function billingPlan(entitlements: Array<{ key: string; value: string | number | boolean }>): BillingPlanIdV1 {
  for (const entitlement of entitlements) if (["billing.plan", "billing-plan", "plan", "tier"].includes(entitlement.key) && typeof entitlement.value === "string" && (BILLING_PLAN_IDS as readonly string[]).includes(entitlement.value)) return entitlement.value as BillingPlanIdV1;
  return "free";
}
function resolveStellarRoute(control: ControlService, jobs: ExecutionJobService, tenantId: string, preference: "automatic" | "hosted" | "companion", executionTarget: ExecutionTargetV1 = "sprite") {
  const plan = billingPlan(control.listEntitlements(tenantId));
  const companionInstalled = control.listInstalls(tenantId).some((install) => install.appId === "companion" && install.enabled);
  const companionReady = companionInstalled && jobs.hasReadyWorker({ executionOwner: "stellar-core", executionTarget: "companion", capabilityId: STELLAR_CHAT_CAPABILITY_ID, tenantId });
  if (preference === "companion" && plan !== "free" && companionReady) return { executionTarget: "companion" as const, meteringTarget: "companion" as const };
  if (preference === "companion") return { executionTarget, meteringTarget: "hosted" as const, fallbackReason: plan === "free" ? "Companion routing requires a paid plan; hosted routing was selected." : "Companion is not connected and ready; hosted routing was selected." };
  return { executionTarget, meteringTarget: "hosted" as const };
}
function ensureStellarWorkerIdentity(auth: AuthService, credential: string) {
  auth.reconcileServiceIdentity({ serviceId: "stellar-core", credential, scopes: ["jobs:read", "jobs:work", "stellar:context:read", "media:read", "media:write", "events:write"], tenantMode: "any" });
}
function ensureChatGatewayIdentity(auth: AuthService, credential: string) {
  auth.reconcileServiceIdentity({ serviceId: "chat-gateway", credential, scopes: ["jobs:read", "jobs:work", "providers:grant", "commlink:live:write", "events:write", "runtime:write"], tenantMode: "any" });
}
function ensureStreamWeaverIdentity(auth: AuthService, credential: string) {
  const scopes = ["identity:read", "identity:write", "events:write", "assistants:invoke", "jobs:read", "jobs:write", "jobs:work", "xp:read", "xp:write", "runtime:write", "media:read", "media:write", "providers:grant"];
  auth.reconcileServiceIdentity({ serviceId: "streamweaver", credential, scopes, tenantMode: "any" });
}
function ensureDshIdentity(auth: AuthService, credential: string, production:boolean) {
  auth.reconcileServiceIdentity({ serviceId: "discord-stream-hub", credential, scopes: ["events:read", "assistants:invoke", "jobs:write", "identity:read", "providers:grant", "events:write", "jobs:read", "jobs:work", "runtime:write", "commlink:read", "commlink:write", ...(production?["xp:read","xp:write","identity:write","identity:onboard"]:[])], tenantMode: "any" });
}
function ensureNebulaArcadeIdentity(auth: AuthService, credential: string) {
  auth.reconcileServiceIdentity({ serviceId: "nebula-arcade", credential, scopes: ["events:write", "xp:write", "runtime:write", "jobs:read", "jobs:write"], tenantMode: "any" });
}
function ensureHearMeOutIdentity(auth: AuthService, credential: string) {
  auth.reconcileServiceIdentity({ serviceId: "hearmeout", credential, scopes: ["identity:read", "assistants:read", "assistants:invoke", "providers:grant", "events:write", "jobs:read", "jobs:write", "jobs:work", "runtime:write"], tenantMode: "any" });
}
// The three crew seats differ from the worker identities above on purpose:
// each seat is one Muse's own identity at the crew table, so it is pinned
// to MT's owner tenant instead of ranging over any tenant, and it carries
// only the scope its one job needs — presenting the seat's identity, which
// HearMeOut's Bearer road validates against /v1/session.
const CREW_SEAT_TENANT_IDS = ["spacemountainlive"];
function ensureAthenaIdentity(auth: AuthService, credential: string) {
  auth.reconcileServiceIdentity({ serviceId: "athena", credential, scopes: ["identity:read"], tenantMode: "allow-list", tenantIds: CREW_SEAT_TENANT_IDS });
}
function ensureStellaIdentity(auth: AuthService, credential: string) {
  auth.reconcileServiceIdentity({ serviceId: "stella", credential, scopes: ["identity:read"], tenantMode: "allow-list", tenantIds: CREW_SEAT_TENANT_IDS });
}
function ensureHermesIdentity(auth: AuthService, credential: string) {
  auth.reconcileServiceIdentity({ serviceId: "hermes", credential, scopes: ["identity:read"], tenantMode: "allow-list", tenantIds: CREW_SEAT_TENANT_IDS });
}
// The Lounge keeper's service identity (MT, 2026-12-26): the keeper fetches
// the stored Restream login through POST /v1/provider-grants/keeper-login,
// which authorizes exactly this principal — service type, the providers:grant
// scope, and the restream-control app installed in the tenant — so the
// identity carries that one scope and is pinned to the owner tenant the
// keeper serves, the same allow-list shape as the crew seats above.
function ensureRestreamControlIdentity(auth: AuthService, credential: string) {
  auth.reconcileServiceIdentity({ serviceId: "restream-control", credential, scopes: ["providers:grant"], tenantMode: "allow-list", tenantIds: CREW_SEAT_TENANT_IDS });
}
// The keeper is a house service, not a shell app: it is registered in the
// production catalog so the keeper-login route's install gate can pass.
// Manifest shape follows the neighboring first-party service registrations
// (chat-gateway's standalone surface, one granted scope).
function restreamControlCatalogRegistration(launchUrl: string): AppCatalogRegistrationV1 {
  return assertAppCatalogRegistrationV1({
    appId: "restream-control",
    name: "Restream Control — Lounge Keeper",
    description: "House service for the 24/7 Lounge: the keeper fetches the stored Restream sign-in from SPMT at start and keeps spacemountainlive live. Service surface only; it has no shell UI.",
    version: "0.1.0-green",
    launchUrl,
    allowedScopes: ["providers:grant"],
    surfaces: ["standalone"],
    status: "active",
  });
}
// Chat Gateway is a house service in the same shape as the keeper: its
// module package exports a catalog registration, but this service does not
// depend on that package, so the registration is declared here with the
// same field values (Slice 21 grant fix, 2026-12-29). Without a catalog
// record, control.getApp("chat-gateway") throws on every provider-grant
// request and the handler's generic catch returns 403 "forbidden" — the
// refusal that parked the gateway's bot connection in its terminal
// reauthorization-required state. Registering the app also lets
// ensureFirstPartyInstalls install it for tenants (FIRST_PARTY_APP_IDS
// already names it; installs skip apps missing from the catalog).
function chatGatewayCatalogRegistration(launchUrl: string): AppCatalogRegistrationV1 {
  return assertAppCatalogRegistrationV1({
    appId: "chat-gateway",
    name: "Chat Gateway",
    description: "Provider-neutral Twitch, Discord, and Kick chat connections, normalization, replay protection, and scoped delivery.",
    version: "0.1.0-green",
    launchUrl,
    allowedScopes: ["providers:grant", "commlink:live:write", "events:write", "runtime:write"],
    surfaces: ["standalone"],
    status: "active",
  });
}
function syncCommunityAssistantCapability(data: PlatformDataService, status: ReturnType<CommunityAssistantRuntimeV1["status"]>) {
  data.upsertStellarCapability({ id: "spmt.community-assistant", sourceAppId: "stellar-core", title: "Stella Community Assistant", description: "Invoke the app-neutral SPMT Community Assistant through the durable, metered Stellar Core job contract.", requiredScopes: ["assistants:invoke"], availability: status.availability, ...(status.availability === "unavailable" ? { unavailableReason: status.unavailableReason } : {}) });
}
function createDiscordDmSender(botToken: string, fetchImpl: typeof fetch) {
  return async (discordUserId: string, message: { title: string; description: string; url: string }) => {
    const headers = { Authorization: `Bot ${botToken}`, "content-type": "application/json" };
    const channelResponse = await fetchImpl("https://discord.com/api/v10/users/@me/channels", { method: "POST", headers, body: JSON.stringify({ recipient_id: discordUserId }) });
    if (!channelResponse.ok) throw new Error(`Discord DM channel failed with ${channelResponse.status}`);
    const channel = await channelResponse.json() as { id?: string };
    if (!channel.id) throw new Error("Discord DM channel had no id");
    const sent = await fetchImpl(`https://discord.com/api/v10/channels/${encodeURIComponent(channel.id)}/messages`, { method: "POST", headers, body: JSON.stringify({ embeds: [{ title: message.title, description: `${message.description}\n\n[Continue securely](${message.url})`, color: 0x7c3aed }], allowed_mentions: { parse: [] } }) });
    if (!sent.ok) throw new Error(`Discord DM send failed with ${sent.status}`);
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const databasePath = process.env.DATABASE_PATH;
  const key = process.env.SPMT_WEBHOOK_KEY;
  if (!databasePath) throw new Error("DATABASE_PATH is required; SPMT will not fall back to a local production database");
  if (!key) throw new Error("SPMT_WEBHOOK_KEY is required");
  const buildSha = process.env.BUILD_SHA;
  const runtimeMode = process.env.SPMT_RUNTIME_MODE === "sandbox" ? "sandbox" : "production";
  const checked = runtimeMode === "sandbox" ? validateSandboxServiceEnvironment(process.env) : undefined;
  const publicBaseUrl = checked?.publicBaseUrl ?? process.env.SPMT_PUBLIC_URL ?? "https://apollo-node-1.hostless.app";
  const twitchClientId = process.env.TWITCH_CLIENT_ID;
  const twitchClientSecret = process.env.TWITCH_CLIENT_SECRET;
  const discordClientId = process.env.DISCORD_CLIENT_ID;
  const discordClientSecret = process.env.DISCORD_CLIENT_SECRET;
  const kickClientId = process.env.KICK_CLIENT_ID;
  const kickClientSecret = process.env.KICK_CLIENT_SECRET;
  const providerCredentialKeySource = process.env.SPMT_PROVIDER_CREDENTIAL_KEY;
  const providerCredentialKey = providerCredentialKeySource ? decodeKey(providerCredentialKeySource) : undefined;
  const youtubeClientId=process.env.YOUTUBE_CLIENT_ID,youtubeClientSecret=process.env.YOUTUBE_CLIENT_SECRET;
  const providerOAuthClients = {
    ...(youtubeClientId&&youtubeClientSecret?{youtube:{clientId:youtubeClientId,clientSecret:youtubeClientSecret}}:{}),
    ...(twitchClientId && twitchClientSecret ? { twitch: { clientId: twitchClientId, clientSecret: twitchClientSecret } } : {}),
    ...(discordClientId && discordClientSecret ? { discord: { clientId: discordClientId, clientSecret: discordClientSecret } } : {}),
    ...(kickClientId && kickClientSecret ? { kick: { clientId: kickClientId, clientSecret: kickClientSecret } } : {}),
  };
  const discordBotToken = process.env.DISCORD_BOT_TOKEN;
  const stellarWorkerCredential = process.env.STELLAR_WORKER_CREDENTIAL;
  const stellarChatEnabled = process.env.SPMT_STELLAR_CHAT_ENABLED === "1";
  if (stellarChatEnabled && !stellarWorkerCredential) throw new Error("SPMT_STELLAR_CHAT_ENABLED=1 requires STELLAR_WORKER_CREDENTIAL");
  const chatGatewayCredential = process.env.CHAT_GATEWAY_WORKER_CREDENTIAL;
  const chatGatewayEnabled = process.env.SPMT_CHAT_GATEWAY_ENABLED === "1";
  if (chatGatewayEnabled && !chatGatewayCredential) throw new Error("SPMT_CHAT_GATEWAY_ENABLED=1 requires CHAT_GATEWAY_WORKER_CREDENTIAL");
  const streamweaverWorkerCredential = process.env.STREAMWEAVER_WORKER_CREDENTIAL;
  const streamweaverProviderRuntimeEnabled = process.env.SPMT_STREAMWEAVER_PROVIDER_RUNTIME_ENABLED === "1";
  if (streamweaverProviderRuntimeEnabled && !streamweaverWorkerCredential) throw new Error("SPMT_STREAMWEAVER_PROVIDER_RUNTIME_ENABLED=1 requires STREAMWEAVER_WORKER_CREDENTIAL");
  const dshWorkerCredential = process.env.DSH_WORKER_CREDENTIAL;
  const dshLiveRuntimeEnabled = process.env.SPMT_DSH_LIVE_RUNTIME_ENABLED === "1";
  if (dshLiveRuntimeEnabled && !dshWorkerCredential) throw new Error("SPMT_DSH_LIVE_RUNTIME_ENABLED=1 requires DSH_WORKER_CREDENTIAL");
  const nebulaArcadeWorkerCredential = process.env.NEBULA_ARCADE_WORKER_CREDENTIAL;
  const nebulaArcadeProviderRuntimeEnabled = process.env.SPMT_NEBULA_ARCADE_PROVIDER_RUNTIME_ENABLED === "1";
  if (nebulaArcadeProviderRuntimeEnabled && !nebulaArcadeWorkerCredential) throw new Error("SPMT_NEBULA_ARCADE_PROVIDER_RUNTIME_ENABLED=1 requires NEBULA_ARCADE_WORKER_CREDENTIAL");
  const hearMeOutWorkerCredential = process.env.HEARMEOUT_WORKER_CREDENTIAL;
  const hearMeOutRuntimeEnabled = process.env.SPMT_HEARMEOUT_RUNTIME_ENABLED === "1";
  if (hearMeOutRuntimeEnabled && !hearMeOutWorkerCredential) throw new Error("SPMT_HEARMEOUT_RUNTIME_ENABLED=1 requires HEARMEOUT_WORKER_CREDENTIAL");
  const athenaWorkerCredential = process.env.ATHENA_WORKER_CREDENTIAL;
  const stellaWorkerCredential = process.env.STELLA_WORKER_CREDENTIAL;
  const hermesWorkerCredential = process.env.HERMES_WORKER_CREDENTIAL;
  const service = createSpmtService({
    databasePath,
    webhookKey: decodeKey(key),
    port: Number(process.env.PORT ?? 3000),
    publicBaseUrl,
    runtimeMode,
    sandboxFixtures: runtimeMode === "sandbox" && process.env.SPMT_SANDBOX_FIXTURES === "1",
    ...(checked?.sandboxOwnerUsername ? { sandboxOwnerUsername: checked.sandboxOwnerUsername } : {}),
    ...(checked?.sandboxApps.length ? { sandboxApps: checked.sandboxApps } : {}),
    ...(checked?.host ? { host: checked.host } : {}),
    ...(buildSha ? { buildSha } : {}),
    ...(twitchClientId ? { twitchClientId } : {}),
    ...(twitchClientSecret ? { twitchClientSecret } : {}),
    ...(providerCredentialKey ? { providerCredentialKey } : {}),
    twitchBotRoles:parseTwitchBotRoles(process.env.SPMT_TWITCH_BOT_ROLES),
    ...(Object.keys(providerOAuthClients).length ? { providerOAuthClients } : {}),
    ...(discordBotToken ? { discordBotToken } : {}),
    stellarChatEnabled,
    speechEnabled:process.env.SPMT_SPEECH_ENABLED === "1",
    ...(stellarWorkerCredential ? { stellarWorkerCredential } : {}),
    chatGatewayEnabled,
    ...(chatGatewayCredential ? { chatGatewayCredential } : {}),
    streamweaverProviderRuntimeEnabled,
    ...(streamweaverWorkerCredential ? { streamweaverWorkerCredential } : {}),
    dshLiveRuntimeEnabled,
    ...(dshWorkerCredential ? { dshWorkerCredential } : {}),
    nebulaArcadeProviderRuntimeEnabled,
    ...(nebulaArcadeWorkerCredential ? { nebulaArcadeWorkerCredential } : {}),
    hearMeOutRuntimeEnabled,
    ...(hearMeOutWorkerCredential ? { hearMeOutWorkerCredential } : {}),
    ...(athenaWorkerCredential ? { athenaWorkerCredential } : {}),
    ...(stellaWorkerCredential ? { stellaWorkerCredential } : {}),
    ...(hermesWorkerCredential ? { hermesWorkerCredential } : {}),
  });
  await service.listen();
}

const SPMT_APOLLO_CLIENT_ID = "apollo-node-1";
const SPMT_PENDING_COOKIE = "spmt_oauth_pending";
function spmtPendingCookie(value: string, maxAge = 600) { return `${SPMT_PENDING_COOKIE}=${value}; Path=/v1/auth/spmt; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`; }
function parseSpmtPending(raw: string | undefined): { state: string; verifier: string } | undefined {
  if (!raw) return undefined;
  try {
    const value = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as Record<string, unknown>;
    if (typeof value.state === "string" && typeof value.verifier === "string" && /^[A-Za-z0-9._~-]{43,128}$/.test(value.verifier)) return { state: value.state, verifier: value.verifier };
  } catch { /* malformed cookie: treated as missing */ }
  return undefined;
}
function browserSessionCookie(token: string) { return `${sessionCookie(token)}; Max-Age=34560000`; }
function donorSessionCookie(token: string) { return `spmt_donor_session=${encodeURIComponent(token)}; Path=/; HttpOnly; Secure; SameSite=Lax`; }

