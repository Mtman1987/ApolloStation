import type { SpaceMountainShellSnapshotV1 } from "@spmt/spacemountain";
import { SpmtApiError, SpmtClient } from "@spmt/sdk";
import { saveRestreamLogin } from "@spmt/sdk/provider-identity";
import type { AppCatalogRegistrationV1, OperationsLogV1 } from "@spmt/contracts";
import { SpaceMountainShellController, buildAppFrameTarget, type SpaceMountainAppCardV1 } from "@spmt/spacemountain";
import { SpaceMountainShellUi } from "@spmt/spacemountain/ui";
import { SpaceMountainSessionRecoveryGate, classifySpaceMountainSessionFailure } from "./session-resilience.js";
import { createBrowserEcosystemEggCompletionQueue, EcosystemEggRetryCoordinator, reconcileEcosystemEggCompletions } from "./egg-completion-retry.js";

type Principal = { actorId: string; tenantIds: string[]; scopes: string[] };
// Capture browser-side failures from the real signed-in or signed-out session.
// Never read or transmit cookie values, localStorage values, form fields, or tokens.
const browserDiagnosticQueue: Array<Record<string, unknown>> = [];
let browserDiagnosticFlushScheduled = false;
function scrubBrowserDiagnostic(value: unknown): string {
  return String(value ?? "").slice(0, 3000)
    .replace(/https?:\/\/[^\s?#]+\?[^\s]*/gi, "[URL_WITH_QUERY_REDACTED]")
    .replace(/((?:token|secret|password|authorization|cookie|session)[\w-]*\s*[:=]\s*)[^\s,;]+/gi, "$1[REDACTED]")
    .replace(/eyJ[a-zA-Z0-9_-]{10,}\.[a-zA-Z0-9_-]{10,}(?:\.[a-zA-Z0-9_-]{10,})?/g, "[JWT_REDACTED]")
    .replace(/Bearer\s+[^\s]+/gi, "Bearer [REDACTED]");
}
function browserStorageKeyNames(kind: "local" | "session"): string[] {
  try {
    const storage = kind === "local" ? window.localStorage : window.sessionStorage;
    return Array.from({ length: storage.length }, (_, index) => storage.key(index)).filter((key): key is string => Boolean(key)).slice(0, 80);
  } catch { return ["[storage-unavailable]"]; }
}
function reportBrowserDiagnostic(type: string, detail: Record<string, unknown> = {}) {
  try {
    const entry = {
      type: scrubBrowserDiagnostic(type),
      timestamp: new Date().toISOString(),
      page: window.location.pathname,
      build: document.documentElement.dataset.buildSha ?? "unknown",
      userAgent: navigator.userAgent.slice(0, 240),
      // Names only: values (including session tokens) are deliberately never read.
      localStorageKeys: browserStorageKeyNames("local"),
      sessionStorageKeys: browserStorageKeyNames("session"),
      ...Object.fromEntries(Object.entries(detail).map(([key, value]) => [key, typeof value === "string" ? scrubBrowserDiagnostic(value) : value])),
    };
    browserDiagnosticQueue.push(entry);
    if (browserDiagnosticQueue.length > 20) browserDiagnosticQueue.shift();
    if (!browserDiagnosticFlushScheduled) {
      browserDiagnosticFlushScheduled = true;
      window.setTimeout(() => {
        browserDiagnosticFlushScheduled = false;
        const batch = browserDiagnosticQueue.splice(0, 20);
        if (!batch.length) return;
        const body = JSON.stringify({ events: batch });
        try {
          if (navigator.sendBeacon) navigator.sendBeacon("/sandbox/diagnostics/client", new Blob([body], { type: "application/json" }));
          else void fetch("/sandbox/diagnostics/client", { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body, keepalive: true }).catch(() => undefined);
        } catch { /* Diagnostics must never interfere with sign-in or app startup. */ }
      }, 150);
    }
  } catch { /* Diagnostics must never interfere with sign-in or app startup. */ }
}
window.addEventListener("error", (event) => {
  const target = event.target;
  if (target && target !== window) {
    const resource = target as HTMLElement;
    reportBrowserDiagnostic("resource-load-error", { tag: resource.tagName, source: scrubBrowserDiagnostic((resource as HTMLImageElement).src || (resource as HTMLScriptElement).src || (resource as HTMLLinkElement).href || "") });
    return;
  }
  reportBrowserDiagnostic("window-error", { message: event.message, source: event.filename, line: event.lineno, column: event.colno, stack: event.error instanceof Error ? event.error.stack : "" });
});
window.addEventListener("unhandledrejection", (event) => {
  const reason = event.reason;
  reportBrowserDiagnostic("unhandled-rejection", { message: reason instanceof Error ? reason.message : scrubBrowserDiagnostic(reason), stack: reason instanceof Error ? reason.stack : "" });
});
const originalConsoleError = console.error.bind(console);
console.error = (...args: unknown[]) => {
  originalConsoleError(...args);
  reportBrowserDiagnostic("console-error", { message: args.map((arg) => arg instanceof Error ? arg.stack || arg.message : typeof arg === "string" ? arg : Object.prototype.toString.call(arg)).join(" ").slice(0, 3000) });
};
const nativeBrowserFetch = window.fetch.bind(window);
window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
  let requestUrl: URL | undefined;
  let method = init?.method ?? "GET";
  try {
    requestUrl = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url, window.location.href);
    if (input instanceof Request && !init?.method) method = input.method;
  } catch { /* Keep the original fetch behavior for unusual request inputs. */ }
  try {
    const response = await nativeBrowserFetch(input, init);
    if (requestUrl?.origin === window.location.origin && requestUrl.pathname !== "/sandbox/diagnostics/client" && response.status >= 400) {
      reportBrowserDiagnostic("http-response-error", { method, path: requestUrl.pathname, status: response.status });
    }
    return response;
  } catch (error) {
    if (requestUrl?.origin === window.location.origin && requestUrl.pathname !== "/sandbox/diagnostics/client") {
      reportBrowserDiagnostic("network-request-failure", { method, path: requestUrl.pathname, message: error instanceof Error ? error.message : String(error) });
    }
    throw error;
  }
};
reportBrowserDiagnostic("client-start", { readyState: document.readyState });


const authView = element<HTMLElement>("auth-view");
const shellView = element<HTMLElement>("shell-view");
const shellRoot = element<HTMLElement>("spacemountain-root");
const authStatus = element<HTMLElement>("spmt-auth-status");
const developerDialog = element<HTMLDialogElement>("developer-dialog");
const closeDeveloperButton = element<HTMLButtonElement>("close-developer-console");
const developerForm = element<HTMLFormElement>("developer-form");
const manifestUrlInput = element<HTMLInputElement>("developer-manifest-url");
const manifestJsonInput = element<HTMLTextAreaElement>("developer-manifest-json");
const importManifestButton = element<HTMLButtonElement>("import-developer-manifest");
const loadJsonButton = element<HTMLButtonElement>("load-developer-json");
const loadCandidateButton = document.querySelector<HTMLButtonElement>("#load-candidate-example") ?? undefined;
const manifestPreview = element<HTMLElement>("developer-manifest-preview");
const acknowledgement = element<HTMLInputElement>("developer-acknowledgement");
const resetDeveloperButton = element<HTMLButtonElement>("reset-developer-form");
const registerDeveloperButton = element<HTMLButtonElement>("register-developer-app");
const loginForm = element<HTMLFormElement>("login-form");
const apolloLoginForm = element<HTMLFormElement>("apollo-login-form");
const createApolloAccountButton = element<HTMLButtonElement>("create-apollo-account");
const dialog = element<HTMLDialogElement>("record-dialog");
const dialogTitle = element<HTMLElement>("record-dialog-title");
const dialogBody = element<HTMLElement>("record-dialog-body");

