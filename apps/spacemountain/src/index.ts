import { discoverHumanReferencesInText, humanReferenceKey, humanizeTextWithReferences, type HumanReferenceInputV1, type HumanReferenceV1 } from "@spmt/contracts/human-reference";
import type { AppFrameLaunchV1, CoderDescriptorV1, CoderJobV1, CommlinkLiveChatRecordV1, OperationsLogV1, PersonalUsageSummaryV1, RuntimeStateV1, SurfaceModeV1 } from "@spmt/contracts";
import { SpmtClient } from "@spmt/sdk";
import { getRestreamLogin, type SpmtRestreamLoginStateV1 } from "@spmt/sdk/provider-identity";

export const SPACEMOUNTAIN_APP_ID = "spacemountain";

export type SpaceMountainSource =
  | "session"
  | "identity"
  | "workspace"
  | "xp"
  | "shipyard"
  | "installs"
  | "entitlements"
  | "usage"
  | "events"
  | "commlink"
  | "notifications"
  | "stellar"
  | "operations"
  | "setup";

export interface SourceStateV1 {
  state: "ready" | "degraded" | "unavailable";
  detail?: string;
}

export interface SpaceMountainShellInputV1 {
  tenantId: string;
  userId: string;
}

export interface SpaceMountainAppCardV1 {
  appId: string;
  name: string;
  description: string;
  version: string;
  launchUrl: string;
  iconUrl?: string;
  surfaces: SurfaceModeV1[];
  allowedScopes: string[];
  installed: boolean;
  enabled: boolean;
  grantedScopes: string[];
}

export interface SpaceMountainShellSnapshotV1 {
  state: RuntimeStateV1;
  tenantId: string;
  userId: string;
  session?: Record<string, unknown>;
  providerLinks: Array<Record<string, unknown>>;
  // Present only when the Restream sign-in route answered for this viewer:
  // the route is workspace-owner-only, so a state here is the owner's, and
  // its absence is how the shell keeps the card owner-only too.
  restreamLogin?: SpmtRestreamLoginStateV1;
  workspace?: Record<string, unknown>;
  tenantOutputs?: { schemaVersion: 1; tenantId: string; revision?: number; editorUrl: string; public: { name: "public"; sceneId: string | null; url: string }; personal: { name: "personal"; sceneId: string | null; enabled?: boolean; url: string } };
  xp?: { tenantId: string; userId: string; balance: number };
  apps: SpaceMountainAppCardV1[];
  entitlements: Array<Record<string, unknown>>;
  usage?: PersonalUsageSummaryV1;
  events: Array<Record<string, unknown>>;
  forumPosts?: Array<Record<string, unknown>>;
  conversations: Array<Record<string, unknown>>;
  commlinkRecipients: Array<{ userId: string; username: string; displayName: string }>;
  messages?: Array<Record<string, unknown>>;
  liveChat: CommlinkLiveChatRecordV1[];
  simulationRooms?: Array<{roomId:string;name:string}>;
  simulationMessages?: Array<Record<string,unknown>>;
  notifications: Array<Record<string, unknown>>;
  overlayWidgets: Array<Record<string, unknown>>;
  overlayOutputs: Array<Record<string, unknown>>;
  runtimeStates: Array<Record<string, unknown>>;
  stellar: {
    context: Array<Record<string, unknown>>;
    capabilities: Array<Record<string, unknown>>;
    jobs: Array<Record<string, unknown>>;
  };
  operations: {
    canReadLogs: boolean;
    canReadCoder: boolean;
    canInvokeCoder: boolean;
    logs: OperationsLogV1[];
    coder: CoderDescriptorV1 | null;
    jobs: CoderJobV1[];
  };
  setupOptions: Array<Record<string, unknown>>;
  sources: Record<SpaceMountainSource, SourceStateV1>;
}

export interface AppFrameTargetV1 {
  url: string;
  allowedOrigin: string;
  launch: AppFrameLaunchV1;
}

export class SpaceMountainShellController {
  constructor(private readonly spmt: SpmtClient) {}

