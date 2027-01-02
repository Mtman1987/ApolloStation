import { assertAppSettingsDefinitionV1, assertOverlayWidgetManifestV1, isSurfaceModeV1, type AppSettingsDefinitionV1, type ExecutionTargetV1, type MeteredResourceV1, type OverlayWidgetManifestV1, type ShellLayoutMetricsV1, type SurfaceModeV1 } from "@spmt/contracts";
import { applyShellLayoutMetrics, createBridgeEndpoint } from "@spmt/embed";
import { SpmtClient } from "@spmt/sdk";
import { configureSurfaceRoot, installDefaultPortalRoots, installSharedSurfaceStyles } from "@spmt/ui";

export interface ReferenceAppOptions {
  appId: string;
  tenantId: string;
  spmtBaseUrl: string;
  hostOrigin: string;
  surfaceMode: SurfaceModeV1;
}

/** Reference definition for app-owned advanced settings. Account data never belongs here. */
export const REFERENCE_APP_SETTINGS: AppSettingsDefinitionV1 = assertAppSettingsDefinitionV1({
  schemaVersion: 1,
  appId: "reference-app",
  settingsVersion: 1,
  subject: "user",
  fields: [
    { key: "notifications.enabled", label: "Job notifications", description: "Show a notification when a reference job finishes.", type: "boolean", sensitive: false, defaultValue: true },
    { key: "provider.secret", label: "Example provider secret", description: "Demonstrates encrypted write-only app secret storage.", type: "string", sensitive: true },
  ],
});

export function submitReferenceJob(client: SpmtClient, input: { tenantId: string; userId: string; idempotencyKey: string; correlationId: string; executionTarget?: ExecutionTargetV1; meteredResource?: MeteredResourceV1 }) {
  const executionTarget = input.executionTarget ?? "hosted";
  return client.createExecutionJob(input.tenantId, {
    ownerAppId: "reference-app",
    capabilityId: "reference-app.integration-conformance",
    executionOwner: "reference-app",
    billedUserId: input.userId,
    meteredResource: input.meteredResource ?? "hosted-worker-minutes",
    usageQuantity: 1,
    executionTarget,
    meteringTarget: executionTarget === "companion" ? "companion" : "hosted",
    input: { fixture: "public-contract-only" },
  }, input.idempotencyKey, input.correlationId);
}

export function startReferenceApp(options: ReferenceAppOptions) {
  assertReferenceAppOptions(options);
  installSharedSurfaceStyles(document);
  configureSurfaceRoot(document.documentElement, options.surfaceMode);
  if (options.surfaceMode !== "overlay") installDefaultPortalRoots(document);

  const client = new SpmtClient({ baseUrl: options.spmtBaseUrl, appId: options.appId });
  const bridge = createBridgeEndpoint({
    allowedOrigin: options.hostOrigin,
    targetWindow: window.parent,
    sourceWindow: window.parent,
    onMessage(message) {
      if (message.type === "layout.changed") applyLayout(options.surfaceMode, message.layout);
      if (message.type === "runtime.changed") document.documentElement.dataset.spmtRuntime = message.state;
      if (message.type === "theme.changed") document.documentElement.dataset.spmtTheme = "connected";
      if (message.type === "session.changed") document.documentElement.dataset.spmtSession = message.authenticated ? "authenticated" : "anonymous";
    },
  });

  bridge.start();
  bridge.send({ protocol: "spmt.embed", version: 1, type: "child.ready", appId: options.appId });

  const widget: OverlayWidgetManifestV1 = {
    schemaVersion: 1,
    appId: options.appId,
    widgetId: "reference-status",
    title: "Reference App Status",
    kind: "status",
    rendererUrl: `${location.origin}/overlay/reference-status`,
    previewUrl: `${location.origin}/preview/reference-status`,
    requiredScopes: ["workspace:read"],
    supportsAudio: false,
    supportsInteraction: false,
  };

  return { client, bridge, widget: assertOverlayWidgetManifestV1(widget) };
}

/** The bridge trusts exactly one host origin, so it must be an exact secure
 * origin (HTTPS, or HTTP on localhost for local development), never a URL
 * with a path, a wildcard, or a plain-HTTP remote origin. Validating before
 * any DOM or bridge work means a bad origin posts nothing. */
function assertReferenceAppOptions(options: ReferenceAppOptions) {
  if (!options.appId?.trim() || !options.tenantId?.trim()) throw new Error("Reference app id and tenant id are required");
  if (!isSurfaceModeV1(options.surfaceMode)) throw new Error("Reference app surface mode is invalid");
  let host: URL;
  try { host = new URL(options.hostOrigin); } catch { throw new Error("Reference app host origin is invalid"); }
  const localHttp = host.protocol === "http:" && (host.hostname === "localhost" || host.hostname === "127.0.0.1");
  if (host.origin !== options.hostOrigin || (host.protocol !== "https:" && !localHttp)) {
    throw new Error("Reference app host origin must be an exact HTTPS origin (HTTP only on localhost)");
  }
  let base: URL;
  try { base = new URL(options.spmtBaseUrl); } catch { throw new Error("Reference app SPMT base URL is invalid"); }
  if (base.protocol !== "https:" && !(base.protocol === "http:" && (base.hostname === "localhost" || base.hostname === "127.0.0.1"))) {
    throw new Error("Reference app SPMT base URL must be HTTPS (HTTP only on localhost)");
  }
}

function applyLayout(mode: SurfaceModeV1, layout: ShellLayoutMetricsV1) {
  applyShellLayoutMetrics(document.documentElement, mode, layout);
}