const spmt = new SpmtClient({
  baseUrl: window.location.origin,
  appId: "spacemountain",
  fetchImpl: (input, init) => fetch(input, { ...init, credentials: "same-origin", ...(init?.signal ? {} : { signal: AbortSignal.timeout(12_000) }) }),
});
const controller = new SpaceMountainShellController(spmt);
let shellUi: SpaceMountainShellUi | undefined;
let currentPrincipal: Principal | undefined;
let loading = false;
let registryFingerprint = "";
let registeredAppIds = new Set<string>();
const sessionRecovery = new SpaceMountainSessionRecoveryGate();
const eggCompletions = createBrowserEcosystemEggCompletionQueue();
const eggRetries = new EcosystemEggRetryCoordinator(reconcileEggCompletions);

loginForm.addEventListener("submit", (event) => void submitLogin(event));
apolloLoginForm.addEventListener("submit", (event) => { event.preventDefault(); void submitApolloLogin(); });
createApolloAccountButton.addEventListener("click", () => void submitApolloRegistration());
const recoveryStart = element<HTMLDivElement>("apollo-recovery-start");
const recoveryPasswordPanel = element<HTMLFormElement>("apollo-recovery-password");
const recoveryDiscord = element<HTMLButtonElement>("apollo-recovery-discord");
const recoveryTwitch = element<HTMLButtonElement>("apollo-recovery-twitch");
const recoveryPasswordInput = element<HTMLInputElement>("apollo-recovery-password-value");
const recoveryPasswordConfirm = element<HTMLInputElement>("apollo-recovery-password-confirm");
const recoverySubmit = element<HTMLButtonElement>("apollo-recovery-submit");
const recoveryMessage = element<HTMLParagraphElement>("apollo-recovery-message");
const recoveryQuery = new URLSearchParams(window.location.search);
// The development door returns here with ?devDoorError=1 when the pair does
// not match; surface its inline error next to the door's own fields.
if (recoveryQuery.get("devDoorError") === "1") {
  const devDoorError = document.getElementById("dev-door-error");
  if (devDoorError) devDoorError.hidden = false;
}
// The SPMT sign-in road returns here with ?spmtError=<reason> when it cannot
// complete (for example session_required, when the authorize road needs a
// signed-in browser first); surface the reason inside the SPMT bridge form.
const spmtError = recoveryQuery.get("spmtError");
if (spmtError) {
  const spmtAuthError = document.getElementById("spmt-auth-error");
  if (spmtAuthError) {
    spmtAuthError.textContent = spmtError === "session_required"
      ? "Sign in with your Apollo account first — then the SPMT road completes on its own."
      : "The SPMT sign-in road could not complete. Sign in with your Apollo account instead.";
    spmtAuthError.hidden = false;
  }
}
let recoveryReady = recoveryQuery.get("recovery") === "verified";
const recoveryError = recoveryQuery.get("recoveryError");
const recoveryUsernameInput = apolloLoginForm.elements.namedItem("username") as HTMLInputElement | null;
const recoveryUsername = recoveryQuery.get("recoveryUsername");
const savedRecoveryUsername = sessionStorage.getItem("apollo-recovery-username");
if (recoveryUsername && recoveryUsernameInput) recoveryUsernameInput.value = recoveryUsername;
else if (savedRecoveryUsername && recoveryUsernameInput && !recoveryUsernameInput.value) recoveryUsernameInput.value = savedRecoveryUsername;
if (recoveryReady || recoveryError) sessionStorage.removeItem("apollo-recovery-username");
recoveryDiscord.addEventListener("click", () => startLinkedProviderRecovery("discord"));
recoveryTwitch.addEventListener("click", () => startLinkedProviderRecovery("twitch"));
recoveryPasswordPanel.addEventListener("submit", (event) => { event.preventDefault(); void submitLinkedProviderRecovery(); });
if (recoveryReady) {
  recoveryStart.hidden = true;
  recoveryPasswordPanel.hidden = false;
  recoveryMessage.textContent = "Discord or Twitch verified the identity linked to this Apollo username. Set your new password below.";
}
if (recoveryError && recoveryMessage) {
  const recoveryMessages: Record<string, string> = {
    invalid_state: "The recovery attempt expired or could not be verified. Start again with your Apollo username and linked provider.",
    provider_verification_failed: "The provider could not verify the account. Check the provider authorization and try again.",
    recovery_failed: "Apollo couldn't match that username to this linked provider, or the recovery attempt expired. Check the username and try again.",
  };
  recoveryMessage.textContent = recoveryMessages[recoveryError] ?? "Account recovery could not be completed. Check the username and try again.";
}

document.querySelectorAll<HTMLButtonElement>(".gate-tabs [data-tab]").forEach((tab) => tab.addEventListener("click", () => selectTab(tab.dataset.tab === "apollo" ? "apollo" : "spmt")));
selectTab("apollo");
closeDeveloperButton.addEventListener("click", () => developerDialog.close());
developerForm.addEventListener("input", (event) => { if (event.target !== acknowledgement) updateManifestPreview(); });
developerForm.addEventListener("submit", (event) => void registerDeveloperApp(event));
importManifestButton.addEventListener("click", () => void importDeveloperManifest());
loadJsonButton.addEventListener("click", () => void loadPastedManifest());
loadCandidateButton?.addEventListener("click", () => void loadCandidateExample());
resetDeveloperButton.addEventListener("click", () => resetDeveloperForm());
window.setInterval(() => void watchRegistry(), 20_000);
window.setInterval(() => void watchEvents(), 15_000);
window.setInterval(() => void watchWorkspace(), 5_000);
window.addEventListener("focus", () => { void watchWorkspace(); void retryEggCompletions(); });
window.addEventListener("online", () => void retryEggCompletions());
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") void retryEggCompletions(); });
let watchingWorkspace = false;
let watchingEvents = false;
async function watchWorkspace() {
  if (watchingWorkspace || !currentPrincipal || loading || document.visibilityState !== "visible") return;
  watchingWorkspace = true;
  try {
    const tenantId = currentPrincipal.tenantIds[0]!;
    const [workspace, outputs] = await Promise.all([spmt.getWorkspaceProfile(tenantId), spmt.getTenantOverlayOutputs(tenantId)]);
    shellUi?.updateWorkspace(workspace, outputs as SpaceMountainShellSnapshotV1["tenantOutputs"]);
  } catch { /* Keep the last authorized state through brief network failures. */ }
  finally { watchingWorkspace = false; }
}
window.addEventListener("spmt:easter-egg-complete", (event) => void recordEggCompletion(event as CustomEvent));

void boot();

async function boot() {
  // Node 1 remains the login destination. Use the existing SPMT session bridge
  // endpoint to verify identity and establish Apollo's browser session.
  await restoreShell();
}

async function restoreShell() {
  try {
    // First prove the browser retained the HttpOnly session cookie. This check
    // deliberately does not require an Apollo profile or tenant to exist.
    // Restore an existing full Apollo workspace session when one is available.
    await loadShell();
    sessionRecovery.authenticated();
    refreshOnceSignedIn();
  } catch (error) {
    if (sessionRecovery.canRecover(error)) { setStatus("Restoring the existing SPMT session…", "working"); await delay(750); return restoreShell(); }
    if (classifySpaceMountainSessionFailure(error) === "auth-rejected") {
      const recoveryAttempt = recoveryReady || new URLSearchParams(window.location.search).has("recoveryError");
      showAuth(recoveryReady
        ? "Your linked identity is verified. Set a new password to finish signing in."
        : recoveryAttempt
          ? "Recovery could not be completed. Check your Apollo username and try the provider already linked to it."
          : "No active Apollo session was found in this browser. You can recover your existing account with its linked Twitch or Discord identity.");
      return;
    }
    showSessionUnavailable(message(error));
  }
}

/**
 * Sign in with the user's existing SPMT session bridge. Apollo validates the
 * bearer token against SPMT and returns its normal HttpOnly browser session.
 */