  async load(input: SpaceMountainShellInputV1): Promise<SpaceMountainShellSnapshotV1> {
    requireId(input.tenantId, "tenantId");
    requireId(input.userId, "userId");

    const sessionTask = this.spmt.getSession();
    const operationsAccessTask = sessionTask.then((session) => ({
      canReadLogs: sessionHasScope(session, "operations:logs:read"),
      canReadCoder: sessionHasScope(session, "operations:coder:read"),
      canInvokeCoder: sessionHasScope(session, "operations:logs:read") && sessionHasScope(session, "operations:coder:invoke"),
    }));
    const conversationsTask = this.spmt.listConversations(input.tenantId, input.userId);
    const messagesTask = conversationsTask.then(async (conversations) => {
      const settled = await Promise.allSettled(conversations.slice(0, 40).map(async (conversation) => {
        const conversationId = typeof conversation.id === "string" ? conversation.id : "";
        if (!conversationId) return [];
        const messages = await this.spmt.listMessages(input.tenantId, conversationId);
        return messages.map((message) => ({ ...message, conversationId }));
      }));
      if (settled.length && settled.every((result) => result.status === "rejected")) throw new Error("Commlink message history is unavailable");
      return settled.flatMap((result) => result.status === "fulfilled" ? result.value : []);
    });
    const tasks = {
      session: sessionTask,
      providerLinks: this.spmt.listProviderLinks(),
      // Owner-gated by the route itself: a non-owner's 403 is expected, so
      // the read settles to undefined instead of degrading the whole shell.
      restreamLogin: getRestreamLogin(this.spmt, input.tenantId).catch(() => undefined),
      workspace: this.spmt.getWorkspaceProfile(input.tenantId),
      tenantOutputs: this.spmt.getTenantOverlayOutputs(input.tenantId),
      xp: this.spmt.getXpBalance(input.tenantId, input.userId),
      shipyard: this.spmt.listApps(),
      installs: this.spmt.listInstalls(input.tenantId),
      entitlements: this.spmt.listEntitlements(input.tenantId),
      usage: this.spmt.getPersonalUsage?.(input.tenantId) ?? Promise.reject(new Error("Personal usage is unavailable")),
      events: this.spmt.listEvents(input.tenantId, { limit: 100 }),
      forumPosts: this.spmt.listCommlinkForumPosts?.(input.tenantId,{limit:50}).then(async result=>({posts:[...await Promise.all(result.posts.slice(0,4).map(async post=>({...post,replies:(await this.spmt.getCommlinkForumPost(input.tenantId,post.id)).replies}))),...result.posts.slice(4)]})) ?? Promise.resolve({posts:[]}),
      commlink: conversationsTask,
      commlinkRecipients: this.spmt.findCommlinkRecipients?.(input.tenantId) ?? Promise.resolve([]),
      commlinkMessages: messagesTask,
      simulationRooms: this.spmt.listSimulationRooms?.(input.tenantId,200) ?? Promise.resolve([]),
      simulationMessages: this.spmt.listSimulationRoomEvents?.(input.tenantId,{lane:"chat",limit:200}) ?? Promise.resolve([]),
      commlinkLive: this.spmt.listCommlinkLiveChat?.(input.tenantId, { limit: 200 }) ?? Promise.resolve([]),
      notifications: this.spmt.listNotifications(input.tenantId, input.userId),
      overlayWidgets: this.spmt.listOverlayWidgets?.(input.tenantId) ?? Promise.resolve([]),
      overlayOutputs: this.spmt.listOverlayOutputs?.(input.tenantId) ?? Promise.resolve([]),
      runtimeStates: this.spmt.listRuntimeStates?.(input.tenantId) ?? Promise.resolve([]),
      stellarContext: this.spmt.listStellarContext(input.tenantId, input.userId),
      stellarCapabilities: this.spmt.listStellarCapabilities(),
      stellarJobs: this.spmt.listExecutionJobs?.(input.tenantId, { billedUserId: input.userId, limit: 20 }) ?? Promise.resolve([]),
      operationsAccess: operationsAccessTask,
      operationsLogs: operationsAccessTask.then((access) => access.canReadLogs ? this.spmt.listOperationsLogs(input.tenantId, { limit: 100 }) : []),
      operationsCoder: operationsAccessTask.then((access) => access.canReadCoder ? this.spmt.getCoderDescriptor(input.tenantId) : null),
      operationsCoderJobs: operationsAccessTask.then((access) => access.canReadCoder ? this.spmt.listCoderJobs(input.tenantId, { limit: 50 }) : []),
      setup: this.spmt.request<{ options?: Array<Record<string, unknown>> }>("/v1/auth/setup-options"),
    };

    const keys = Object.keys(tasks) as Array<keyof typeof tasks>;
    const settled = await Promise.allSettled(keys.map((key) => tasks[key]));
    const values = new Map<keyof typeof tasks, unknown>();
    const failures = new Map<keyof typeof tasks, string>();
    settled.forEach((result, index) => {
      const key = keys[index];
      if (!key) return;
      if (result.status === "fulfilled") values.set(key, result.value);
      else failures.set(key, errorDetail(result.reason));
    });

    const rawLiveChat = liveChatRecords(values.get("commlinkLive"));
    const rawOperationsLogs = operationsLogs(values.get("operationsLogs"));
    const referenceInputs = collectHumanReferenceInputs(rawLiveChat, rawOperationsLogs);
    let resolvedReferences: HumanReferenceV1[] = [];
    if (referenceInputs.length && typeof this.spmt.resolveHumanReferences === "function") {
      try { resolvedReferences = (await this.spmt.resolveHumanReferences(input.tenantId, referenceInputs)).references; } catch { /* presentation lookup must never take the shell down */ }
    }
    const presentedLiveChat = presentLiveChat(rawLiveChat, resolvedReferences);
    const presentedOperationsLogs = presentOperationsLogs(rawOperationsLogs, resolvedReferences);

    const session = record(values.get("session"));
    const workspace = record(values.get("workspace"));
    const rawApps = records(values.get("shipyard"));
    const rawInstalls = records(values.get("installs"));
    const apps = joinApps(rawApps, rawInstalls);
    const sources: Record<SpaceMountainSource, SourceStateV1> = {
      session: source(failures, ["session"]),
      identity: source(failures, ["providerLinks"]),
      workspace: source(failures, ["workspace", "tenantOutputs"]),
      xp: source(failures, ["xp"]),
      shipyard: source(failures, ["shipyard"]),
      installs: source(failures, ["installs"]),
      entitlements: source(failures, ["entitlements"]),
      usage: source(failures, ["usage"]),
      events: source(failures, ["events"]),
      commlink: source(failures, ["commlink", "commlinkRecipients", "commlinkMessages", "commlinkLive", "forumPosts"]),
      notifications: source(failures, ["notifications"]),
      stellar: source(failures, ["stellarContext", "stellarCapabilities", "stellarJobs"]),
      operations: source(failures, ["operationsAccess", "operationsLogs", "operationsCoder", "operationsCoderJobs"]),
      setup: source(failures, ["setup"]),
    };

    const state: RuntimeStateV1 = failures.has("session") || failures.has("workspace")
      ? "unavailable"
      : failures.size > 0 ? "degraded" : "ready";

    const setupPayload = record(values.get("setup"));
    const operationsAccess = operationAccess(values.get("operationsAccess"));
    const namedOutputs = tenantOutputs(values.get("tenantOutputs"));
    return {
      state,
      tenantId: input.tenantId,
      userId: input.userId,
      ...(session ? { session } : {}),
      providerLinks: records(values.get("providerLinks")),
      ...(isRestreamLogin(values.get("restreamLogin")) ? { restreamLogin: values.get("restreamLogin") as SpmtRestreamLoginStateV1 } : {}),
      ...(workspace ? { workspace } : {}),
      ...(namedOutputs ? { tenantOutputs: namedOutputs } : {}),
      ...(isXp(values.get("xp")) ? { xp: values.get("xp") as { tenantId: string; userId: string; balance: number } } : {}),
      apps,
      entitlements: records(values.get("entitlements")),
      ...(isPersonalUsage(values.get("usage")) ? { usage: values.get("usage") as PersonalUsageSummaryV1 } : {}),
      events: records(values.get("events")),
      forumPosts: records(record(values.get("forumPosts"))?.posts),
      conversations: records(values.get("commlink")),
      commlinkRecipients: commlinkRecipients(values.get("commlinkRecipients")),
      messages: records(values.get("commlinkMessages")),
      liveChat: presentedLiveChat,
      simulationRooms: records(values.get("simulationRooms")).filter((r): r is {roomId:string;name:string} => typeof r.roomId === "string" && typeof r.name === "string"),
      simulationMessages: records(values.get("simulationMessages")),
      notifications: records(values.get("notifications")),
      overlayWidgets: records(values.get("overlayWidgets")),
      overlayOutputs: records(values.get("overlayOutputs")),
      runtimeStates: records(values.get("runtimeStates")),
      stellar: { context: records(values.get("stellarContext")), capabilities: records(values.get("stellarCapabilities")), jobs: records(values.get("stellarJobs")) },
      operations: { ...operationsAccess, logs: presentedOperationsLogs, coder: coderDescriptor(values.get("operationsCoder")), jobs: coderJobs(values.get("operationsCoderJobs")) },
      setupOptions: Array.isArray(setupPayload?.options) ? setupPayload.options.filter(isRecord) : [],
      sources,
    };
  }

