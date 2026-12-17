import type { OverlayWidgetManifestV1 } from "@spmt/contracts";
import { streamWeaverWidgetManifests } from "@spmt/streamweaver/dist/overlay-widgets.js";

/**
 * First-party OverlayBay widget registration (Lounge parity chunk C).
 *
 * Problem: production registered the first-party app catalog but never the
 * apps' overlay widgets (StreamWeaver manifests were only seeded in sandbox
 * mode; DiscordStreamHub lounge panels only as a side effect of rendering
 * the public 24/7 scene). A tenant who had not triggered that render opened
 * OverlayBay to "Installed apps have not registered widgets yet."
 *
 * Fix, min-max: lazily register, per tenant, only when that tenant lists
 * overlay widgets or installs an app (see PlatformOperations hook), only for
 * installed+enabled apps, and only manifests that are missing or changed —
 * repeat lists write nothing. No startup scan over every tenant, no Turso
 * writes (overlay_widgets is local authority state, re-ensured on demand
 * after any redeploy wipe).
 *
 * Nebula Arcade widgets stay client-discovered in the editor (their
 * renderer lives on Node 2; registering a Node 1 renderer URL here would
 * point at a route Node 1 does not serve). HearMeOut has no overlay
 * renderer route yet, so it registers nothing until it does.
 */

export interface OverlayWidgetControlV1 {
  listInstalls(tenantId: string): Array<{ appId: string; enabled: boolean }>;
  listOverlayWidgets(tenantId: string, appId?: string): Array<{ manifest: OverlayWidgetManifestV1 }>;
  registerOverlayWidget(input: { tenantId: string; manifest: OverlayWidgetManifestV1 }): unknown;
}

/** DiscordStreamHub Lounge panels: the 24/7 scene regions + full Lounge. */
export const LOUNGE_WIDGET_PANELS = [
  ["main", "Lounge main stage"],
  ["now", "Lounge now streaming"],
  ["music", "Lounge music lane"],
  ["chat", "Space Mountain chat / Top 5"],
  ["tag", "ChatTag stats"],
  ["creator0", "Live creator card 1"],
  ["creator1", "Live creator card 2"],
  ["athena", "Athena host"],
] as const;

export function discordStreamHubWidgetManifests(origin: string, tenantId: string): OverlayWidgetManifestV1[] {
  const base = new URL(origin);
  const panelUrl = (panel?: string) => {
    const url = new URL("/apps/discord-stream-hub/overlay/lounge", base);
    url.searchParams.set("tenant", tenantId);
    if (panel) url.searchParams.set("panel", panel);
    return url.toString();
  };
  return [
    {
      schemaVersion: 1, appId: "discord-stream-hub", widgetId: "lounge",
      title: "SpaceMountainLive Lounge (full)", kind: "native",
      rendererUrl: panelUrl(), requiredScopes: [],
      supportsAudio: true, supportsInteraction: true,
    },
    ...LOUNGE_WIDGET_PANELS.map(([panel, title]): OverlayWidgetManifestV1 => ({
      schemaVersion: 1, appId: "discord-stream-hub", widgetId: `lounge-${panel}`,
      title, kind: "native", rendererUrl: panelUrl(panel), requiredScopes: [],
      supportsAudio: panel === "main" || panel === "music",
      supportsInteraction: panel === "main",
    })),
  ];
}

export function firstPartyWidgetManifests(appId: string, origin: string, tenantId: string): OverlayWidgetManifestV1[] {
  if (appId === "streamweaver") return streamWeaverWidgetManifests(origin);
  if (appId === "discord-stream-hub") return discordStreamHubWidgetManifests(origin, tenantId);
  return [];
}

function sameManifest(a: OverlayWidgetManifestV1, b: OverlayWidgetManifestV1): boolean {
  return a.title === b.title && a.kind === b.kind && a.rendererUrl === b.rendererUrl
    && a.supportsAudio === b.supportsAudio && a.supportsInteraction === b.supportsInteraction
    && JSON.stringify([...a.requiredScopes].sort()) === JSON.stringify([...b.requiredScopes].sort());
}

/**
 * Register missing/changed first-party widgets for one tenant.
 * Returns how many manifests were written (0 on a warm tenant).
 * Best-effort per app: one app failing never blocks the others or the list.
 */
export function ensureFirstPartyOverlayWidgets(
  control: OverlayWidgetControlV1,
  tenantId: string,
  origin: string,
): number {
  let written = 0;
  let installs: Array<{ appId: string; enabled: boolean }>;
  try { installs = control.listInstalls(tenantId); } catch { return 0; }
  for (const install of installs) {
    if (!install.enabled) continue;
    const manifests = firstPartyWidgetManifests(install.appId, origin, tenantId);
    if (!manifests.length) continue;
    try {
      const existing = new Map(
        control.listOverlayWidgets(tenantId, install.appId)
          .map((widget) => [widget.manifest.widgetId, widget.manifest]),
      );
      for (const manifest of manifests) {
        const current = existing.get(manifest.widgetId);
        if (current && sameManifest(current, manifest)) continue;
        control.registerOverlayWidget({ tenantId, manifest });
        written += 1;
      }
    } catch { /* registration is best-effort; the widget list still returns */ }
  }
  return written;
}