async function submitLogin(event: SubmitEvent) {
  event.preventDefault();
  const button = loginForm.querySelector<HTMLButtonElement>('button[type="submit"]');
  const bridgeInput = loginForm.elements.namedItem("bridgeJson") as HTMLTextAreaElement | null;
  try {
    const bridgeJson = bridgeInput?.value.trim() ?? "";
    if (!bridgeJson) throw new Error("Paste your complete SPMT session bridge JSON.");
    if (bridgeJson.length > 30000) throw new Error("The SPMT session bridge JSON is too large.");
    let parsed: unknown;
    try { parsed = JSON.parse(bridgeJson); } catch { throw new Error("That is not valid JSON. Paste the complete SPMT session bridge response."); }
    if (!parsed || typeof parsed !== "object" || typeof (parsed as Record<string, unknown>).token !== "string") {
      throw new Error("The JSON must contain the SPMT token field.");
    }
    if (button) button.disabled = true;
    setStatus("Verifying your SPMT identity and opening your Apollo session…", "working");
    const response = await fetch("/v1/auth/session/bridge-login", {
      method: "POST", credentials: "same-origin", cache: "no-store",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ bridgeJson }), signal: AbortSignal.timeout(20000),
    });
    const payload = await response.json().catch(() => ({})) as Record<string, unknown>;
    if (!response.ok) throw new Error(typeof payload.message === "string" ? payload.message : "Apollo could not verify your SPMT session.");
    // Confirm the browser received the HttpOnly cookie and sends it back.
    if (!(await hasSavedSessionCookie())) throw new Error("SPMT validated your identity, but Apollo could not read the saved browser session cookie. Your JSON was not retained; retry the handoff.");
    if (bridgeInput) bridgeInput.value = "";
    await loadShell();
    sessionRecovery.authenticated();
    refreshOnceSignedIn();
  } catch (error) { setStatus(message(error), "error"); }
  finally { if (button) button.disabled = false; }
}

async function authRequest(path: string, input: Record<string, string>, form: HTMLFormElement) {
  const button = form.querySelector<HTMLButtonElement>("button[type=submit]");
  if (button) button.disabled = true;
  setStatus("Opening your Apollo session…", "working");
  try {
    const response = await spmtAuthRequest(path, input, path.endsWith("/login"));
    const payload = await response.json().catch(() => ({})) as Record<string, unknown>;
    if (!response.ok) throw new Error(typeof payload.message === "string" ? payload.message : typeof payload.error === "string" ? payload.error : `Request failed (${response.status})`);
    // Keep credentials in the form until the browser session and shell are both usable.
    // A successful /auth response alone does not prove that the browser received a usable cookie.
    await loadShell();
    refreshOnceSignedIn();
    form.querySelectorAll<HTMLInputElement>('input[type="password"]').forEach((node) => { node.value = ""; });
    sessionRecovery.authenticated();
  } finally {
    if (button) button.disabled = false;
  }
}

async function spmtAuthRequest(path: string, input: Record<string, string>, retry: boolean) {
  for (let attempt = 0; attempt < (retry ? 2 : 1); attempt += 1) {
    try {
      const response = await fetch(path, {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(input),
        signal: AbortSignal.timeout(12_000),
      });
      if (response.status < 500 || !retry || attempt > 0) return response;
    } catch (error) {
      if (!retry || attempt > 0) throw new Error("SPMT did not answer. Tap Enter SpaceMountain to try again.", { cause: error });
    }
    setStatus("SPMT is waking up; retrying sign-in once…", "working");
    await delay(750);
  }
  throw new Error("SPMT did not answer. Tap Enter SpaceMountain to try again.");
}

async function hasSavedSessionCookie(): Promise<boolean> {
  const response = await fetch("/v1/auth/session/check", {
    method: "GET", credentials: "same-origin", cache: "no-store",
    headers: { accept: "application/json" }, signal: AbortSignal.timeout(10000),
  });
  if (response.status === 401) return false;
  if (!response.ok) throw new Error("Apollo could not verify the saved browser session cookie.");
  const payload = await response.json().catch(() => ({})) as Record<string, unknown>;
  return payload.authenticated === true && payload.cookiePresent === true && payload.apolloValidated === true;
}

function showSavedSession() {
  shellView.hidden = true;
  authView.hidden = false;
  loginForm.hidden = true;
  setStatus("SPMT validated your identity, and Apollo saved your SPMT session in a secure browser cookie. Apollo read the cookie back and SPMT confirmed it is still valid. You should not need to paste the JSON again.", "working");
}

async function loadShell() {
  if (loading) return;
  loading = true;
  setStatus("Reading the local SPMT authority…", "working");
  try {
    const principal = parsePrincipal(await spmt.getSession());
    const snapshot = await controller.load({ tenantId: principal.tenantIds[0]!, userId: principal.actorId });
    registryFingerprint = registrySignature(snapshot.apps);
    registeredAppIds = new Set(snapshot.apps.map((app) => app.appId));
    currentPrincipal = principal;
    void retryEggCompletions();
    authView.hidden = true;
    shellView.hidden = false;
    if (shellUi) shellUi.update(snapshot);
    else shellUi = new SpaceMountainShellUi({
      root: shellRoot,
      snapshot,
      onInstallApp: (app) => void installApp(app),
      onLaunchApp: (app) => void launchApp(app),
      onOpenConversation: (conversation) => void openConversation(conversation),
      onSearchCommlink: (query) => void searchCommlink(query),
      onSendCommlinkMessage: (conversation, text) => sendCommlinkMessage(conversation, text),
      onComposeCommlinkMail: (recipientUserIds, subject, text) => composeCommlinkMail(recipientUserIds, subject, text),
      onCreateForumPost: async (title, body) => { await spmt.createCommlinkForumPost(principal.tenantIds[0]!, { title, body }); shellUi?.updateForumPosts(await fetchForumPosts(principal.tenantIds[0]!), true); },
      onCreateForumReply: async (postId, body) => { await spmt.createCommlinkForumReply(principal.tenantIds[0]!, postId, { body }); shellUi?.updateForumPosts(await fetchForumPosts(principal.tenantIds[0]!), true); },
      onEditForumPost: async (postId, title, body) => { await spmt.editCommlinkForumPost(principal.tenantIds[0]!, postId, { title, body }); shellUi?.updateForumPosts(await fetchForumPosts(principal.tenantIds[0]!), true); },
      onDeleteForumPost: async (postId) => { await spmt.deleteCommlinkForumPost(principal.tenantIds[0]!, postId); shellUi?.updateForumPosts(await fetchForumPosts(principal.tenantIds[0]!), true); },
      onEditForumReply: async (postId, replyId, body) => { await spmt.editCommlinkForumReply(principal.tenantIds[0]!, postId, replyId, body); shellUi?.updateForumPosts(await fetchForumPosts(principal.tenantIds[0]!), true); },
      onDeleteForumReply: async (postId, replyId) => { await spmt.deleteCommlinkForumReply(principal.tenantIds[0]!, postId, replyId); shellUi?.updateForumPosts(await fetchForumPosts(principal.tenantIds[0]!), true); },
      onMarkAllCommlinkRead: () => void markAllCommlinkRead(),
      onInvokeStella: (message, conversationId, routingPreference, remember) => void invokeStella(message, conversationId, routingPreference, remember),
      onExportStellarData: () => void exportStellarData(),
      onDeleteStellarData: () => void deleteStellarData(),
      onMarkNotificationRead: (notification) => void markNotificationRead(notification),
      onUnlinkProvider: (link) => void unlinkProvider(link),
      onSaveRestreamLogin: (input) => saveRestreamLoginCard(input),
      onSaveWorkspace: (expectedRevision, patch) => saveWorkspace(expectedRevision, patch),
      onPrepareCoderLog: (log) => void prepareCoderLog(log),
      onPrepareCoderPrompt: (appId, prompt) => void prepareCoderPrompt(appId, prompt),
      onIssueOverlayOutput: (appId, widgetId, personal) => void issueOverlayOutput(appId, widgetId, personal),
      onRevokeOverlayOutput: (grantId) => void revokeOverlayOutput(grantId),
      onSignOut: () => void logout(),
    }).mount();
    const query = new URLSearchParams(window.location.search);
    const providerLinked = query.get("providerLinked");
    const providerLinkError = query.get("providerLinkError");
    if (providerLinked) setStatus(`${providerLinked} is now linked to your SPMT identity.`, "ready");
    else if (providerLinkError) setStatus(providerLinkError, "error");
    else setStatus("SPMT session connected.", "ready");
    if (providerLinked || providerLinkError) {
      query.delete("providerLinked"); query.delete("providerLinkError");
      window.history.replaceState(null, "", `${window.location.pathname}${query.size ? `?${query}` : ""}${window.location.hash}`);
    }
    if (window.location.hash === "#developer-console" && principal.scopes.includes("apps:register") && !developerDialog.open) openDeveloperConsole();
  } finally {
    loading = false;
  }
}