  async installApp(tenantId: string, appId: string, scopes?: string[]) {
    return this.spmt.installApp(tenantId, appId, scopes);
  }

  async disableApp(tenantId: string, appId: string) {
    return this.spmt.disableApp(tenantId, appId);
  }

  async loadRegistrySignature(tenantId: string) {
    requireId(tenantId, "tenantId");
    const [apps, installs] = await Promise.all([this.spmt.listApps(), this.spmt.listInstalls(tenantId)]);
    return shipyardRegistrySignature(joinApps(records(apps), records(installs)));
  }

  async saveWorkspace(tenantId: string, expectedRevision: number, patch: Record<string, unknown>) {
    return this.spmt.updateWorkspaceProfile(tenantId, expectedRevision, patch);
  }

  async markNotificationRead(tenantId: string, notificationId: string, userId?: string) {
    return this.spmt.markNotificationRead(tenantId, notificationId, userId);
  }

  async unlinkProvider(provider: string, providerUserId: string) {
    if (!["twitch", "discord", "xbox", "github", "other"].includes(provider)) throw new Error("provider is invalid");
    requireId(providerUserId, "providerUserId");
    return this.spmt.unlinkProvider(provider as "twitch" | "discord" | "xbox" | "github" | "other", providerUserId);
  }

  async loadConversationMessages(tenantId: string, conversationId: string) {
    requireId(tenantId, "tenantId");
    requireId(conversationId, "conversationId");
    return this.spmt.listMessages(tenantId, conversationId);
  }

  async searchCommlink(tenantId: string, query: string, userId?: string) {
    requireId(tenantId, "tenantId");
    if (!query.trim() || query.length > 200) throw new Error("query is invalid");
    if (userId !== undefined) requireId(userId, "userId");
    return this.spmt.searchCommlink(tenantId, query, userId);
  }

  async sendCommlinkMessage(tenantId: string, conversationId: string, recipientUserIds: string[], text: string) {
    requireId(tenantId, "tenantId");
    requireId(conversationId, "conversationId");
    if (!recipientUserIds.length) throw new Error("recipientUserIds is required");
    recipientUserIds.forEach((userId) => requireId(userId, "recipientUserId"));
    if (!text.trim() || text.length > 8000) throw new Error("message text is invalid");
    return this.spmt.sendCommlinkMessage(tenantId, conversationId, recipientUserIds, text);
  }

  findCommlinkRecipients(tenantId:string,query=""){requireId(tenantId,"tenantId");if(query.length>120)throw new Error("recipient query is invalid");return this.spmt.findCommlinkRecipients(tenantId,query);}
  composeCommlinkMail(tenantId:string,recipientUserIds:string[],text:string,idempotencyKey:string,subject?:string){requireId(tenantId,"tenantId");requireId(idempotencyKey,"idempotencyKey");if(!recipientUserIds.length)throw new Error("recipientUserIds is required");recipientUserIds.forEach((userId)=>requireId(userId,"recipientUserId"));if(!text.trim()||text.length>8000)throw new Error("message text is invalid");return this.spmt.composeCommlinkMail(tenantId,recipientUserIds,text,idempotencyKey,subject);}
  markCommlinkConversationRead(tenantId:string,conversationId:string){requireId(tenantId,"tenantId");requireId(conversationId,"conversationId");return this.spmt.markCommlinkConversationRead(tenantId,conversationId);}
  markAllCommlinkRead(tenantId:string){requireId(tenantId,"tenantId");return this.spmt.markAllCommlinkRead(tenantId);}