function openDeveloperConsole() {
  if (!currentPrincipal?.scopes.includes("apps:register")) {
    setStatus("This account does not have apps:register permission.", "error");
    return;
  }
  updateManifestPreview();
  if (!developerDialog.open) developerDialog.showModal();
}

async function importDeveloperManifest() {
  const manifestUrl = manifestUrlInput.value.trim();
  if (!manifestUrl) return setStatus("Enter an HTTPS manifest URL first.", "error");
  importManifestButton.disabled = true;
  setStatus("Importing the developer manifest for review…", "working");
  try {
    const response = await fetch("/sandbox/developer/import-manifest", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ manifestUrl }),
    });
    const payload = await response.json().catch(() => ({})) as unknown;
    if (!response.ok) throw new Error(apiMessage(payload, `Manifest import failed (${response.status})`));
    loadManifestIntoForm(payload);
    setStatus("Manifest imported. Review every field before registering it.", "ready");
  } catch (error) { setStatus(message(error), "error"); }
  finally { importManifestButton.disabled = false; }
}

function loadPastedManifest() {
  try {
    if (!manifestJsonInput.value.trim()) throw new Error("Paste a manifest JSON object first.");
    loadManifestIntoForm(JSON.parse(manifestJsonInput.value));
    setStatus("Pasted manifest loaded. Review every field before registering it.", "ready");
  } catch (error) { setStatus(message(error), "error"); }
}

async function loadCandidateExample() {
  if (!loadCandidateButton) return;
  loadCandidateButton.disabled = true;
  setStatus("Loading the editable Nebula Arcade example…", "working");
  try {
    const response = await fetch("/sandbox/candidate-app", { credentials: "same-origin", cache: "no-store" });
    const payload = await response.json().catch(() => ({})) as unknown;
    if (!response.ok) throw new Error(apiMessage(payload, "The Nebula Arcade example manifest is unavailable."));
    loadManifestIntoForm(payload);
    setStatus("Nebula Arcade example loaded. Nothing has been registered yet.", "ready");
  } catch (error) { setStatus(message(error), "error"); }
  finally { loadCandidateButton.disabled = false; }
}