  async invokeStella(tenantId: string, userId: string, message: string, conversationId: string, idempotencyKey: string, routingPreference: "automatic" | "hosted" | "companion" = "automatic", remember = true) {
    requireId(tenantId, "tenantId");
    requireId(userId, "userId");
    requireId(conversationId, "conversationId");
    requireId(idempotencyKey, "idempotencyKey");
    if (!message.trim() || message.length > 4000) throw new Error("Stella message is invalid");
    if (!["automatic", "hosted", "companion"].includes(routingPreference)) throw new Error("Stella routing preference is invalid");
    return this.spmt.invokeCommunityAssistant(tenantId, { userId, message: message.trim(), surface: "app", conversationId, routingPreference, remember }, idempotencyKey);
  }

  exportMyStellarData(tenantId: string) { requireId(tenantId, "tenantId"); return this.spmt.exportMyStellarData(tenantId); }
  deleteMyStellarData(tenantId: string) { requireId(tenantId, "tenantId"); return this.spmt.deleteMyStellarData(tenantId); }

  async prepareCoderDraft(tenantId: string, targetAppId: string, prompt: string, evidenceLogIds: string[], idempotencyKey: string) {
    requireId(tenantId, "tenantId");
    requireId(targetAppId, "targetAppId");
    if (!prompt.trim() || prompt.length > 4000) throw new Error("coder prompt is invalid");
    if (evidenceLogIds.length > 20) throw new Error("coder evidence is invalid");
    evidenceLogIds.forEach((logId) => requireId(logId, "evidenceLogId"));
    requireId(idempotencyKey, "idempotencyKey");
    return this.spmt.createCoderJob(tenantId, targetAppId, prompt, evidenceLogIds, idempotencyKey);
  }

  async issueOverlayOutput(tenantId: string, appId: string, widgetId: string, viewerUserId?: string) {
    return this.spmt.issueOverlayOutput(tenantId, appId, widgetId, viewerUserId, 30 * 24 * 60 * 60 * 1000);
  }

  async revokeOverlayOutput(tenantId: string, grantId: string) {
    return this.spmt.revokeOverlayOutput(tenantId, grantId);
  }
}

export function shipyardRegistrySignature(apps: readonly SpaceMountainAppCardV1[]): string {
  return JSON.stringify(
    [...apps]
      .sort((left, right) => left.appId.localeCompare(right.appId))
      .map((app) => [
        app.appId,
        app.name,
        app.description,
        app.version,
        app.launchUrl,
        app.iconUrl ?? "",
        [...app.surfaces].sort(),
        [...app.allowedScopes].sort(),
        app.installed,
        app.enabled,
        [...app.grantedScopes].sort(),
      ]),
  );
}

export function resolveShellAppLaunchUrl(app: SpaceMountainAppCardV1): string {
  const shellOrigin = typeof window === "undefined" ? "https://spacemountain.live" : window.location.origin;
  const target = new URL(app.launchUrl, shellOrigin);
  const deployedApps: Record<string, string> = {
    streamweaver: "https://apollo-node-2.hostless.app",
    "nebula-arcade": "https://apollo-node-2.hostless.app",
    hearmeout: "https://apollo-node-1.hostless.app",
    "discord-stream-hub": "https://apollo-node-1.hostless.app",
  };
  if (deployedApps[app.appId] && shellOrigin === "https://apollo-node-1.hostless.app") {
    const direct = new URL(`/apps/${app.appId}`, deployedApps[app.appId]);
    direct.search = target.search;
    direct.hash = target.hash;
    direct.searchParams.set("surface", "shell");
    return direct.toString();
  }
  target.searchParams.set("surface", "shell");
  return target.toString();
}

export function buildAppFrameTarget(app: SpaceMountainAppCardV1, tenantId: string, mode: SurfaceModeV1, launchId: string): AppFrameTargetV1 {
  if (!app.installed || !app.enabled) throw new Error(`App ${app.appId} is not enabled for this tenant`);
  if (!app.surfaces.includes(mode)) throw new Error(`App ${app.appId} does not support ${mode}`);
  const deployedApp = ["streamweaver", "nebula-arcade", "hearmeout", "discord-stream-hub"].includes(app.appId);
  const parsed = new URL(deployedApp && mode === "shell" ? resolveShellAppLaunchUrl(app) : app.launchUrl);
  if (parsed.protocol !== "https:" && parsed.hostname !== "localhost" && parsed.hostname !== "127.0.0.1") throw new Error("Embedded app launch URL must use HTTPS");
  if (parsed.username || parsed.password) throw new Error("Embedded app launch URL may not contain credentials");
  return {
    url: parsed.toString(),
    allowedOrigin: parsed.origin,
    launch: {
      schemaVersion: 1,
      launchId: requireId(launchId, "launchId"),
      appId: app.appId,
      surfaceMode: mode,
      tenantId: requireId(tenantId, "tenantId"),
      requestedScopes: app.grantedScopes.filter((scope) => app.allowedScopes.includes(scope)),
    },
  };
}

export const DEFERRED_RUNTIME_SOURCES = Object.freeze([
  { id: "chat-gateway-live-chat", owner: "chat-gateway", presentation: "Commlink Live Chat", requiredForShell: false },
  { id: "stellar-core-inference", owner: "stellar-core-workers", presentation: "Stellar Core inference", requiredForShell: false },
  { id: "companion-device-relay", owner: "companion-mountainview", presentation: "Companion devices", requiredForShell: false },
]);

function joinApps(apps: Array<Record<string, unknown>>, installs: Array<Record<string, unknown>>): SpaceMountainAppCardV1[] {
  const installByApp = new Map(installs.map((item) => [String(item.appId ?? ""), item]));
  return apps.map((app) => {
    const appId = String(app.appId ?? "");
    const install = installByApp.get(appId);
    const allowedScopes = strings(app.allowedScopes);
    return {
      appId,
      name: String(app.name ?? appId),
      description: String(app.description ?? ""),
      version: String(app.version ?? ""),
      launchUrl: String(app.launchUrl ?? ""),
      ...(typeof app.iconUrl === "string" && app.iconUrl ? { iconUrl: app.iconUrl } : {}),
      surfaces: surfaceModes(app.surfaces),
      allowedScopes,
      installed: Boolean(install),
      enabled: Boolean(install?.enabled),
      grantedScopes: strings(install?.grantedScopes).filter((scope) => allowedScopes.includes(scope)),
    };
  }).sort((a, b) => a.name.localeCompare(b.name));
}