async function registerDeveloperApp(event: SubmitEvent) {
  event.preventDefault();
  if (!developerForm.reportValidity()) return;
  try {
    const manifest = manifestFromForm();
    if (!acknowledgement.checked) throw new Error("Review and acknowledge the exact registration payload first.");
    if (registeredAppIds.has(manifest.appId) && !window.confirm(`${manifest.appId} already exists. Submit this manifest as a pending update for review? The live version stays published until a reviewer publishes the update.`)) return;
    registerDeveloperButton.disabled = true;
    setStatus(`Submitting ${manifest.name} for review through the public SPMT SDK…`, "working");
    await spmt.registerApp(manifest);
    developerDialog.close();
    window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}`);
    await loadShell();
    setStatus(`${manifest.name} is submitted and pending review. It appears in Shipyard only after a reviewer publishes it.`, "ready");
  } catch (error) { setStatus(message(error), "error"); }
  finally { registerDeveloperButton.disabled = false; }
}

function loadManifestIntoForm(value: unknown) {
  const manifest = normalizeManifest(value);
  setNamedValue("appId", manifest.appId);
  setNamedValue("name", manifest.name);
  setNamedValue("description", manifest.description);
  setNamedValue("version", manifest.version);
  setNamedValue("launchUrl", manifest.launchUrl);
  setNamedValue("iconUrl", manifest.iconUrl ?? "");
  setNamedValue("allowedScopes", manifest.allowedScopes.join(", "));
  setNamedValue("status", manifest.status);
  developerForm.querySelectorAll<HTMLInputElement>('input[name="surfaces"]').forEach((input) => { input.checked = manifest.surfaces.includes(input.value as AppCatalogRegistrationV1["surfaces"][number]); });
  acknowledgement.checked = false;
  manifestJsonInput.value = JSON.stringify(manifest, null, 2);
  updateManifestPreview();
}

function resetDeveloperForm() {
  developerForm.reset();
  manifestUrlInput.value = "";
  manifestJsonInput.value = "";
  acknowledgement.checked = false;
  updateManifestPreview();
}

function updateManifestPreview() {
  try { manifestPreview.textContent = JSON.stringify(manifestFromForm(), null, 2); }
  catch (error) { manifestPreview.textContent = message(error); }
  acknowledgement.checked = false;
}

function manifestFromForm() {
  const data = new FormData(developerForm);
  return normalizeManifest({
    appId: data.get("appId"), name: data.get("name"), description: data.get("description"), version: data.get("version"),
    launchUrl: data.get("launchUrl"), iconUrl: data.get("iconUrl") || undefined, status: data.get("status"),
    allowedScopes: String(data.get("allowedScopes") ?? "").split(/[\s,]+/).filter(Boolean),
    surfaces: data.getAll("surfaces"),
  });
}

function normalizeManifest(value: unknown): AppCatalogRegistrationV1 {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("The manifest must be a JSON object.");
  const item = value as Record<string, unknown>;
  const appId = manifestText(item.appId, "appId", 200);
  if (!/^[A-Za-z0-9._:@/-]+$/.test(appId)) throw new Error("appId contains unsupported characters.");
  const name = manifestText(item.name, "name", 120);
  const description = manifestText(item.description, "description", 1000);
  const version = manifestText(item.version, "version", 80);
  const launchUrl = manifestUrl(item.launchUrl, "launchUrl");
  const iconUrl = item.iconUrl === undefined || item.iconUrl === "" ? undefined : manifestUrl(item.iconUrl, "iconUrl");
  const allowedScopes = manifestStringArray(item.allowedScopes, "allowedScopes").map((scope) => scope.trim()).filter(Boolean);
  if (allowedScopes.some((scope) => scope.length > 120 || !/^[A-Za-z0-9.*:_-]+$/.test(scope))) throw new Error("allowedScopes contains an invalid scope.");
  const surfaces = manifestStringArray(item.surfaces, "surfaces");
  const allowedSurfaces = ["shell", "standalone", "overlay", "popout"] as const;
  if (!surfaces.length || surfaces.some((surface) => !allowedSurfaces.includes(surface as typeof allowedSurfaces[number]))) throw new Error("Choose at least one valid app surface.");
  if (item.status !== "active" && item.status !== "disabled") throw new Error("status must be active or disabled.");
  return { appId, name, description, version, launchUrl, ...(iconUrl ? { iconUrl } : {}), allowedScopes: [...new Set(allowedScopes)].sort(), surfaces: [...new Set(surfaces)] as AppCatalogRegistrationV1["surfaces"], status: item.status };
}

function manifestText(value: unknown, name: string, max: number) {
  if (typeof value !== "string" || !value.trim() || value.trim() !== value || value.length > max) throw new Error(`${name} is required and must be at most ${max} characters.`);
  return value;
}

function manifestStringArray(value: unknown, name: string) {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) throw new Error(`${name} must be an array of strings.`);
  return value as string[];
}

function manifestUrl(value: unknown, name: string) {
  const text = manifestText(value, name, 2048);
  let url: URL;
  try { url = new URL(text); } catch { throw new Error(`${name} must be an absolute URL.`); }
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (url.protocol !== "https:" && !local) throw new Error(`${name} must use HTTPS outside localhost.`);
  if (url.username || url.password) throw new Error(`${name} may not contain embedded credentials.`);
  return url.toString();
}

function setNamedValue(name: string, value: string) {
  const field = developerForm.elements.namedItem(name);
  if (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement || field instanceof HTMLSelectElement) field.value = value;
}

async function installApp(app: SpaceMountainAppCardV1) {
  const principal = requirePrincipal();
  const scopeText = app.allowedScopes.length ? app.allowedScopes.join(", ") : "no delegated scopes";
  if (!window.confirm(`Install ${app.name} in your SpaceMountain workspace with ${scopeText}?`)) return;
  setStatus(`Installing ${app.name} through the public SPMT SDK…`, "working");
  try {
    await controller.installApp(principal.tenantIds[0]!, app.appId, app.allowedScopes);
    await loadShell();
    if (app.surfaces.includes("shell")) shellUi?.openAppId(app.appId);
  } catch (error) { setStatus(message(error), "error"); }
}

async function launchApp(app: SpaceMountainAppCardV1) {
  try {
    const principal = requirePrincipal();
    // A listed app the tenant has not installed yet (fresh account, new
    // catalog entry) installs in place and opens inside the shell instead of
    // throwing "not enabled" or bouncing to a standalone page.
    if (!app.installed) {
      setStatus(`Installing ${app.name}…`, "working");
      await controller.installApp(principal.tenantIds[0]!, app.appId, app.allowedScopes);
      await loadShell();
      if (app.surfaces.includes("shell")) { shellUi?.openAppId(app.appId); return; }
      app = { ...app, installed: true, enabled: true, grantedScopes: app.allowedScopes };
    }
    if (!app.enabled) throw new Error(`${app.name} is disabled for this workspace. Reinstall it from Shipyard to enable it.`);
    if (app.surfaces.includes("shell")) { shellUi?.openAppId(app.appId); return; }
    const mode = app.surfaces.includes("standalone") ? "standalone" : app.surfaces[0];
    if (!mode) throw new Error(`${app.name} has no launch surface`);
    const target = buildAppFrameTarget(app, principal.tenantIds[0]!, mode, crypto.randomUUID());
    // Navigate directly so mobile browsers and popup policies cannot swallow app launches.
    // The destination receives only its own matching HttpOnly cookie automatically;
    // its existing session validator remains responsible for authentication.
    window.location.assign(target.url);
  } catch (error) { setStatus(message(error), "error"); }
}

async function openConversation(conversation: Record<string, unknown>) {
  const principal = requirePrincipal();
  const id = typeof conversation.id === "string" ? conversation.id : "";
  if (!id) return;
  setStatus("Loading Commlink messages…", "working");
  try {
    await controller.markCommlinkConversationRead(principal.tenantIds[0]!, id);
    const messages = await controller.loadConversationMessages(principal.tenantIds[0]!, id) as Array<Record<string, unknown>>;
    dialogTitle.textContent = typeof conversation.title === "string" ? conversation.title : "Commlink conversation";
    dialogBody.replaceChildren(...messages.map(messageCard));
    if (!messages.length) dialogBody.append(textBlock("No messages yet."));
    const reply = conversationReplyForm(conversation, principal.actorId);
    if (reply) dialogBody.append(reply);
    if (!dialog.open) dialog.showModal();
    setStatus("SpaceMountain connected · Commlink data synced from SPMT.", "ready");
  } catch (error) { setStatus(message(error), "error"); }
}

async function searchCommlink(query: string) {
  const principal = requirePrincipal();
  setStatus(`Searching canonical Commlink history for “${query}”…`, "working");
  try {
    const results = await controller.searchCommlink(principal.tenantIds[0]!, query, principal.actorId) as Array<Record<string, unknown>>;
    dialogTitle.textContent = `Commlink search · ${query}`;
    dialogBody.replaceChildren(...results.map(messageCard));
    if (!results.length) dialogBody.append(textBlock("No matching messages."));
    if (!dialog.open) dialog.showModal();
    setStatus(`${results.length} canonical message match${results.length === 1 ? "" : "es"}.`, "ready");
  } catch (error) { setStatus(message(error), "error"); }
}

async function sendCommlinkMessage(conversation: Record<string, unknown>, text: string) {
  const principal = requirePrincipal();
  if (typeof conversation.shadowRoomId === "string") {
    try {
      await spmt.sendCommlinkShadowMessage(principal.tenantIds[0]!, conversation.shadowRoomId, text, `shadow-${crypto.randomUUID()}`);
      await loadShell();
      setStatus("Message delivered to your shadow room.", "ready");
      return;
    } catch (error) { setStatus(message(error), "error"); throw error; }
  }
  const conversationId = typeof conversation.id === "string" ? conversation.id : "";
  const recipients = Array.isArray(conversation.participantUserIds) ? conversation.participantUserIds.filter((item): item is string => typeof item === "string" && item !== principal.actorId) : [];
  if (!conversationId || !recipients.length) throw new Error("Choose a conversation you can reply to.");
  setStatus("Sending through the canonical Commlink contract…", "working");
  try {
    await controller.sendCommlinkMessage(principal.tenantIds[0]!, conversationId, recipients, text);
    await loadShell();
    setStatus("Message stored in canonical Commlink history.", "ready");
  } catch (error) { setStatus(message(error), "error"); throw error; }
}

async function composeCommlinkMail(recipientUserIds: string[], subject: string, text: string) {
  const principal = requirePrincipal();
  setStatus("Sending private mail through Commlink…", "working");
  try {
    await controller.composeCommlinkMail(principal.tenantIds[0]!, recipientUserIds, text, `commlink-mail-${crypto.randomUUID()}`, subject || undefined);
    await loadShell();
    setStatus("Private Commlink mail sent.", "ready");
  } catch (error) { setStatus(message(error), "error"); throw error; }
}

async function markAllCommlinkRead() {
  const principal = requirePrincipal();
  setStatus("Updating private Commlink read state…", "working");
  try {
    await controller.markAllCommlinkRead(principal.tenantIds[0]!);
    await loadShell();
    setStatus("All Commlink conversations marked read.", "ready");
  } catch (error) { setStatus(message(error), "error"); }
}

async function invokeStella(prompt: string, conversationId: string, routingPreference: "automatic" | "hosted" | "companion", remember: boolean) {
  const principal = requirePrincipal();
  setStatus("Stella is thinking through Stellar Core…", "working");
  let turn: HTMLElement | undefined;
  try {
    const tenantId = principal.tenantIds[0]!;
    const result = await controller.invokeStella(tenantId, principal.actorId, prompt, conversationId, `stella-${crypto.randomUUID()}`, routingPreference, remember) as Record<string, unknown>;
    if (result.status === "unavailable") {
      const reason = typeof result.reason === "string" ? result.reason : "Stellar Core is unavailable.";
      appendAssistantTurn(prompt, reason, "unavailable");
      return setStatus(`Stella unavailable · ${reason}`, "error");
    }
    if (typeof result.jobId !== "string") throw new Error("Stellar Core accepted the request without a job identifier");
    const queued = typeof result.fallbackReason === "string" ? `${result.fallbackReason} Request queued.` : "Request queued through Stellar Core.";
    turn = appendAssistantTurn(prompt, queued, "queued");
    void spmt.getPersonalUsage(tenantId).then((usage) => shellUi?.updatePersonalUsage(usage)).catch(() => undefined);
    await pollStellaJob(tenantId, result.jobId, turn);
  } catch (error) {
    const detail = message(error);
    if (turn) renderAssistantTurn(turn, detail, "failed"); else appendAssistantTurn(prompt, detail, "failed");
    setStatus(`Stella unavailable · ${detail}`, "error");
  }
}

async function exportStellarData() {
  const principal = requirePrincipal(), tenantId = principal.tenantIds[0]!;
  try { const value = await controller.exportMyStellarData(tenantId); const blob = new Blob([JSON.stringify(value, null, 2)], { type: "application/json" }); const url = URL.createObjectURL(blob); const anchor = document.createElement("a"); anchor.href = url; anchor.download = `stellar-data-${new Date().toISOString().slice(0, 10)}.json`; anchor.click(); URL.revokeObjectURL(url); setStatus("Your private Stella data export is ready.", "ready"); } catch (error) { setStatus(message(error), "error"); }
}

async function deleteStellarData() {
  if (!window.confirm("Delete your Stella prompts, answers, and personal Stellar context? This cannot be undone.")) return;
  const principal = requirePrincipal(), tenantId = principal.tenantIds[0]!;
  try { await controller.deleteMyStellarData(tenantId); setStatus("Your private Stella data was deleted.", "ready"); await loadShell(); } catch (error) { setStatus(message(error), "error"); }
}

function appendAssistantTurn(prompt: string, detail: string, state: string) {
  const history = shellRoot.querySelector<HTMLElement>("[data-stella-history]");
  if (!history) return undefined;
  const user = document.createElement("p"); user.innerHTML = `<b>You</b> · ${escapeText(prompt)}`;
  const stella = document.createElement("p"); renderAssistantTurn(stella, detail, state);
  history.append(user, stella);
  return stella;
}

async function pollStellaJob(tenantId: string, jobId: string, turn: HTMLElement | undefined) {
  const deadline = Date.now() + 10 * 60_000;
  while (Date.now() < deadline) {
    const job = await spmt.getExecutionJob(tenantId, jobId);
    if (job.state === "succeeded") {
      const detail = job.result?.kind === "stellar-chat-result.v1" && typeof job.result.text === "string" ? job.result.text : "Stellar Core completed without a valid assistant result.";
      if (turn) renderAssistantTurn(turn, detail, typeof job.result?.text === "string" ? "complete" : "failed");
      setStatus(typeof job.result?.text === "string" ? "Stella completed the request." : detail, typeof job.result?.text === "string" ? "ready" : "error");
      return;
    }
    if (["failed", "dead-letter", "cancelled"].includes(job.state)) {
      const detail = job.error?.message ?? `Stellar Core job ${job.state}.`;
      if (turn) renderAssistantTurn(turn, detail, job.state);
      setStatus(`Stella · ${job.state}: ${detail}`, "error");
      return;
    }
    const detail = job.progress?.message ?? (job.state === "queued" && job.error?.retryable ? "The worker is retrying this request." : "Waiting for a Stellar Core worker…");
    if (turn) renderAssistantTurn(turn, detail, job.progress ? `${Math.round(job.progress.percent)}%` : job.state);
    await new Promise((done) => window.setTimeout(done, 1_000));
  }
  if (turn) renderAssistantTurn(turn, "This request is still queued. Its durable job remains available after you leave this page.", "still running");
  setStatus("Stella is still working on the durable request.", "working");
}

function renderAssistantTurn(node: HTMLElement, detail: string, state: string) {
  node.replaceChildren();
  const name = document.createElement("b"); name.textContent = "Stella";
  const status = document.createElement("small"); status.textContent = state;
  node.append(name, document.createTextNode(` · ${detail} `), status);
}

async function recordEggCompletion(event: CustomEvent) {
  const principal = requirePrincipal();
  const egg = event.detail?.egg;
  if (egg !== "blackHole" && egg !== "rocket" && egg !== "signal") return;
  const tenantId = principal.tenantIds[0]!;
  eggCompletions.enqueue({ tenantId, userId: principal.actorId, egg });
  setStatus(`Retaining ${egg} discovery in canonical SPMT state…`, "working");
  await retryEggCompletions();
}

function retryEggCompletions() { return eggRetries.retry(); }

async function reconcileEggCompletions() {
  const principal = currentPrincipal;
  if (!principal?.tenantIds[0]) return;
  const account = { tenantId: principal.tenantIds[0], userId: principal.actorId };
  if (!eggCompletions.forAccount(account.tenantId, account.userId).length) return;
  const isCurrent = () => currentPrincipal?.actorId === account.userId && currentPrincipal.tenantIds[0] === account.tenantId;
  try {
    const result = await reconcileEcosystemEggCompletions({ queue: eggCompletions, account, isCurrent, api: spmt });
    if (!result || !isCurrent()) return;
    setStatus(result.pending ? "Discovery is waiting for canonical confirmation." : result.all ? "All three signals retained · Lord Puzzler unlocked." : `${result.eggs.join(", ")} discovery retained.`, result.pending ? "working" : "ready");
  } catch {
    if (isCurrent()) setStatus("Discovery is waiting for canonical confirmation · retrying for this account.", "working");
  }
}

function conversationReplyForm(conversation: Record<string, unknown>, actorId: string) {
  const recipients = Array.isArray(conversation.participantUserIds) ? conversation.participantUserIds.filter((item): item is string => typeof item === "string" && item !== actorId) : [];
  const conversationId = typeof conversation.id === "string" ? conversation.id : "";
  if (!conversationId || !recipients.length) return undefined;
  const form = document.createElement("form");
  form.className = "dialog-reply";
  const textarea = document.createElement("textarea");
  textarea.name = "reply";
  textarea.required = true;
  textarea.maxLength = 8000;
  textarea.placeholder = "Reply to this conversation";
  const button = document.createElement("button");
  button.type = "submit";
  button.textContent = "Send reply";
  form.append(textarea, button);
  form.addEventListener("submit", (event) => void (async () => {
    event.preventDefault();
    const principal = requirePrincipal();
    const text = textarea.value.trim();
    if (!text) return;
    button.disabled = true;
    setStatus("Sending through the public SPMT Commlink contract…", "working");
    try {
      await controller.sendCommlinkMessage(principal.tenantIds[0]!, conversationId, recipients, text);
      await openConversation(conversation);
      setStatus("Reply stored in canonical Commlink history.", "ready");
    } catch (error) { setStatus(message(error), "error"); }
    finally { button.disabled = false; }
  })());
  return form;
}

async function markNotificationRead(notification: Record<string, unknown>) {
  const principal = requirePrincipal();
  const id = typeof notification.id === "string" ? notification.id : "";
  if (!id) return;
  try {
    await controller.markNotificationRead(principal.tenantIds[0]!, id, principal.actorId);
    await loadShell();
  } catch (error) { setStatus(message(error), "error"); }
}

async function unlinkProvider(link: Record<string, unknown>) {
  const provider = typeof link.provider === "string" ? link.provider : "";
  const providerUserId = typeof link.providerUserId === "string" ? link.providerUserId : typeof link.provider_user_id === "string" ? link.provider_user_id : "";
  if (!provider || !providerUserId) return;
  if (!window.confirm(`Unlink ${provider} account ${providerUserId}? You may lose that sign-in path until it is verified and linked again.`)) return;
  setStatus(`Unlinking ${provider} through the public SPMT identity contract…`, "working");
  try {
    await controller.unlinkProvider(provider, providerUserId);
    await loadShell();
    setStatus(`${provider} account unlinked from this SPMT identity.`, "ready");
  } catch (error) { setStatus(message(error), "error"); }
}

async function saveRestreamLoginCard(input: { email: string; password: string; totpSecret?: string }) {
  const principal = requirePrincipal();
  const tenantId = principal.tenantIds[0]!;
  setStatus("Saving the Restream sign-in…", "working");
  try {
    await saveRestreamLogin(spmt, tenantId, input);
    await loadShell();
    setStatus("Restream sign-in saved. The Lounge keeper will use it the next time it starts.", "ready");
    return true;
  } catch (error) { setStatus(message(error), "error"); return false; }
}

async function saveWorkspace(expectedRevision: number, patch: Record<string, unknown>) {
  const principal = requirePrincipal();
  const tenantId = principal.tenantIds[0]!;
  setStatus("Saving the canonical SPMT workspace…", "working");
  try {
    try {
      await controller.saveWorkspace(tenantId, expectedRevision, patch);
    } catch (error) {
      if (!(error instanceof SpmtApiError) || ![409, 502, 503].includes(error.status)) throw error;
      const reconnecting = error.status === 502 || error.status === 503;
      setStatus(reconnecting ? "SPMT is reconnecting inside the Sprite; retrying the theme save…" : "Workspace changed in another ecosystem surface; reconciling the latest revision…", "working");
      if (reconnecting) await new Promise((done) => window.setTimeout(done, 750));
      const current = await spmt.getWorkspaceProfile(tenantId);
      const currentRevision = typeof current.revision === "number" ? current.revision : Number.NaN;
      if (!Number.isInteger(currentRevision) || currentRevision < 1) throw new Error("The latest workspace revision could not be read. Refresh and try again.");
      try {
        await controller.saveWorkspace(tenantId, currentRevision, patch);
      } catch (retryError) {
        if (retryError instanceof SpmtApiError && retryError.status === 409) throw new Error("The workspace changed again while saving. Refresh and submit the theme once more.");
        if (retryError instanceof SpmtApiError && [502, 503].includes(retryError.status)) throw new Error("SPMT is still restarting inside the Sprite. Wait a moment and save the theme again.");
        throw retryError;
      }
    }
    await loadShell();
    setStatus("Workspace saved once and published for every authorized app.", "ready");
    return true;
  } catch (error) { setStatus(message(error), "error"); return false; }
}

async function prepareCoderLog(log: OperationsLogV1) {
  const principal = requirePrincipal();
  if (!window.confirm(`Prepare a Rotator coder job for ${log.sourceAppId}? This stores a bounded evidence draft only; it does not change code or deploy.`)) return;
  setStatus(`Preparing a scoped coder draft for ${log.sourceAppId}…`, "working");
  const prompt = `Investigate this ${log.level} operational record from ${log.sourceAppId}. Determine the likely root cause, propose the smallest safe fix, and identify the tests required. Do not deploy or change production.`;
  try {
    const result = await controller.prepareCoderDraft(principal.tenantIds[0]!, log.sourceAppId, prompt, [log.id], `coder-draft-${log.id}`);
    await loadShell();
    setStatus(result.job.state === "queued" ? "Coder job queued through the Rotator contract." : "Coder evidence saved as a draft; no worker or code mutation occurred.", result.job.state === "queued" ? "ready" : "working");
  } catch (error) { setStatus(message(error), "error"); }
}

async function prepareCoderPrompt(appId: string, prompt: string) {
  const principal = requirePrincipal();
  setStatus(`Preparing a scoped Coder job for ${appId}…`, "working");
  try {
    const result = await controller.prepareCoderDraft(principal.tenantIds[0]!, appId, prompt, [], `coder-chat-${crypto.randomUUID()}`);
    await loadShell();
    setStatus(result.job.state === "queued" ? "Coder accepted the job." : "Coder saved the job as a draft; the Rotator worker is not connected yet.", result.job.state === "queued" ? "ready" : "working");
  } catch (error) { setStatus(message(error), "error"); }
}

async function issueOverlayOutput(appId: string, widgetId: string, personal: boolean) {
  const principal = requirePrincipal();
  if (!currentPrincipal?.scopes.includes("overlay:outputs:write")) return setStatus("Only the ecosystem owner can issue browser-source URLs.", "error");
  setStatus(`Issuing a ${personal ? "personal" : "public"} browser-source URL…`, "working");
  try {
    const issued = await controller.issueOverlayOutput(principal.tenantIds[0]!, appId, widgetId, personal ? principal.actorId : undefined);
    const browserSourceUrl = issued.browserSourceUrl;
    dialogTitle.textContent = "Overlay browser-source URL";
    dialogBody.replaceChildren(textBlock(browserSourceUrl || "The URL was issued but was not returned by the server."));
    if (browserSourceUrl) {
      const copy = document.createElement("button"); copy.textContent = "Copy URL"; copy.addEventListener("click", () => void navigator.clipboard.writeText(browserSourceUrl)); dialogBody.append(copy);
    }
    if (!dialog.open) dialog.showModal();
    await loadShell();
    setStatus("Browser-source URL issued by SpaceMountain. Copy it now; the secret token is shown only once.", "ready");
  } catch (error) { setStatus(message(error), "error"); }
}

async function revokeOverlayOutput(grantId: string) {
  const principal = requirePrincipal();
  if (!grantId || !window.confirm("Revoke this browser-source URL? Existing OBS/browser sources will stop loading it.")) return;
  try { await controller.revokeOverlayOutput(principal.tenantIds[0]!, grantId); await loadShell(); setStatus("Browser-source URL revoked.", "ready"); }
  catch (error) { setStatus(message(error), "error"); }
}

async function logout() {
  try {
    const response = await fetch("/auth/logout", { method: "POST", credentials: "same-origin", cache: "no-store" });
    if (!response.ok) throw new Error(`Sign-out failed (${response.status}). Your Apollo session is still active; please retry.`);
    sessionRecovery.beginLogout();
    shellUi?.destroy();
    shellUi = undefined;
    currentPrincipal = undefined;
    registryFingerprint = "";
    registeredAppIds.clear();
    developerDialog.close();
    window.history.replaceState(null, "", "/");
    showAuth("Signed out.");
  } catch (error) {
    setStatus(error instanceof Error ? error.message : "Sign-out could not complete. Please retry.", "error");
  }
}

async function fetchForumPosts(tenantId:string){const result=await spmt.listCommlinkForumPosts(tenantId,{limit:50});const details=await Promise.all(result.posts.slice(0,4).map(async post=>({...post,replies:(await spmt.getCommlinkForumPost(tenantId,post.id)).replies})));return [...details,...result.posts.slice(4)];}

async function watchEvents() {
  if (!currentPrincipal || loading || watchingEvents || document.visibilityState !== "visible") return;
  watchingEvents = true;
  try {
    const tenantId = currentPrincipal.tenantIds[0]!;
    const [eventsResult, forumResult] = await Promise.allSettled([spmt.listEvents(tenantId, { limit: 100 }), fetchForumPosts(tenantId)]);
    if (eventsResult.status === "fulfilled") shellUi?.updateEvents(eventsResult.value);
    if (forumResult.status === "fulfilled") shellUi?.updateForumPosts(forumResult.value);
  } catch { /* Retain the last authorized feed through brief event-service interruptions. */ }
  finally { watchingEvents = false; }
}
async function watchRegistry() {
  if (!currentPrincipal || loading || document.visibilityState !== "visible") return;
  try {
    const apps = await spmt.listApps();
    const next = registrySignature(apps);
    if (next !== registryFingerprint) {
      setStatus("SPMT published a registry change · refreshing Shipyard…", "working");
      await loadShell();
    }
  } catch (error) {
    setStatus(`Registry watch degraded · ${message(error)}`, "error");
  }
}

function showAuth(detail: string) {
  shellView.hidden = true;
  authView.hidden = false;
  authView.dataset.mode = "signin";
  // A missing session is the expected starting point for recovery. Show the
  // Apollo account tab first so the provider-recovery actions are immediately visible;
  // the SPMT bridge remains available as an explicit alternate sign-in method.
  selectTab("apollo");
  setStatus(detail, detail.toLowerCase().includes("error") ? "error" : "working");
  reportBrowserDiagnostic("auth-gate-shown", { mode: authView.dataset.mode, bridgeFormVisible: !loginForm.hidden });
}

function showSessionUnavailable(detail: string) {
  // Never strand the browser with both views hidden when session restoration fails.
  // Keep the login/recovery UI available and show the actual failure detail.
  showAuth(`SPMT session restoration failed. Your saved session was not cleared. ${detail}`);
}

function parsePrincipal(value: Record<string, unknown>): Principal {
  const actorId = typeof value.actorId === "string" ? value.actorId : "";
  const tenantIds = Array.isArray(value.tenantIds) ? value.tenantIds.filter((item): item is string => typeof item === "string" && Boolean(item)) : [];
  const scopes = Array.isArray(value.scopes) ? value.scopes.filter((item): item is string => typeof item === "string" && Boolean(item)) : [];
  if (!actorId || !tenantIds.length) throw new Error("The SPMT session has no user or tenant.");
  return { actorId, tenantIds, scopes };
}

function redirectToRequestedApp(): boolean {
  const raw = new URLSearchParams(window.location.search).get("return");
  if (!raw) return false;
  let target: URL;
  try { target = new URL(raw, window.location.origin); } catch { return false; }
  if (target.origin !== window.location.origin || !/^\/apps\/(?:streamweaver|discord-stream-hub|hearmeout)(?:\/|$)/.test(target.pathname)) return false;
  window.location.replace(`${target.pathname}${target.search}${target.hash}`);
  return true;
}

// Once signed in, refresh the page one time so it boots from the new cookie, then
// the gate disappears on the next load. The flag stops a reload loop.
const GATE_HANDOFF_KEY = "spmt-gate-handoff";
function refreshOnceSignedIn() {
  if (redirectToRequestedApp()) return;
  if (sessionStorage.getItem(GATE_HANDOFF_KEY)) { sessionStorage.removeItem(GATE_HANDOFF_KEY); return; }
  sessionStorage.setItem(GATE_HANDOFF_KEY, "1");
  authView.hidden = false;
  authView.dataset.mode = "working";
  setStatus("Signed in · refreshing your ecosystem…", "working");
  window.setTimeout(() => window.location.reload(), 500);
}

async function submitApolloLogin() {
  try { await authRequest("/auth/login", authInput(apolloLoginForm), apolloLoginForm); }
  catch (error) {
    const detail = message(error);
    if (detail.toLowerCase().includes("valid local password") || (error instanceof SpmtApiError && error.status === 401)) {
      recoveryStart.hidden = false;
      recoveryMessage.textContent = "Enter your Apollo username above, then choose the Discord or Twitch identity already linked to it.";
      setStatus("This account needs a local password. Verify the Discord or Twitch account already linked to it to set one.", "working");
      recoveryStart.scrollIntoView({ behavior: "smooth", block: "center" });
      recoveryDiscord.focus({ preventScroll: true });
      return;
    }
    setStatus(detail, "error");
  }
}

function startLinkedProviderRecovery(provider: "discord" | "twitch") {
  const username = recoveryUsernameInput?.value.trim() ?? "";
  if (!username) {
    recoveryMessage.textContent = "Enter your Apollo username above first.";
    recoveryUsernameInput?.focus();
    return;
  }
  sessionStorage.setItem("apollo-recovery-username", username);
  const query = new URLSearchParams({ provider, username });
  window.location.assign(`/v1/auth/linked-provider-recovery/start?${query.toString()}`);
}

async function submitLinkedProviderRecovery() {
  const username = recoveryUsernameInput?.value.trim() ?? "";
  const password = recoveryPasswordInput.value;
  const confirmation = recoveryPasswordConfirm.value;
  if (!username) { recoveryMessage.textContent = "Enter your Apollo username above."; recoveryUsernameInput?.focus(); return; }
  if (password.length < 12) { recoveryMessage.textContent = "Use a password with at least 12 characters."; recoveryPasswordInput.focus(); return; }
  if (password !== confirmation) { recoveryMessage.textContent = "Those passwords do not match."; recoveryPasswordConfirm.focus(); return; }
  recoverySubmit.disabled = true;
  setStatus("Setting your Apollo password and opening your session…", "working");
  try {
    const response = await fetch("/v1/auth/linked-provider-recovery/password", {
      method: "POST", credentials: "same-origin", cache: "no-store",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ username, password }),
      signal: AbortSignal.timeout(20_000),
    });
    const payload = await response.json().catch(() => ({})) as Record<string, unknown>;
    if (!response.ok) throw new Error(typeof payload.message === "string" ? payload.message : "Apollo could not complete account recovery. Start again with your linked provider.");
    if (!(await hasSavedSessionCookie())) throw new Error("Apollo set the password but could not verify the new browser session. Retry sign-in with your new password.");
    await loadShell();
    sessionRecovery.authenticated();
    const returnTo = new URLSearchParams(window.location.search).get("return");
    window.history.replaceState(null, "", returnTo ? `/?return=${encodeURIComponent(returnTo)}` : "/");
    recoveryPasswordInput.value = "";
    recoveryPasswordConfirm.value = "";
    refreshOnceSignedIn();
  } catch (error) {
    const detail = message(error);
    recoveryMessage.textContent = detail;
    // A verified recovery ticket is single-use and may expire or be revoked
    // before password submission. Restore provider selection so the user can
    // retry without being trapped behind the stale ?recovery=verified URL.
    recoveryPasswordPanel.hidden = true;
    recoveryStart.hidden = false;
    recoveryReady = false;
    recoveryPasswordInput.value = "";
    recoveryPasswordConfirm.value = "";
    sessionStorage.setItem("apollo-recovery-username", username);
    const recoveryUrl = new URL(window.location.href);
    recoveryUrl.searchParams.delete("recovery");
    recoveryUrl.searchParams.delete("recoveryUsername");
    recoveryUrl.searchParams.delete("recoveryError");
    window.history.replaceState(null, "", `${recoveryUrl.pathname}${recoveryUrl.search}${recoveryUrl.hash}`);
    setStatus(detail, "error");
  } finally {
    recoverySubmit.disabled = false;
  }
}

async function submitApolloRegistration() {
  try {
    const input = authInput(apolloLoginForm);
    await authRequest("/auth/register", { ...input, displayName: input.username }, apolloLoginForm);
  } catch (error) { setStatus(message(error), "error"); }
}

function selectTab(name: "spmt" | "apollo") {
  document.querySelectorAll<HTMLButtonElement>(".gate-tabs [data-tab]").forEach((tab) => tab.setAttribute("aria-selected", String(tab.dataset.tab === name)));
  loginForm.hidden = name !== "spmt";
  apolloLoginForm.hidden = name !== "apollo";
  recoveryPasswordPanel.hidden = name !== "apollo" || !recoveryReady;
}
function authInput(form: HTMLFormElement) {
  const data = new FormData(form);
  const username = String(data.get("username") ?? "").trim();
  const password = String(data.get("password") ?? "");
  if (!username || !password) throw new Error("Enter your Apollo username and password.");
  return { username, password };
}
function requirePrincipal() {
  if (!currentPrincipal) throw new Error("Sign in to your SPMT account first.");
  return currentPrincipal;
}

function registrySignature(apps: Array<{ appId?: unknown; name?: unknown; version?: unknown }>) {
  return JSON.stringify(apps.map((app) => [String(app.appId ?? ""), String(app.name ?? ""), String(app.version ?? "")]).sort((left, right) => left[0]!.localeCompare(right[0]!)));
}

function messageCard(value: Record<string, unknown>) {
  const article = document.createElement("article");
  const who = document.createElement("strong");
  who.textContent = typeof value.senderId === "string" ? value.senderId : "SPMT";
  const body = document.createElement("p");
  body.textContent = typeof value.text === "string" ? value.text : "";
  article.append(who, body);
  return article;
}

function textBlock(value: string) { const node = document.createElement("p"); node.textContent = value; return node; }
function delay(ms: number) { return new Promise<void>((resolve) => window.setTimeout(resolve, ms)); }
function apiMessage(value: unknown, fallback: string) { return value && typeof value === "object" && !Array.isArray(value) && typeof (value as Record<string, unknown>).message === "string" ? String((value as Record<string, unknown>).message) : fallback; }
function setStatus(value: string, kind: "ready" | "working" | "error") { authStatus.textContent = value; authStatus.dataset.kind = kind; authStatus.hidden = kind === "ready"; }
function message(value: unknown) {
  if (value instanceof SpmtApiError) {
    try {
      const payload = JSON.parse(value.responseBody) as Record<string, unknown>;
      if (typeof payload.message === "string" && payload.message) return payload.message;
    } catch { /* Keep the bounded SDK fallback when the response is not JSON. */ }
  }
  return value instanceof Error ? value.message : String(value ?? "Unknown error");
}
function escapeText(value: string) { return value.replace(/[&<>"']/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character] ?? character); }
function element<T extends HTMLElement>(id: string) { const node = document.getElementById(id); if (!node) throw new Error(`Missing #${id}`); return node as T; }