function source(failures: Map<string, string>, keys: string[]): SourceStateV1 {
  const messages = keys.map((key) => failures.get(key)).filter((value): value is string => Boolean(value));
  return messages.length ? { state: "degraded", detail: messages.join("; ") } : { state: "ready" };
}
function record(value: unknown) { return isRecord(value) ? value : undefined; }
function records(value: unknown) { return Array.isArray(value) ? value.filter(isRecord) : []; }
function commlinkRecipients(value: unknown): Array<{ userId: string; username: string; displayName: string }> {
  return records(value).flatMap((item) => typeof item.userId === "string" && typeof item.username === "string" && typeof item.displayName === "string"
    ? [{ userId: item.userId, username: item.username, displayName: item.displayName }]
    : []);
}
function isRecord(value: unknown): value is Record<string, unknown> { return Boolean(value) && typeof value === "object" && !Array.isArray(value); }
function strings(value: unknown) { return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []; }
function surfaceModes(value: unknown): SurfaceModeV1[] { const allowed = new Set<SurfaceModeV1>(["shell", "standalone", "overlay", "popout"]); return strings(value).filter((item): item is SurfaceModeV1 => allowed.has(item as SurfaceModeV1)); }
function isRestreamLogin(value: unknown): value is SpmtRestreamLoginStateV1 { return isRecord(value) && value.provider === "restream" && typeof value.configured === "boolean"; }
function isXp(value: unknown): value is { tenantId: string; userId: string; balance: number } { return isRecord(value) && typeof value.tenantId === "string" && typeof value.userId === "string" && typeof value.balance === "number"; }
function isPersonalUsage(value: unknown): value is PersonalUsageSummaryV1 { return isRecord(value) && value.schemaVersion === 1 && typeof value.userId === "string" && typeof value.period === "string" && isRecord(value.plan) && Array.isArray(value.resources); }
function tenantOutputs(value: unknown): SpaceMountainShellSnapshotV1["tenantOutputs"] | undefined { if (!isRecord(value) || value.schemaVersion !== 1 || typeof value.tenantId !== "string" || typeof value.editorUrl !== "string" || !isRecord(value.public) || !isRecord(value.personal) || typeof value.public.url !== "string" || typeof value.personal.url !== "string") return undefined; return value as unknown as NonNullable<SpaceMountainShellSnapshotV1["tenantOutputs"]>; }
function liveChatRecords(value: unknown) { return Array.isArray(value) ? value.filter((item): item is CommlinkLiveChatRecordV1 => isRecord(item) && item.schemaVersion === 1 && typeof item.tenantId === "string" && typeof item.messageId === "string") : []; }
function operationsLogs(value: unknown) { return Array.isArray(value) ? value.filter((item): item is OperationsLogV1 => isRecord(item) && item.schemaVersion === 1 && typeof item.id === "string" && typeof item.sourceAppId === "string") : []; }
function coderJobs(value: unknown) { return Array.isArray(value) ? value.filter((item): item is CoderJobV1 => isRecord(item) && item.schemaVersion === 1 && typeof item.id === "string" && typeof item.targetAppId === "string") : []; }
function coderDescriptor(value: unknown) { return isRecord(value) && value.schemaVersion === 1 && value.id === "spmt.operations.coder" ? value as unknown as CoderDescriptorV1 : null; }
function operationAccess(value: unknown) { return isRecord(value) ? { canReadLogs: value.canReadLogs === true, canReadCoder: value.canReadCoder === true, canInvokeCoder: value.canInvokeCoder === true } : { canReadLogs: false, canReadCoder: false, canInvokeCoder: false }; }
function sessionHasScope(value: unknown, required: string) { if (!isRecord(value) || !Array.isArray(value.scopes)) return false; const scopes=value.scopes.filter((item):item is string=>typeof item==="string");if(scopes.includes("*")||scopes.includes(required))return true;const parts=required.split(":");for(let index=parts.length-1;index>0;index-=1)if(scopes.includes(`${parts.slice(0,index).join(":")}:*`))return true;return false; }
function errorDetail(value: unknown) { return value instanceof Error ? value.message : String(value ?? "unknown error"); }
function requireId(value: string, name: string) { if (!value || value.trim() !== value || value.length > 200 || !/^[A-Za-z0-9._:@/-]+$/.test(value)) throw new Error(`${name} is invalid`); return value; }


function collectHumanReferenceInputs(liveChat:readonly CommlinkLiveChatRecordV1[],logs:readonly OperationsLogV1[]):HumanReferenceInputV1[]{
  const refs:HumanReferenceInputV1[]=[];
  for(const message of liveChat){
    refs.push({provider:message.provider,kind:"user",id:message.providerUserId,labelHint:message.displayName??message.username});
    refs.push({provider:message.provider,kind:"channel",id:message.channelId});
    refs.push({provider:message.provider,kind:"message",id:message.messageId,channelId:message.channelId,textHint:message.text});
  }
  for(const log of logs){refs.push(...discoverHumanReferencesInText(`${log.summary}\n${log.detail??""}`));}
  return [...new Map(refs.map(ref=>[humanReferenceKey(ref),ref])).values()];
}
function presentLiveChat(messages:readonly CommlinkLiveChatRecordV1[],refs:readonly HumanReferenceV1[]):CommlinkLiveChatRecordV1[]{
  return messages.map(message=>{const actor=refs.find(ref=>ref.kind==="user"&&ref.id===message.providerUserId),channel=refs.find(ref=>ref.kind==="channel"&&ref.id===message.channelId),providerMessage=refs.find(ref=>ref.kind==="message"&&ref.id===message.messageId);const context=[channel?.label,channel?.secondary].filter(Boolean).join(" · ");return {...message,presentation:{actor,channel,message:providerMessage},...(context?{__humanContext:context}:{})} as CommlinkLiveChatRecordV1;});
}
function presentOperationsLogs(logs:readonly OperationsLogV1[],refs:readonly HumanReferenceV1[]):OperationsLogV1[]{
  return logs.map(log=>({...log,presentation:{summary:humanizeTextWithReferences(log.summary,refs),...(log.detail?{detail:humanizeTextWithReferences(log.detail,refs)}:{})}} as OperationsLogV1));
}
