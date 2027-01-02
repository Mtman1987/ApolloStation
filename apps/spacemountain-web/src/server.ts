import {renderEcosystemDocs} from "./ecosystem-docs.js";
import { renderAvatarStudioPage } from "@spmt/streamweaver/dist/avatar-studio.js";
import { renderStreamWeaverWidget } from "@spmt/streamweaver/dist/overlay-widgets.js";
import { renderNebulaTagOverlayHtml, NEBULA_TAG_OVERLAY_CSS, NEBULA_TAG_OVERLAY_CLIENT_JS, renderNebulaGameWidget, renderNebulaArcadeStage, NEBULA_IMPORTED_WIDGET_IDS, NEBULA_WIDGET_STAGE_JS, nebulaThreeJs } from "@spmt/nebula-arcade";
import { createHash, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { isIP } from "node:net";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { renderSpaceMountainPage, SANDBOX_BEACON_HTML, SANDBOX_CSS, SANDBOX_POLISH_CSS, stampedModuleAssetPath } from "./page.js";
import { SPLASH_GATE_CSS } from "./splash-gate.js";
import { DEVELOPER_DOCS_CSS, DEVELOPER_MANIFEST_EXAMPLE, renderDeveloperDocsPage } from "./developer-docs.js";
import { BOUNDED_APP_PATHS, renderBoundedAppPage } from "./bounded-app-pages.js";
import { LOST_SIGNAL_APP_STATE_PATH, LOST_SIGNAL_TRANSMISSION_PATH, LOST_SIGNAL_EGG_EVENT_TYPE, LostSignalTransmissionCooldown, generateLostSignalPacket, lostSignalFallbackPacket, lostSignalRecordFromEvents, parseLostSignalWinWrite, type LostSignalEggRecordV1 } from "./lost-signal.js";
import { assertAppCatalogRegistrationV1, type AppCatalogRegistrationV1 } from "@spmt/contracts";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPOSITORY_ROOT = resolve(HERE, "../../..");
const MAX_BODY_BYTES = 1024 * 1024;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 128 * 1024;
const CLIENT_DIAGNOSTIC_LIMIT = 24;
const clientDiagnosticBuckets = new Map<string, { start: number; count: number }>();
const lostSignalCooldown = new LostSignalTransmissionCooldown();
const SHELL_APP_PATHS = new Set(["/apps/commlink", "/apps/stellar-core", "/apps/mission-control"]);
// Donor StreamWeaver OBS browser-source paths (overlay-runtime STREAMWEAVER_OVERLAYS)
// mapped to the existing widget renderer. Renderer only: tenant data still
// rides the opaque /o/<grant> output gateway, never a bare tenant parameter.
const DONOR_OVERLAY_WIDGETS = new Map<string, Parameters<typeof renderStreamWeaverWidget>[0]>([
  ["/tts-player", "tts-player"], ["/partner-checkin", "checkin"],
  ["/pokemon-pack-overlay", "pokemon-pack"], ["/pokemon-collection-overlay", "pokemon-collection"],
  ["/pokemon-trade-overlay", "pokemon-trade"], ["/gym-battle-overlay", "gym-battle"],
  ["/gamble-overlay", "gamble"], ["/classic-gamble-overlay", "classic-gamble"],
  ["/overlay/leaderboard", "leaderboard"], ["/shoutout-player", "shoutout-player"],
  ["/brb-player", "brb-player"], ["/overlay/avatar", "avatar"],
]);
const PROVIDER_ENV_NAMES = Object.freeze([
  "DISCORD_CLIENT_ID", "DISCORD_BOT_TOKEN", "DISCORD_CLIENT_SECRET", "TWITCH_CLIENT_ID", "TWITCH_CLIENT_SECRET", "TWITCH_BOT_OAUTH_TOKEN",
  "KICK_CLIENT_ID", "KICK_CLIENT_SECRET", "LIVEKIT_API_KEY", "LIVEKIT_API_SECRET", "FIREBASE_PRIVATE_KEY", "FIREBASE_CLIENT_EMAIL", "FIREBASE_PROJECT_ID",
  "NEXT_PUBLIC_YOUTUBE_INNERTUBE_API_KEY", "YOUTUBE_API_KEY", "FLY_API_TOKEN", "SPRITES_TOKEN",
]);

const ASSETS = new Map<string, { file: string; type: string }>([
  ["/assets/web/personal-overlay-client.js", { file: resolve(HERE, "personal-overlay-client.js"), type: "text/javascript; charset=utf-8" }],
  ["/assets/web/simulation-rooms-client.js", { file: resolve(HERE, "simulation-rooms-client.js"), type: "text/javascript; charset=utf-8" }],
  ["/assets/spacemountain/simulation-rooms-ui.js", { file: resolve(REPOSITORY_ROOT, "apps/spacemountain/dist/simulation-rooms-ui.js"), type: "text/javascript; charset=utf-8" }],
  ["/assets/web/client.js", { file: resolve(HERE, "client.js"), type: "text/javascript; charset=utf-8" }],
  ["/assets/web/egg-completion-retry.js", { file: resolve(HERE, "egg-completion-retry.js"), type: "text/javascript; charset=utf-8" }],
  ["/assets/web/session-resilience.js", { file: resolve(HERE, "session-resilience.js"), type: "text/javascript; charset=utf-8" }],
  ["/assets/web/bounded-app-client.js", { file: resolve(HERE, "bounded-app-client.js"), type: "text/javascript; charset=utf-8" }],
  ["/assets/contracts/media.js", { file: resolve(REPOSITORY_ROOT, "packages/contracts/dist/media.js"), type: "text/javascript; charset=utf-8" }],
  ["/assets/contracts/index.js", { file: resolve(REPOSITORY_ROOT, "packages/contracts/dist/index.js"), type: "text/javascript; charset=utf-8" }],
  ["/assets/contracts/human-reference.js", { file: resolve(REPOSITORY_ROOT, "packages/contracts/dist/human-reference.js"), type: "text/javascript; charset=utf-8" }],
  ["/assets/embed/index.js", { file: resolve(REPOSITORY_ROOT, "packages/embed/dist/index.js"), type: "text/javascript; charset=utf-8" }],
  ["/assets/sdk/index.js", { file: resolve(REPOSITORY_ROOT, "packages/sdk/dist/index.js"), type: "text/javascript; charset=utf-8" }],
  ["/assets/sdk/xp.js", { file: resolve(REPOSITORY_ROOT, "packages/sdk/dist/xp.js"), type: "text/javascript; charset=utf-8" }],
  ["/assets/sdk/suite-actions.js", { file: resolve(REPOSITORY_ROOT, "packages/sdk/dist/suite-actions.js"), type: "text/javascript; charset=utf-8" }],
  ["/assets/sdk/provider-identity.js", { file: resolve(REPOSITORY_ROOT, "packages/sdk/dist/provider-identity.js"), type: "text/javascript; charset=utf-8" }],
  ["/assets/ui/community-calendar.js", { file: resolve(REPOSITORY_ROOT, "packages/ui/dist/community-calendar.js"), type: "text/javascript; charset=utf-8" }],
  ["/assets/ui/index.js", { file: resolve(REPOSITORY_ROOT, "packages/ui/dist/index.js"), type: "text/javascript; charset=utf-8" }],
  ["/assets/spacemountain/index.js", { file: resolve(REPOSITORY_ROOT, "apps/spacemountain/dist/index.js"), type: "text/javascript; charset=utf-8" }],
  ["/assets/spacemountain/shell-ui.js", { file: resolve(REPOSITORY_ROOT, "apps/spacemountain/dist/shell-ui.js"), type: "text/javascript; charset=utf-8" }],
  ["/assets/spacemountain/shell-ui-base.js", { file: resolve(REPOSITORY_ROOT, "apps/spacemountain/dist/shell-ui-base.js"), type: "text/javascript; charset=utf-8" }],
  ["/assets/spacemountain/connections-console.js", { file: resolve(REPOSITORY_ROOT, "apps/spacemountain/dist/connections-console.js"), type: "text/javascript; charset=utf-8" }],
  ["/assets/spacemountain/overlay-bay-ui.js", { file: resolve(REPOSITORY_ROOT, "apps/spacemountain/dist/overlay-bay-ui.js"), type: "text/javascript; charset=utf-8" }],
  ["/assets/spacemountain/overlay-scenes.js", { file: resolve(REPOSITORY_ROOT, "apps/spacemountain/dist/overlay-scenes.js"), type: "text/javascript; charset=utf-8" }],
  ["/assets/spacemountain/product-shell-css.js", { file: resolve(REPOSITORY_ROOT, "apps/spacemountain/dist/product-shell-css.js"), type: "text/javascript; charset=utf-8" }],
  ["/assets/spacemountain/themed-surface-css.js", { file: resolve(REPOSITORY_ROOT, "apps/spacemountain/dist/themed-surface-css.js"), type: "text/javascript; charset=utf-8" }],
  ["/assets/product/model-rocket.png", { file: resolve(REPOSITORY_ROOT, "apps/spacemountain-web/assets/model-rocket.png"), type: "image/png" }],
  ["/assets/product/space-logo-header.png", { file: resolve(REPOSITORY_ROOT, "apps/spacemountain-web/assets/space-logo-header.png"), type: "image/png" }],
  ["/assets/product/space-logo-main.png", { file: resolve(REPOSITORY_ROOT, "apps/spacemountain-web/assets/space-logo-main.png"), type: "image/png" }],
  ["/assets/product/astronaut-avatar.jpg", { file: resolve(REPOSITORY_ROOT, "apps/spacemountain-web/assets/astronaut-avatar.jpg"), type: "image/jpeg" }],
  ["/assets/product/commlink-communications-background.webp", { file: resolve(REPOSITORY_ROOT, "apps/spacemountain-web/assets/commlink-communications-background.webp"), type: "image/webp" }],
  ["/assets/product/stellar-core-background.webp", { file: resolve(REPOSITORY_ROOT, "apps/spacemountain-web/assets/stellar-core-background.webp"), type: "image/webp" }],
  ["/assets/product/mission-control-background.webp", { file: resolve(REPOSITORY_ROOT, "apps/spacemountain-web/assets/mission-control-background.webp"), type: "image/webp" }],
  ["/assets/product/discord-stream-hub-background.webp", { file: resolve(REPOSITORY_ROOT, "apps/spacemountain-web/assets/discord-stream-hub-background.webp"), type: "image/webp" }],
  ["/assets/product/hearmeout-background.webp", { file: resolve(REPOSITORY_ROOT, "apps/spacemountain-web/assets/hearmeout-background.webp"), type: "image/webp" }],
  ["/assets/product/mountainview-background.webp", { file: resolve(REPOSITORY_ROOT, "apps/spacemountain-web/assets/mountainview-background.webp"), type: "image/webp" }],
  ["/assets/product/companion-background.webp", { file: resolve(REPOSITORY_ROOT, "apps/spacemountain-web/assets/companion-background.webp"), type: "image/webp" }],
  ["/assets/product/streamweaver-background.webp", { file: resolve(REPOSITORY_ROOT, "apps/spacemountain-web/assets/streamweaver-background.webp"), type: "image/webp" }],
  ["/assets/overlay-bay/starfield-pingpong.mp4", { file: resolve(REPOSITORY_ROOT, "apps/spacemountain-web/assets/overlay-bay/starfield-pingpong.mp4"), type: "video/mp4" }],
  ["/assets/product/theme-aurora-green-background.webp", { file: resolve(REPOSITORY_ROOT, "apps/spacemountain-web/assets/theme-aurora-green-background.webp"), type: "image/webp" }],
  ["/assets/product/theme-nebula-purple-background.webp", { file: resolve(REPOSITORY_ROOT, "apps/spacemountain-web/assets/theme-nebula-purple-background.webp"), type: "image/webp" }],
  ["/assets/product/theme-oceanic-blue-background.webp", { file: resolve(REPOSITORY_ROOT, "apps/spacemountain-web/assets/theme-oceanic-blue-background.webp"), type: "image/webp" }],
  ["/assets/product/theme-solar-flare-background.webp", { file: resolve(REPOSITORY_ROOT, "apps/spacemountain-web/assets/theme-solar-flare-background.webp"), type: "image/webp" }],
  ...(["solar-flare", "nebula-purple", "oceanic-blue", "aurora-green"] as const).flatMap((theme) => (["hero", "hero-secondary", "spmt", "name"] as const).map((kind) => [
    `/assets/product/themes/${theme}-${kind}.png`,
    { file: resolve(REPOSITORY_ROOT, `apps/spacemountain-web/assets/themes/${theme}-${kind}.png`), type: "image/png" },
  ] as const)),
  ...(["solar-flare", "nebula-purple", "oceanic-blue", "aurora-green"] as const).flatMap((theme) => (["stellar-core", "shipyard", "commlink", "mission-control", "mountainview", "discord-stream-hub", "streamweaver", "hearmeout", "nebula-arcade", "companion", "overlay-bay"] as const).map((appId) => [
    `/assets/product/app-icons/${theme}/${appId}.png`,
    { file: resolve(REPOSITORY_ROOT, `apps/spacemountain-web/assets/app-icons/${theme}/${appId}.png`), type: "image/png" },
  ] as const)),
  // D1 (front-end copy Stage 2): MT's own legacy app artwork, restored from
  // spacemountain-live public/assets/app-*.png, served theme-independently.
  ...(["streamweaver", "hearmeout", "discord-stream-hub"] as const).map((appId) => [
    `/assets/product/app-art/${appId}.png`,
    { file: resolve(REPOSITORY_ROOT, `apps/spacemountain-web/assets/app-art/${appId}.png`), type: "image/png" },
  ] as const),
]);

// Deploy-fresh module URLs. The pages above are served no-store, but the
// JavaScript modules they load are cacheable — and on the live road they come
// back with a multi-hour cache lifetime this process never set, with no ETag
// to revalidate against. A browser that loaded the shell before a deploy
// therefore keeps executing the previous deploy's modules for hours while
// every server-side read-back shows the new code (the PR #1163 snapshot
// anchor failure: served bundles were post-fix, the owner's browser ran the
// cached pre-fix shell-ui.js, and the click behaved as the old code). The
// stamp below is a hash of the exact module bytes this process serves, so
// every deploy produces module URLs no cache has seen; the HTML that points
// at them is no-store, so the fresh URLs are picked up on the next load.
const MODULE_ASSET_PATHS = [...ASSETS.entries()]
  .filter(([, asset]) => asset.type.startsWith("text/javascript"))
  .map(([path]) => path)
  .sort();
let moduleAssetStampPromise: Promise<string> | undefined;
function moduleAssetStamp(): Promise<string> {
  moduleAssetStampPromise ??= (async () => {
    const hash = createHash("sha256");
    for (const path of MODULE_ASSET_PATHS) {
      hash.update(path);
      try {
        hash.update(await readFile(ASSETS.get(path)!.file));
      } catch {
        hash.update("unavailable");
      }
    }
    return hash.digest("hex").slice(0, 16);
  })();
  return moduleAssetStampPromise;
}
// Accepts both the canonical asset path and its stamped form
// (/assets/<group>/<stamp>/<file>); the stamp segment is ignored for lookup
// so a URL minted by a neighbouring process during a deploy flip still
// resolves to the bytes this process serves.
function moduleAssetForPath(pathname: string): { file: string; type: string } | undefined {
  const direct = ASSETS.get(pathname);
  if (direct) return direct;
  const parts = pathname.split("/");
  if (parts.length === 5 && parts[1] === "assets" && /^[a-f0-9]{8,32}$/.test(parts[3] ?? "")) {
    return ASSETS.get(`/assets/${parts[2]}/${parts[4]}`);
  }
  return undefined;
}

export interface SpaceMountainWebHostOptions {
  spmtOrigin: string;
  port?: number;
  host?: string;
  buildSha?: string;
  fetchImpl?: typeof fetch;
  candidateManifest?: AppCatalogRegistrationV1;
  nebulaArcadeOrigin?: string;
}

export function createSpaceMountainWebHost(options: SpaceMountainWebHostOptions) {
  const spmtOrigin = requireLoopbackOrigin(options.spmtOrigin);
  const fetchImpl = options.fetchImpl ?? fetch;
  const buildSha = options.buildSha ?? "dev";
  const nebulaArcadeOrigin = options.nebulaArcadeOrigin ? requireServiceOrigin(options.nebulaArcadeOrigin) : undefined;
  const server = createServer(async (request, response) => {
    const nonce = randomBytes(18).toString("base64url");
    applySecurityHeaders(response, nonce, request);
    let overlayRequest = false;
    try {
      const url = new URL(request.url ?? "/", "http://spacemountain.local");
      overlayRequest = (request.method === "GET" || request.method === "HEAD") && overlayOutputPath(url.pathname) && !url.search;
      const companionDownloads: Record<string, string> = {
        "/downloads/companion": "https://github.com/Mtman1987/streamweaver/releases/latest/download/SpaceMountain-Companion-Setup.exe",
        "/downloads/companion/windows": "https://github.com/Mtman1987/streamweaver/releases/latest/download/SpaceMountain-Companion-Setup.exe",
        "/downloads/mountainview": "https://github.com/Mtman1987/ApolloStation/releases/download/companion-android/SpaceMountain-Companion.apk",
      };
      if (request.method === "GET" && companionDownloads[url.pathname]) { response.writeHead(302, { location: companionDownloads[url.pathname]!, "cache-control": "no-store" }); response.end(); return; }
      if (request.method === "GET" && url.pathname === "/api/platform/surfaces") return json(response, 200, { schemaVersion: 1, surfaces: [{ id: "worktray", path: "/?surface=workspace-popout" }, { id: "commlink", path: "/apps/commlink?surface=workspace-service" }, { id: "overlays", path: "/?view=workspace&surface=workspace-service" }] });
      if (request.method === "GET" && url.pathname === "/api/personal-overlay-launch") {
        const session = await fetchImpl(`${spmtOrigin}/v1/session`, { headers: { cookie: request.headers.cookie ?? "", accept: "application/json" }, redirect: "manual", signal: AbortSignal.timeout(5000) });
        if (!session.ok) return json(response, session.status, { error: "Sign in to view your personal overlay" });
        return json(response, 200, { url: "/workspace/overlay" });
      }
      // The Lost Signal easter egg (restored from spmt-live): the game page is
      // MT's own public/signal/index.html, served at the address the DSH hunt
      // drops and hidden links point to. Its two API roads follow below.
      if (request.method === "GET" && (url.pathname === "/signal" || url.pathname === "/signal/")) {
        const page = await readFile(resolve(REPOSITORY_ROOT, "apps/spacemountain-web/assets/lost-signal.html"));
        return textResponse(response, 200, page.toString("utf8"), "text/html; charset=utf-8", "no-store");
      }
      if (request.method === "POST" && url.pathname === LOST_SIGNAL_TRANSMISSION_PATH) {
        requireSameOrigin(request);
        return await lostSignalTransmission(response, request, spmtOrigin, fetchImpl);
      }
      if ((request.method === "GET" || request.method === "PUT") && url.pathname === LOST_SIGNAL_APP_STATE_PATH) {
        if (request.method === "PUT") requireSameOrigin(request);
        return request.method === "GET"
          ? await lostSignalAppStateRead(response, request, spmtOrigin, fetchImpl)
          : await lostSignalAppStateWrite(response, request, spmtOrigin, fetchImpl);
      }
      // Stable deep link for the production account and provider-linking screen.
      if (request.method === "GET" && url.pathname === "/account") { response.writeHead(302, { location: `/?view=account${url.search}`, "cache-control": "no-store" }); response.end(); return; }
      if (request.method === "GET" && url.pathname === "/apps/mission-control") { const target = new URLSearchParams(url.searchParams); target.set("app", "stellar-core"); target.set("panel", "mission-control"); response.writeHead(302, { location: `/?${target}`, "cache-control": "no-store" }); response.end(); return; }
      if (request.method === "GET" && url.pathname === "/assets/nebula-arcade/widgets/thirdparty/three.min.js") { response.setHeader("cross-origin-resource-policy","cross-origin"); response.writeHead(200, { "content-type":"text/javascript; charset=utf-8", "cache-control":"public,max-age=86400", "access-control-allow-origin":"*" }); response.end(nebulaThreeJs()); return; }
      if (request.method === "GET" && (url.pathname === "/simulation-rooms/arcade" || url.pathname === "/assets/nebula-arcade/widget-stage.js" || url.pathname.startsWith("/assets/nebula-arcade/widgets/"))) {
        if(url.pathname.endsWith("widget-stage.js")) return textResponse(response,200,NEBULA_WIDGET_STAGE_JS,"text/javascript; charset=utf-8","no-store");

        const widget=url.pathname.startsWith("/assets/");

        if(!widget)return html(response,200,renderNebulaArcadeStage(true));
        const id=url.pathname.split("/").pop()?.replace(/\.html$/,"")||"";
        return [...NEBULA_IMPORTED_WIDGET_IDS,"bingo","quackverse"].includes(id)?html(response,200,renderNebulaGameWidget(id)):textResponse(response,404,"Not found","text/plain","no-store");
      }
      if (request.method === "GET" && url.pathname.startsWith("/simulation-rooms/tag")) {
        if (url.pathname === "/simulation-rooms/tag/client.js") return textResponse(response, 200, NEBULA_TAG_OVERLAY_CLIENT_JS, "text/javascript; charset=utf-8", "no-store");
        if (url.pathname === "/simulation-rooms/tag/styles.css") return textResponse(response, 200, NEBULA_TAG_OVERLAY_CSS, "text/css; charset=utf-8", "no-store");
        if (url.pathname === "/simulation-rooms/tag") {

          
          return html(response, 200, renderNebulaTagOverlayHtml(true).replaceAll("/v1/nebula-arcade/tag/overlay", "/simulation-rooms/tag"));
        }
      }
      const donorOverlayWidget = (request.method === "GET" || request.method === "HEAD") ? DONOR_OVERLAY_WIDGETS.get(url.pathname) : undefined;
      if (donorOverlayWidget) {
        if (String(request.headers.accept ?? "").includes("application/json")) return json(response, 200, { schemaVersion: 1, generatedAt: new Date().toISOString(), items: [] });
        return request.method === "HEAD" ? textResponse(response, 200, "", "text/html; charset=utf-8", "no-store") : html(response, 200, renderStreamWeaverWidget(donorOverlayWidget));
      }
      if (request.method === "GET" && url.pathname === "/simulation-rooms/streamweaver") {

        return html(response,200,renderStreamWeaverWidget("auto",true));
      }
      if (request.method === "GET" && url.pathname === "/simulation-rooms") {

        
        return html(response, 200, `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><meta name="color-scheme" content="dark"><title>Simulation Rooms</title><style>html,body{margin:0;height:100%;background:#080d18;color:#eff4ff;font:14px system-ui}#simulation-rooms-root{box-sizing:border-box;height:100%;overflow:auto;padding:12px}</style><script type="importmap" nonce="${nonce}">{"imports":{"@spmt/contracts":"${stampedModuleAssetPath("/assets/contracts/index.js", await moduleAssetStamp())}","@spmt/sdk":"${stampedModuleAssetPath("/assets/sdk/index.js", await moduleAssetStamp())}","@spmt/spacemountain/simulation-rooms":"${stampedModuleAssetPath("/assets/spacemountain/simulation-rooms-ui.js", await moduleAssetStamp())}","@spmt/ui/community-calendar":"${stampedModuleAssetPath("/assets/ui/community-calendar.js", await moduleAssetStamp())}"}}</script><script type="module" src="${stampedModuleAssetPath("/assets/web/simulation-rooms-client.js", await moduleAssetStamp())}" nonce="${nonce}"></script></head><body><main id="simulation-rooms-root">Opening Simulation Rooms…</main></body></html>`);
      }
      if (request.method === "GET" && BOUNDED_APP_PATHS.has(url.pathname)) {
        const surface = url.searchParams.get("surface") === "shell" ? "shell" : "standalone";
        const page = renderBoundedAppPage(url.pathname, buildSha, nonce, surface, await moduleAssetStamp());
        if (!page) return textResponse(response, 404, "Not found", "text/plain; charset=utf-8", "no-store");

        
        return html(response, 200, page);
      }
      if (request.method === "GET" && url.pathname === "/avatar-studio") {

        
        return html(response, 200, renderAvatarStudioPage(nonce));
      }
      if (request.method === "GET" && url.pathname === "/workspace/overlay") {

        
        return html(response, 200, `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Personal overlay</title><style>html,body{margin:0;width:100%;height:100%;background:transparent;color-scheme:only light}iframe{width:100%;height:100%;border:0;pointer-events:none;background:transparent;color-scheme:only light}iframe[hidden]{display:none}</style></head><body><iframe data-overlay-frame title="Personal overlay" hidden></iframe><script type="module" nonce="${nonce}" src="${stampedModuleAssetPath("/assets/web/personal-overlay-client.js", await moduleAssetStamp())}"></script></body></html>`);
      }
      if (request.method === "GET" && url.pathname === "/apps/commlink") {
        await requireVerifiedCommlinkSession(request, spmtOrigin, fetchImpl);
      }
      if (request.method === "GET" && url.pathname === "/auth/callback") return textResponse(response, 410, "This SPMT OAuth callback has been retired. Sign in through the existing Apollo account flow.", "text/plain; charset=utf-8", "no-store");
      if (request.method === "GET" && (url.pathname === "/" || url.pathname === "/first-time-setup" || SHELL_APP_PATHS.has(url.pathname))) {
        if (url.searchParams.get("surface") === "workspace-service") {

          
        }
        return html(response, 200, renderSpaceMountainPage(nonce, buildSha, Boolean(options.candidateManifest), await moduleAssetStamp()));
      }
      if (request.method === "GET" && ["/assets/web/sandbox.css", "/assets/web/spmt-auth.css"].includes(url.pathname)) return textResponse(response, 200, SANDBOX_CSS + SANDBOX_POLISH_CSS + SPLASH_GATE_CSS, "text/css; charset=utf-8", "public, max-age=300");
      if (request.method === "GET" && url.pathname === "/assets/web/developer-docs.css") return textResponse(response, 200, DEVELOPER_DOCS_CSS, "text/css; charset=utf-8", "public, max-age=300");
      if(request.method==="GET"&&["/docs","/docs/streamweaver","/docs/developers/streamweaver","/docs/streamweaver/parity"].includes(url.pathname))return html(response,200,renderEcosystemDocs(url.pathname,buildSha)!);
      if (request.method === "GET" && url.pathname === "/docs/developers") return html(response, 200, renderDeveloperDocsPage(buildSha));
      if (request.method === "GET" && url.pathname === "/docs/examples/app-manifest.json") return json(response, 200, DEVELOPER_MANIFEST_EXAMPLE);
      if (request.method === "GET" && url.pathname === "/sandbox/beacon") return html(response, 200, SANDBOX_BEACON_HTML);
      const asset = request.method === "GET" ? moduleAssetForPath(url.pathname) : undefined;
      if (asset) return serveAsset(response, asset);
      if (request.method === "POST" && url.pathname === "/sandbox/diagnostics/client") {
        requireSameOrigin(request);
        const now = Date.now();
        const remote = request.socket.remoteAddress ?? "unknown";
        const bucket = clientDiagnosticBuckets.get(remote);
        if (!bucket || now - bucket.start >= 60_000) clientDiagnosticBuckets.set(remote, { start: now, count: 1 });
        else if (bucket.count >= CLIENT_DIAGNOSTIC_LIMIT) return json(response, 429, { accepted: false, reason: "rate_limited" });
        else bucket.count += 1;
        const raw = await readBody(request, 32 * 1024);
        let payload: unknown;
        try { payload = JSON.parse(raw.toString("utf8")); } catch { throw new WebHostError(400, "Invalid diagnostic JSON"); }
        const events = payload && typeof payload === "object" && Array.isArray((payload as { events?: unknown }).events) ? (payload as { events: unknown[] }).events.slice(0, 20) : [];
        for (const item of events) {
          if (!item || typeof item !== "object" || Array.isArray(item)) continue;
          const value = item as Record<string, unknown>;
          const safe: Record<string, unknown> = {};
          for (const key of ["type", "timestamp", "page", "build", "userAgent", "message", "stack", "source", "line", "column", "tag", "readyState", "method", "path", "status", "localStorageKeys", "sessionStorageKeys"]) {
            const field = value[key];
            if (typeof field === "string") safe[key] = field.slice(0, key === "stack" || key === "message" ? 3000 : 500);
            else if (typeof field === "number" || typeof field === "boolean") safe[key] = field;
            else if (Array.isArray(field) && (key === "localStorageKeys" || key === "sessionStorageKeys")) safe[key] = field.filter((entry): entry is string => typeof entry === "string").slice(0, 80).map((entry) => entry.slice(0, 100));
          }
          // Emit into Hostless runtime logs so the existing diagnostics workflow can retrieve it.
          console.error("[browser-client-diagnostic]", JSON.stringify({ node: process.env.APOLLO_NODE_ROLE ?? "node1", ...safe }));
        }
        return json(response, 202, { accepted: events.length });
      }
      if (request.method === "GET" && url.pathname === "/sandbox/health") return sandboxHealth(response, spmtOrigin, fetchImpl, buildSha);
      if (request.method === "GET" && url.pathname === "/sandbox/candidate-app" && options.candidateManifest) return json(response, 200, options.candidateManifest);
      if (request.method === "POST" && url.pathname === "/sandbox/developer/import-manifest") {
        requireSameOrigin(request);
        return await importDeveloperManifest(response, request, spmtOrigin, fetchImpl, await readJsonBody(request), options.candidateManifest);
      }
      if (nebulaArcadeOrigin && nebulaArcadeProxyPath(url.pathname)) {
        if (!["GET", "HEAD"].includes(request.method ?? "GET")) requireSameOrigin(request);
        return proxyNebulaArcade(response, request, url, nebulaArcadeOrigin, fetchImpl);
      }
      if (request.method === "POST" && ["/auth/logout", "/sandbox/auth/logout"].includes(url.pathname)) {
        requireSameOrigin(request);
        const upstream = await fetchImpl(`${spmtOrigin}/v1/auth/logout`, {method:"POST", headers:{cookie:request.headers.cookie ?? ""}, redirect:"manual", signal:AbortSignal.timeout(10000)});
        if (!upstream.ok) throw new WebHostError(503, "Sign-out could not complete. Please retry.");
        await upstream.arrayBuffer();
        return json(response, 200, { ok: true }, { "set-cookie": clearSessionCookie() });
      }
      if (request.method === "POST" && ["/auth/login", "/sandbox/auth/login"].includes(url.pathname)) {
        requireSameOrigin(request);
        return login(response, spmtOrigin, fetchImpl, await readJsonBody(request));
      }
      if (request.method === "POST" && ["/auth/register", "/sandbox/auth/register"].includes(url.pathname)) {
        requireSameOrigin(request);
        return register(response, spmtOrigin, fetchImpl, await readJsonBody(request));
      }
      if (overlayRequest) {
        return await proxy(response, request, url, spmtOrigin, fetchImpl, true);
      }
      if(request.method==="POST"&&socialStreamIngress(url.pathname)){
        // Dedicated bearer-authenticated ingestion; never accepts a browser session as bridge authority.
        if(!/^Bearer ss_[A-Za-z0-9_-]{43}$/.test(request.headers.authorization??""))return json(response,401,{message:"A Social Stream bridge key is required"});
        return await proxy(response,request,url,spmtOrigin,fetchImpl,false,true);
      }
      if ((url.pathname.startsWith("/v1/") || url.pathname.startsWith("/health/")) && browserProxyAllowed(request.method ?? "GET", url.pathname)) {
        if (!["GET", "HEAD"].includes(request.method ?? "GET")) requireSameOrigin(request);
        return await proxy(response, request, url, spmtOrigin, fetchImpl);
      }
      return json(response, 404, { error: "not_found" });
    } catch (error) {
      const status = error instanceof WebHostError ? error.status : 500;
      if (overlayRequest) return transparentOverlayResponse(response, status);
      return json(response, status, { error: status === 500 ? "internal" : "invalid_request", message: error instanceof Error ? error.message : "unknown error" });
    }
  });
  return {
    server,
    listen() { return new Promise<void>((done, reject) => { server.once("error", reject); server.listen(options.port ?? 8080, options.host ?? "0.0.0.0", () => { server.off("error", reject); done(); }); }); },
    close() { return new Promise<void>((done, reject) => server.close((error) => error ? reject(error) : done())); },
  };
}

export function validateIntegratedWebEnvironment(environment: NodeJS.ProcessEnv): {
  spmtOrigin: string;
  nebulaArcadeOrigin?: string;
  greenAppOrigins?: Partial<Record<"discord-stream-hub" | "streamweaver" | "hearmeout" | "mountainview" | "companion", string>>;
  candidateManifest?: AppCatalogRegistrationV1;
} {
  const runtimeMode = environment.SPMT_RUNTIME_MODE;
  if (runtimeMode === "sandbox") {
    const checked = validateSandboxWebEnvironment(environment);
    const greenAppOrigins: NonNullable<ReturnType<typeof validateIntegratedWebEnvironment>["greenAppOrigins"]> = {};
    for (const [appId, name] of [["discord-stream-hub", "DSH_WEB_ORIGIN"], ["streamweaver", "STREAMWEAVER_WEB_ORIGIN"], ["hearmeout", "HEARMEOUT_WEB_ORIGIN"], ["mountainview", "MOUNTAINVIEW_WEB_ORIGIN"], ["companion", "COMPANION_WEB_ORIGIN"]] as const) {
      const value = environment[name];
      if (value) greenAppOrigins[appId] = requireLoopbackOrigin(value);
    }
    return { ...checked, ...(Object.keys(greenAppOrigins).length ? { greenAppOrigins } : {}) };
  }
  if (runtimeMode !== "production") throw new Error("SPMT_RUNTIME_MODE must be production or sandbox");
  const serviceOrigin = (value: string, name: string) => {
    let url: URL;
    try { url = new URL(value); } catch { throw new Error(`${name} must be an absolute URL`); }
    const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
    if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) throw new Error(`${name} must use HTTPS, or loopback HTTP for a co-located service`);
    if (url.username || url.password || url.pathname !== "/" || url.search || url.hash) throw new Error(`${name} must be a credential-free origin`);
    return url.origin;
  };
  serviceOrigin(environment.SPMT_ORIGIN ?? "", "SPMT_ORIGIN");
  // Node 1 proxies StreamWeaver shell frames to the live Node 2 Hostless origin through STREAMWEAVER_WEB_ORIGIN. Keep remote origins optional so the authority can boot before peer apps are provisioned.
  const greenAppOrigins: Partial<Record<"discord-stream-hub" | "streamweaver" | "hearmeout" | "mountainview" | "companion", string>> = {};
  for (const [appId, name] of [["discord-stream-hub", "DSH_WEB_ORIGIN"], ["streamweaver", "STREAMWEAVER_WEB_ORIGIN"], ["hearmeout", "HEARMEOUT_WEB_ORIGIN"], ["mountainview", "MOUNTAINVIEW_WEB_ORIGIN"], ["companion", "COMPANION_WEB_ORIGIN"]] as const) {
    const value = environment[name];
    if (value) greenAppOrigins[appId] = serviceOrigin(value, name);
  }
  return {
    spmtOrigin: serviceOrigin(environment.SPMT_ORIGIN ?? "", "SPMT_ORIGIN"),
    ...(environment.NEBULA_ARCADE_ORIGIN ? { nebulaArcadeOrigin: serviceOrigin(environment.NEBULA_ARCADE_ORIGIN, "NEBULA_ARCADE_ORIGIN") } : {}),
    ...(Object.keys(greenAppOrigins).length ? { greenAppOrigins } : {}),
  };
}

export function validateSandboxWebEnvironment(environment: NodeJS.ProcessEnv) {
  if (environment.SPMT_RUNTIME_MODE !== "sandbox") throw new Error("SPMT_RUNTIME_MODE=sandbox is required");
  if (environment.SPMT_OUTBOUND_MODE !== "disabled") throw new Error("SPMT_OUTBOUND_MODE=disabled is required");
  if (!environment.SPMT_SANDBOX_ID || !/^[a-z0-9-]{3,80}$/.test(environment.SPMT_SANDBOX_ID)) throw new Error("SPMT_SANDBOX_ID must be a lowercase sandbox namespace");
  const present = PROVIDER_ENV_NAMES.filter((name) => Boolean(environment[name]));
  if (present.length) throw new Error(`Sandbox web host rejects provider or infrastructure credentials: ${present.join(", ")}`);
  return { spmtOrigin: requireLoopbackOrigin(environment.SPMT_ORIGIN ?? "http://127.0.0.1:3000"), ...(environment.NEBULA_ARCADE_ORIGIN ? { nebulaArcadeOrigin: requireLoopbackOrigin(environment.NEBULA_ARCADE_ORIGIN) } : {}), ...(environment.SPMT_SANDBOX_CANDIDATE_MANIFEST ? { candidateManifest: candidateManifest(environment.SPMT_SANDBOX_CANDIDATE_MANIFEST) } : {}) };
}

async function serveAsset(response: ServerResponse, asset: { file: string; type: string }) {
  const data = await readFile(asset.file);
  response.writeHead(200, { "content-type": asset.type, "content-length": data.byteLength, "cache-control": "public, max-age=300", "x-content-type-options": "nosniff" });
  response.end(data);
}

async function sandboxHealth(response: ServerResponse, origin: string, fetchImpl: typeof fetch, buildSha: string) {
  try {
    const upstream = await fetchImpl(`${origin}/health/ready`, { signal: AbortSignal.timeout(5000), redirect: "manual" });
    const body = await limitedResponseBody(upstream);
    return json(response, upstream.ok ? 200 : 503, { ready: upstream.ok, web: { ready: true, buildSha }, spmt: parseJson(body) });
  } catch (error) {
    return json(response, 503, { ready: false, web: { ready: true, buildSha }, spmt: { error: error instanceof Error ? error.message : "unavailable" } });
  }
}

async function login(response: ServerResponse, origin: string, fetchImpl: typeof fetch, body: Record<string, unknown>) {
  const credentials = credentialsFrom(body);
  const upstream = await upstreamJson(fetchImpl, `${origin}/v1/auth/login`, credentials);
  const headers = sessionHeaders(upstream.response);
  if (!upstream.response.ok) return json(response, upstream.response.status, upstream.body, headers);
  return json(response, 200, { profile: record(upstream.body)?.profile ?? null }, headers);
}

async function register(response: ServerResponse, origin: string, fetchImpl: typeof fetch, body: Record<string, unknown>) {
  const credentials = credentialsFrom(body, true);
  const displayName = requiredText(body.displayName, "displayName", 120);
  const created = await upstreamJson(fetchImpl, `${origin}/v1/auth/register`, { ...credentials, displayName });
  if (!created.response.ok) return json(response, created.response.status, created.body);
  const signedIn = await upstreamJson(fetchImpl, `${origin}/v1/auth/login`, credentials);
  if (!signedIn.response.ok) return json(response, 502, { error: "sandbox_login_failed", message: "The account was created, but the isolated session could not be opened." });
  return json(response, 201, { profile: record(created.body)?.profile ?? null, tenantId: record(created.body)?.tenantId ?? null }, sessionHeaders(signedIn.response));
}

async function importDeveloperManifest(response: ServerResponse, request: IncomingMessage, origin: string, fetchImpl: typeof fetch, body: Record<string, unknown>, candidate?: AppCatalogRegistrationV1) {
  await requireCatalogPublisher(request, origin, fetchImpl);
  const source = requiredText(body.manifestUrl, "manifestUrl", 2048);
  if (source === "/sandbox/candidate-app") {
    if (!candidate) throw new WebHostError(404, "The sandbox example manifest is unavailable");
    return json(response, 200, normalizeDeveloperManifest(candidate));
  }
  let manifestUrl: URL;
  try { manifestUrl = new URL(source); } catch { throw new WebHostError(400, "manifestUrl must be an absolute HTTPS URL"); }
  if (manifestUrl.protocol !== "https:") throw new WebHostError(400, "manifestUrl must use HTTPS");
  if (manifestUrl.username || manifestUrl.password) throw new WebHostError(400, "manifestUrl may not contain embedded credentials");
  if (manifestUrl.port && manifestUrl.port !== "443") throw new WebHostError(400, "manifestUrl may not use a nonstandard port");
  if (manifestUrl.hash) throw new WebHostError(400, "manifestUrl may not contain a fragment");
  if (privateManifestHostname(manifestUrl.hostname)) throw new WebHostError(400, "manifestUrl may not target a local or private host");
  let upstream: Response;
  try {
    upstream = await fetchImpl(manifestUrl, { headers: { accept: "application/json" }, redirect: "manual", signal: AbortSignal.timeout(7000) });
  } catch (error) {
    throw new WebHostError(502, `Manifest fetch failed: ${error instanceof Error ? error.message : "network unavailable"}`);
  }
  if (upstream.status >= 300 && upstream.status < 400) throw new WebHostError(400, "Manifest redirects are not allowed");
  if (!upstream.ok) throw new WebHostError(502, `Manifest host returned HTTP ${upstream.status}`);
  const contentType = upstream.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (contentType !== "application/json" && !contentType.endsWith("+json")) throw new WebHostError(400, "Manifest response must use a JSON content type");
  const encoded = await limitedBody(upstream, MAX_MANIFEST_BYTES, "Manifest response is too large");
  let parsed: unknown;
  try { parsed = JSON.parse(encoded.toString("utf8")); } catch { throw new WebHostError(400, "Manifest response is not valid JSON"); }
  return json(response, 200, normalizeDeveloperManifest(parsed));
}

// The Lost Signal roads. The session check follows the verified-session
// pattern requireVerifiedCommlinkSession established for Commlink; the egg
// record rides the canonical platform event stream (see lost-signal.ts).
async function requireSignalSession(request: IncomingMessage, origin: string, fetchImpl: typeof fetch) {
  if (!request.headers.cookie) throw new WebHostError(401, "SPMT sign-in required");
  let upstream: Response;
  try {
    upstream = await fetchImpl(`${origin}/v1/session`, {
      headers: { accept: "application/json", cookie: request.headers.cookie, "x-spmt-app": "spacemountain" },
      redirect: "manual",
      signal: AbortSignal.timeout(5000),
    });
  } catch {
    throw new WebHostError(503, "The Lost Signal cannot verify the SPMT session");
  }
  const encoded = await limitedResponseBody(upstream);
  if (!upstream.ok) {
    if (upstream.status === 401) throw new WebHostError(401, "SPMT sign-in required");
    if (upstream.status === 403) throw new WebHostError(403, "The SPMT session is not authorized for the Lost Signal");
    throw new WebHostError(503, "The Lost Signal cannot verify the SPMT session");
  }
  const principal = record(parseJson(encoded));
  const actorId = typeof principal?.actorId === "string" ? principal.actorId.trim() : "";
  const tenantIds = Array.isArray(principal?.tenantIds)
    ? principal.tenantIds.filter((tenantId): tenantId is string => typeof tenantId === "string" && tenantId.trim().length > 0)
    : [];
  if (!actorId || tenantIds.length === 0) throw new WebHostError(403, "The Lost Signal requires a verified user and tenant");
  return { actorId, tenantIds };
}

interface SignalEggState {
  record: LostSignalEggRecordV1;
  revision: number;
  etag: string;
}

async function fetchSignalEggState(
  request: IncomingMessage,
  origin: string,
  fetchImpl: typeof fetch,
  session: { actorId: string; tenantIds: string[] },
): Promise<SignalEggState> {
  const params = new URLSearchParams({ type: LOST_SIGNAL_EGG_EVENT_TYPE, sourceAppId: session.actorId, limit: "200" });
  let upstream: Response;
  try {
    upstream = await fetchImpl(`${origin}/v1/events?${params}`, {
      headers: { accept: "application/json", cookie: request.headers.cookie ?? "", "x-spmt-app": "spacemountain", "x-spmt-tenant": session.tenantIds[0]! },
      redirect: "manual",
      signal: AbortSignal.timeout(5000),
    });
  } catch {
    throw new WebHostError(503, "The Lost Signal egg record could not be read");
  }
  const encoded = await limitedResponseBody(upstream);
  if (!upstream.ok) throw new WebHostError(503, "The Lost Signal egg record could not be read");
  const parsed = parseJson(encoded);
  const events = Array.isArray(parsed) ? (parsed as Array<Record<string, unknown>>) : [];
  const { record: eggRecord, completions } = lostSignalRecordFromEvents(events, session.actorId);
  return { record: eggRecord, revision: completions, etag: `"lost-signal-${completions}"` };
}

function signalAppStateData(state: SignalEggState): Record<string, unknown> {
  return { eggs: { signal: { ...state.record } } };
}

async function publishSignalCompletion(
  request: IncomingMessage,
  origin: string,
  fetchImpl: typeof fetch,
  session: { actorId: string; tenantIds: string[] },
  win: { wins: number; discoveredAt?: string; lastWonAt?: string; source?: string },
): Promise<void> {
  let upstream: Response;
  try {
    upstream = await fetchImpl(`${origin}/v1/events`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        cookie: request.headers.cookie ?? "",
        "x-spmt-app": "spacemountain",
        "x-spmt-tenant": session.tenantIds[0]!,
        "idempotency-key": `egg:${session.actorId}:signal:${win.wins}`,
      },
      body: JSON.stringify({
        type: LOST_SIGNAL_EGG_EVENT_TYPE,
        payload: {
          schemaVersion: 1,
          userId: session.actorId,
          egg: "signal",
          completed: true,
          wins: win.wins,
          ...(win.discoveredAt ? { discoveredAt: win.discoveredAt } : {}),
          ...(win.lastWonAt ? { lastWonAt: win.lastWonAt } : {}),
          source: win.source ?? "spmt-live-signal",
        },
      }),
      redirect: "manual",
      signal: AbortSignal.timeout(5000),
    });
  } catch {
    throw new WebHostError(502, "The Lost Signal win could not be recorded");
  }
  await upstream.arrayBuffer().catch(() => undefined);
  if (!upstream.ok) throw new WebHostError(502, "The Lost Signal win could not be recorded");
}

// spmt-live's POST /api/signal/transmission, re-expressed: same cooldown,
// same response shape, same fallback-on-failure behavior (see lost-signal.ts).
async function lostSignalTransmission(response: ServerResponse, request: IncomingMessage, origin: string, fetchImpl: typeof fetch) {
  const session = await requireSignalSession(request, origin, fetchImpl);
  if (!lostSignalCooldown.tryAcquire(session.actorId)) return json(response, 429, { error: "Receiver is still retuning" });
  const body = await readJsonBody(request).catch(() => ({}) as Record<string, unknown>);
  const state = await fetchSignalEggState(request, origin, fetchImpl, session);
  const runSeed = typeof body.runSeed === "string" && body.runSeed.trim() ? body.runSeed.trim().slice(0, 120) : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  try {
    const { packet } = await generateLostSignalPacket({ wins: state.record.wins, runSeed, fetchImpl });
    return json(response, 200, { ok: true, packet, wins: state.record.wins, source: "ai" });
  } catch (error) {
    console.warn("[LostSignalTransmission] AI generation unavailable; using fallback packet", error);
    return json(response, 200, { ok: true, packet: lostSignalFallbackPacket(state.record.wins), wins: state.record.wins, source: "fallback" });
  }
}

// The game page's app-state read: his record, in his shape. A missing record
// answers 404, which is the case his page was written against.
async function lostSignalAppStateRead(response: ServerResponse, request: IncomingMessage, origin: string, fetchImpl: typeof fetch) {
  const session = await requireSignalSession(request, origin, fetchImpl);
  const state = await fetchSignalEggState(request, origin, fetchImpl, session);
  if (state.revision === 0) return json(response, 404, { error: "not_found" });
  return json(response, 200, { revision: state.revision, data: signalAppStateData(state) }, { etag: state.etag });
}

// The game page's app-state write: a win becomes one canonical completion
// event (idempotent per win count, so the page's 409-retry and reconnect
// retries can never double-record), and the shell's own egg reconcile picks
// the record up from the same event stream.
async function lostSignalAppStateWrite(response: ServerResponse, request: IncomingMessage, origin: string, fetchImpl: typeof fetch) {
  const session = await requireSignalSession(request, origin, fetchImpl);
  const body = await readJsonBody(request);
  const win = parseLostSignalWinWrite(body);
  if (!win) throw new WebHostError(400, "Only a completed Lost Signal record can be saved on this road");
  const state = await fetchSignalEggState(request, origin, fetchImpl, session);
  const ifMatch = request.headers["if-match"];
  if (ifMatch && ifMatch !== state.etag) return json(response, 409, { error: "conflict", message: "The Lost Signal record changed; retry with the current revision" });
  if (win.wins > state.record.wins) {
    const discoveredAt = win.discoveredAt ?? state.record.discoveredAt;
    await publishSignalCompletion(request, origin, fetchImpl, session, {
      wins: win.wins,
      ...(discoveredAt ? { discoveredAt } : {}),
      ...(win.lastWonAt ? { lastWonAt: win.lastWonAt } : {}),
      ...(win.source ? { source: win.source } : {}),
    });
  }
  const next = await fetchSignalEggState(request, origin, fetchImpl, session);
  return json(response, 200, { revision: next.revision, data: signalAppStateData(next) }, { etag: next.etag });
}

async function requireVerifiedCommlinkSession(request: IncomingMessage, origin: string, fetchImpl: typeof fetch) {
  if (!request.headers.cookie) throw new WebHostError(401, "A verified SPMT session is required to open Commlink");
  let upstream: Response;
  try {
    upstream = await fetchImpl(`${origin}/v1/session`, {
      headers: { accept: "application/json", cookie: request.headers.cookie, "x-spmt-app": "spacemountain" },
      redirect: "manual",
      signal: AbortSignal.timeout(5000),
    });
  } catch {
    throw new WebHostError(503, "Commlink cannot verify the SPMT tenant session");
  }
  const encoded = await limitedResponseBody(upstream);
  if (!upstream.ok) {
    if (upstream.status === 401) throw new WebHostError(401, "A verified SPMT session is required to open Commlink");
    if (upstream.status === 403) throw new WebHostError(403, "The SPMT session is not authorized for Commlink");
    throw new WebHostError(503, "Commlink cannot verify the SPMT tenant session");
  }
  const principal = record(parseJson(encoded));
  const actorId = typeof principal?.actorId === "string" ? principal.actorId.trim() : "";
  const tenantIds = Array.isArray(principal?.tenantIds)
    ? principal.tenantIds.filter((tenantId): tenantId is string => typeof tenantId === "string" && tenantId.trim().length > 0)
    : [];
  if (!actorId || tenantIds.length === 0) throw new WebHostError(403, "Commlink requires a verified user and tenant");
  return { actorId, tenantIds };
}

async function requireCatalogPublisher(request: IncomingMessage, origin: string, fetchImpl: typeof fetch) {
  if (!request.headers.cookie) throw new WebHostError(401, "Sign in before importing a manifest");
  const upstream = await fetchImpl(`${origin}/v1/session`, { headers: { accept: "application/json", cookie: request.headers.cookie, "x-spmt-app": "spacemountain" }, redirect: "manual", signal: AbortSignal.timeout(5000) });
  const encoded = await limitedResponseBody(upstream);
  if (!upstream.ok) throw new WebHostError(upstream.status === 401 || upstream.status === 403 ? upstream.status : 502, "The SPMT session could not be verified");
  const principal = record(parseJson(encoded));
  const scopes = Array.isArray(principal?.scopes) ? principal.scopes.filter((scope): scope is string => typeof scope === "string") : [];
  if (!scopes.includes("apps:register")) throw new WebHostError(403, "Only an authorized catalog publisher may import a manifest");
}

function normalizeDeveloperManifest(value: unknown): AppCatalogRegistrationV1 {
  try { return assertAppCatalogRegistrationV1(value); }
  catch (error) { throw new WebHostError(400, error instanceof Error ? error.message : "The manifest is invalid"); }
}

function privateManifestHostname(hostname: string) {
  const normalized = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (normalized === "localhost" || normalized === "metadata.google.internal" || normalized.endsWith(".localhost") || normalized.endsWith(".local") || normalized.endsWith(".internal") || normalized.endsWith(".lan") || normalized.endsWith(".home") || normalized.endsWith(".arpa")) return true;
  const version = isIP(normalized);
  if (version === 4) {
    const [a = 0, b = 0] = normalized.split(".").map(Number);
    return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  }
  if (version === 6) return normalized === "::" || normalized === "::1" || normalized.startsWith("fc") || normalized.startsWith("fd") || normalized.startsWith("fe8") || normalized.startsWith("fe9") || normalized.startsWith("fea") || normalized.startsWith("feb");
  return false;
}

async function upstreamJson(fetchImpl: typeof fetch, url: string, body: Record<string, unknown>) {
  let response: Response;
  try { response = await fetchImpl(url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json" }, body: JSON.stringify(body), redirect: "manual", signal: AbortSignal.timeout(10000) }); }
  catch (error) { throw new WebHostError(503, `The isolated SPMT login service did not answer in time: ${error instanceof Error ? error.message : "unavailable"}`); }
  const encoded = await limitedResponseBody(response);
  return { response, body: parseJson(encoded) };
}

async function proxy(response: ServerResponse, request: IncomingMessage, url: URL, origin: string, fetchImpl: typeof fetch, overlay = false, bridge = false) {
  const method = request.method ?? "GET";
  const headers = new Headers({ accept: request.headers.accept ?? "application/json", "x-spmt-app": "spacemountain" });
  if (request.headers["content-type"]) headers.set("content-type", request.headers["content-type"]);
  if (!bridge && request.headers.cookie) headers.set("cookie", request.headers.cookie);
  if ((url.pathname === "/v1/auth/linked-provider-recovery/start" || /^\/v1\/identity\/providers\/(?:twitch|discord)\/start$/.test(url.pathname)) && typeof request.headers.host === "string") headers.set("x-spmt-browser-host", request.headers.host);
  // The development door's check is origin-bound on the authority (same
  // allowlist as the form sign-in), so the browser's Origin must cross the
  // proxy for this one path; the generic proxy otherwise rebuilds headers.
  if (url.pathname === "/v1/auth/dev-door" && typeof request.headers.origin === "string") headers.set("origin", request.headers.origin);
  if(bridge)headers.set("authorization",request.headers.authorization!);
  if(overlay)for(const name of ["x-spmt-listener-id","x-spmt-listener-state","x-spmt-listener-event"]){const value=request.headers[name];if(typeof value==="string")headers.set(name,value);}
  if (typeof request.headers["x-spmt-tenant"] === "string") headers.set("x-spmt-tenant", request.headers["x-spmt-tenant"]);
  if (typeof request.headers["x-correlation-id"] === "string") headers.set("x-correlation-id", request.headers["x-correlation-id"]);
  if (typeof request.headers["idempotency-key"] === "string") headers.set("idempotency-key", request.headers["idempotency-key"]);
  const media = url.pathname.startsWith("/v1/media/");
  if(media && request.headers.range)headers.set("range",request.headers.range);
  const body = ["GET", "HEAD"].includes(method) ? undefined : await readBody(request, media && url.pathname === "/v1/media/assets" ? 8 * 1024 * 1024 : bridge ? 64000 : MAX_BODY_BYTES);
  let upstream: Response;
  try {
    upstream = await fetchImpl(`${origin}${url.pathname}${url.search}`, {
      method,
      headers,
      ...(body ? { body } : {}),
      redirect: "manual",
      signal: AbortSignal.timeout(10000),
    });
  } catch (error) {
    throw new WebHostError(503, `SPMT is temporarily unavailable: ${error instanceof Error ? error.message : "network error"}`);
  }
  const encoded = media ? await limitedBody(upstream, 8 * 1024 * 1024, "Media response is too large") : await limitedResponseBody(upstream);
  // An overlay occupies the whole workspace. Auth or renderer failures must not
  // paint a browser error document over the shell, and must retain their status.
  if (overlay && !upstream.ok) return transparentOverlayResponse(response, upstream.status >= 400 ? upstream.status : 502);
  const responseHeaders: Record<string, string | string[]> = {
    "content-type": upstream.headers.get("content-type") ?? "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": String(encoded.byteLength),
  };
  if(media){for(const name of ["content-range","accept-ranges","content-disposition","x-content-type-options","cross-origin-resource-policy","access-control-allow-origin","access-control-expose-headers"]){const value=upstream.headers.get(name);if(value)responseHeaders[name]=value;}if(method==="HEAD")responseHeaders["content-length"]=upstream.headers.get("content-length")??"0";}
  if (overlay) {

    for (const name of ["referrer-policy", "cross-origin-resource-policy", "permissions-policy"]) {
      const value = upstream.headers.get(name);
      if (value) responseHeaders[name] = value;
    }
  }
  const location = upstream.headers.get("location");
  if (location) responseHeaders.location = location;
  const cookies = upstream.status < 500 ? getSetCookies(upstream.headers) : [];
  if (cookies.length) responseHeaders["set-cookie"] = cookies;
  response.writeHead(upstream.status, responseHeaders);
  response.end(encoded);
}

function socialStreamIngress(pathname:string){return /^\/v1\/commlink\/social-stream\/[A-Za-z0-9._:@-]{1,200}$/.test(pathname);}

function overlayOutputPath(pathname: string) {
  return /^\/t\/[A-Za-z0-9._:@-]{1,200}\/(?:public|personal)(?:\/source\/[A-Za-z0-9._:@%/-]{1,600})?$/.test(pathname)
    || /^\/o\/[A-Za-z0-9_-]{16,512}(?:\/source\/[A-Za-z0-9._:@%/-]{1,600})?$/.test(pathname);
}

function transparentOverlayResponse(response: ServerResponse, status: number) {

  
  return html(response, status, '<!doctype html><meta charset="utf-8"><title>Overlay unavailable</title><style>html,body{margin:0;background:transparent}</style>');
}

async function proxyNebulaArcade(response: ServerResponse, request: IncomingMessage, url: URL, origin: string, fetchImpl: typeof fetch) {
  const method = request.method ?? "GET";
  const pathname = url.pathname === "/apps/nebula-arcade" ? "/" : url.pathname;
  const headers = new Headers({ accept: request.headers.accept ?? "*/*" });
  if (request.headers["content-type"]) headers.set("content-type", request.headers["content-type"]);
  if (!["GET", "HEAD"].includes(method)) headers.set("origin", origin);
  const body = ["GET", "HEAD"].includes(method) ? undefined : await readBody(request);
  const upstream = await fetchImpl(`${origin}${pathname}${url.search}`, { method, headers, ...(body ? { body } : {}), redirect: "manual", signal: AbortSignal.timeout(10000) });
  const encoded = await limitedResponseBody(upstream);

  
  const upstreamBuild = upstream.headers.get("x-spmt-build-sha");
  if (upstreamBuild && /^[a-f0-9]{40}$/.test(upstreamBuild)) response.setHeader("x-spmt-build-sha", upstreamBuild);
  response.writeHead(upstream.status, {
    "content-type": upstream.headers.get("content-type") ?? "application/octet-stream",
    "content-length": encoded.byteLength,
    "cache-control": upstream.headers.get("cache-control") ?? "no-store",

  });
  response.end(encoded);
}

function nebulaArcadeProxyPath(pathname: string) {
  return pathname === "/apps/nebula-arcade" || pathname.startsWith("/assets/nebula-arcade-sandbox.") || pathname.startsWith("/assets/nebula-arcade/") || pathname.startsWith("/v1/nebula-arcade/") || pathname.startsWith("/v1/nebula/") || pathname.startsWith("/overlay/");
}

function browserProxyAllowed(method: string, pathname: string) {
  if (pathname === "/v1/auth/dev-door") return method === "POST";
  if (pathname === "/v1/auth/linked-provider-recovery/start") return method === "GET";
  if (pathname === "/v1/auth/linked-provider-recovery/password") return method === "POST";
  if(pathname==="/v1/identity/twitch-bots")return ["GET","POST"].includes(method);
  if(/^\/v1\/identity\/twitch-bots\/(start|callback)$/.test(pathname))return method==="GET";
  if (["/v1/assistant/conversation", "/v1/assistant/conversation/feed", "/v1/assistant/public-memory", "/v1/assistant/streams"].includes(pathname)) return method === "GET" || (method === "POST" && pathname === "/v1/assistant/conversation");
  if (/^\/v1\/assistant\/(conversation\/(control|clear|condense)|public-memory\/(clear|adjust|condense)|persona\/optimize)$/.test(pathname)) return method === "POST";
  if (/^\/v1\/assistant\/jobs\/[A-Za-z0-9._:-]+$/.test(pathname)) return method === "GET";
  if(pathname==="/v1/identity/providers/youtube/connections")return ["GET","POST"].includes(method);
  if(/^\/v1\/identity\/providers\/youtube\/(start|callback)$/.test(pathname))return method==="GET";
  if(/^\/v1\/commlink\/(operator|filters|ingestion-errors|social-stream)$/.test(pathname))return ["GET","POST"].includes(method);
  if (/^\/v1\/assistant\/(preferences|notes|speech\/(synthesize|transcribe|jobs\/[A-Za-z0-9._:-]+)|notes\/[^/]+)$/.test(pathname)) return ["GET","POST","DELETE"].includes(method);
  if(["GET","HEAD"].includes(method)&&/^\/v1\/media\/public\/[A-Za-z0-9_-]{43}$/.test(pathname))return true;
  if(pathname==="/v1/media/assets")return ["GET","POST"].includes(method);
  if(/^\/v1\/media\/assets\/[a-f0-9-]{36}$/.test(pathname))return ["GET","DELETE"].includes(method);
  if(/^\/v1\/media\/assets\/[a-f0-9-]{36}\/content$/.test(pathname))return ["GET","HEAD"].includes(method);
  if(/^\/v1\/media\/assets\/[a-f0-9-]{36}\/publication$/.test(pathname))return ["POST","DELETE"].includes(method);
  if (method === "GET") {
    if (["/v1/commlink/recipients", "/v1/commlink/mail"].includes(pathname)) return true;
    if (pathname === "/v1/simulation-rooms" || pathname === "/v1/simulation-rooms/events") return true;
    if (["/health/live", "/health/ready", "/v1/session", "/v1/auth/session/check", "/v1/auth/setup-options", "/v1/identity/providers", "/v1/workspace/profile", "/v1/overlay/tenant-outputs", "/v1/apps", "/v1/apps/installs", "/v1/entitlements", "/v1/usage/me", "/v1/events", "/v1/commlink/conversations", "/v1/commlink/messages", "/v1/commlink/live", "/v1/commlink/search", "/v1/notifications", "/v1/assistants/community", "/v1/stellar/context", "/v1/stellar/capabilities", "/v1/jobs", "/v1/stellar/me/export", "/v1/stellar/me", "/v1/operations/logs", "/v1/operations/coder", "/v1/operations/coder/jobs"].includes(pathname)) return true;
    return /^\/v1\/apps\/[^/]+$/.test(pathname) || /^\/v1\/jobs\/[^/]+$/.test(pathname) || /^\/v1\/identity\/providers\/(?:twitch|discord)\/start$/.test(pathname) || pathname === "/v1/onboarding/twitch/callback";
  }
  if (method === "PATCH" && pathname === "/v1/workspace/profile") return true;
  if (method === "POST" && (["/v1/commlink/mail", "/v1/commlink/shadow-messages", "/v1/commlink/read-all"].includes(pathname) || /^\/v1\/commlink\/conversations\/[^/]+\/read$/.test(pathname))) return true;
  if (method === "DELETE" && pathname === "/v1/simulation-rooms") return true;
  if (method === "DELETE" && (pathname === "/v1/stellar/me" || /^\/v1\/identity\/providers\/[^/]+\/[^/]+$/.test(pathname))) return true;
  if (method === "POST") return pathname === "/v1/auth/session/bridge-login" || pathname === "/v1/apps" || pathname === "/v1/simulation-rooms" || pathname === "/v1/simulation-rooms/events" || pathname === "/v1/simulation-rooms/input" || /^\/v1\/apps\/[^/]+\/(?:install|disable|suspend)$/ || /^\/v1\/apps\/submissions\/[^/]+\/review$/.test(pathname) || /^\/v1\/notifications\/[^/]+\/read$/.test(pathname) || pathname === "/v1/commlink/messages" || pathname === "/v1/assistants/community/invocations" || pathname === "/v1/operations/coder/jobs";
  return false;
}

function applySecurityHeaders(response: ServerResponse, nonce: string, request?: IncomingMessage) {
  // Discord Activity iframe (frame_id/instance_id, discordsays host):
  // same-origin CORP/COOP here is exactly what Chromium blocks with
  // ERR_BLOCKED_BY_RESPONSE, so Activity loads get Discord framing.
  const url = request?.url ?? "";
  const host = String(request?.headers.host ?? "");
  const referer = String(request?.headers.referer ?? "");
  const activity = /[?&](?:frame_id|instance_id)=/.test(url) || host.endsWith(".discordsays.com") || referer.includes(".discordsays.com");
  if (activity) {
    response.setHeader("cross-origin-resource-policy", "cross-origin");
    response.setHeader("content-security-policy", "frame-ancestors https://discord.com https://*.discord.com https://*.discordsays.com");
    response.setHeader("permissions-policy", "camera=(self), microphone=(self), autoplay=(self), display-capture=(self), geolocation=(), payment=(), usb=(), serial=(), bluetooth=()");
  } else {
    response.setHeader("cross-origin-opener-policy", "same-origin");
    response.setHeader("cross-origin-resource-policy", "same-origin");
    response.setHeader("permissions-policy", "camera=(), microphone=(self), geolocation=(), payment=(), usb=(), serial=(), bluetooth=()");
  }
  response.setHeader("referrer-policy", "no-referrer");
  response.setHeader("x-content-type-options", "nosniff");
}

function requireSameOrigin(request: IncomingMessage) {
  const value = request.headers.origin;
  const host = request.headers.host;
  if (!value || !host) throw new WebHostError(403, "A same-origin browser request is required");
  let origin: URL;
  try { origin = new URL(value); } catch { throw new WebHostError(403, "Request origin is invalid"); }
  if (!["http:", "https:"].includes(origin.protocol) || origin.host !== host) throw new WebHostError(403, "Cross-origin mutation is blocked");
}

function requireServiceOrigin(value: string) {
  let url: URL;
  try { url = new URL(value); } catch { throw new Error("Nebula Arcade origin must be an absolute URL"); }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname))) throw new Error("Nebula Arcade origin must use HTTPS, or loopback HTTP for local development");
  if (url.username || url.password || url.pathname !== "/" || url.search || url.hash) throw new Error("Nebula Arcade origin must be a credential-free origin");
  return url.origin;
}

function requireLoopbackOrigin(value: string) {
  let url: URL;
  try { url = new URL(value); } catch { throw new Error("SPMT_ORIGIN must be an absolute URL"); }
  if (url.protocol !== "http:") throw new Error("SPMT_ORIGIN must use local HTTP inside the Sprite");
  if (!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) throw new Error("SPMT_ORIGIN must resolve to loopback");
  if (url.username || url.password || url.pathname !== "/" || url.search || url.hash) throw new Error("SPMT_ORIGIN must be a credential-free origin");
  return url.origin;
}

function candidateManifest(source: string): AppCatalogRegistrationV1 {
  let value: unknown;
  try { value = JSON.parse(source); } catch { throw new Error("SPMT_SANDBOX_CANDIDATE_MANIFEST must be JSON"); }
  let item: AppCatalogRegistrationV1;
  try { item = assertAppCatalogRegistrationV1(value); }
  catch (error) { throw new Error(`Sandbox candidate manifest is invalid: ${error instanceof Error ? error.message : "invalid manifest"}`); }
  if (item.appId !== "nebula-arcade" || item.status !== "active") throw new Error("Sandbox candidate manifest is invalid");
  const launch = new URL(item.launchUrl);
  const local = launch.hostname === "localhost" || launch.hostname === "127.0.0.1";
  if ((!local && launch.protocol !== "https:") || (!local && !launch.hostname.endsWith(".sprites.app")) || launch.pathname !== "/apps/nebula-arcade") throw new Error("Sandbox candidate launch URL is invalid");
  return item;
}

async function readJsonBody(request: IncomingMessage) { const body = await readBody(request); const parsed = JSON.parse(body.toString("utf8")) as unknown; if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new WebHostError(400, "A JSON object is required"); return parsed as Record<string, unknown>; }
async function readBody(request: IncomingMessage, maximum = MAX_BODY_BYTES) { const chunks: Buffer[] = []; let total = 0; for await (const chunk of request) { const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk); total += part.byteLength; if (total > maximum) throw new WebHostError(413, "Request body is too large"); chunks.push(part); } return Buffer.concat(chunks); }
async function limitedResponseBody(response: Response) { return limitedBody(response, MAX_RESPONSE_BYTES, "SPMT response is too large"); }
async function limitedBody(response: Response, maximum: number, errorMessage: string) {
  const declared = Number(response.headers.get("content-length") ?? 0);
  if (declared > maximum) throw new WebHostError(502, errorMessage);
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maximum) { await reader.cancel(errorMessage); throw new WebHostError(502, errorMessage); }
    chunks.push(value);
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)), total);
}

function credentialsFrom(body: Record<string, unknown>, enforceRegistrationPasswordPolicy = false) { return { username: requiredText(body.username, "username", 120), password: requiredText(body.password, "password", 256, false, enforceRegistrationPasswordPolicy ? 12 : 1) }; }
function requiredText(value: unknown, name: string, max: number, trim = true, minimum = 1) { if (typeof value !== "string") throw new WebHostError(400, `${name} is required`); const result = trim ? value.trim() : value; if (!result || result.length > max) throw new WebHostError(400, `${name} is invalid`); if (result.length < minimum) throw new WebHostError(400, "Use a password that meets the SPMT account policy"); return result; }
function sessionHeaders(response: Response) { const cookies = getSetCookies(response.headers).filter((value) => value.startsWith("spmt_token=")); return cookies.length ? { "set-cookie": cookies } : {}; }
function getSetCookies(headers: Headers) { const value = headers as Headers & { getSetCookie?: () => string[] }; const result = value.getSetCookie?.() ?? []; if (result.length) return result; const single = headers.get("set-cookie"); return single ? [single] : []; }
function clearSessionCookie() { return ["spmt_token=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0", "spmt_donor_session=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0"]; }
function parseJson(value: Buffer) { try { return JSON.parse(value.toString("utf8")) as unknown; } catch { return { error: "invalid_upstream_response" }; } }
function record(value: unknown) { return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined; }
function html(response: ServerResponse, status: number, body: string) { return textResponse(response, status, body, "text/html; charset=utf-8", "no-store"); }
function textResponse(response: ServerResponse, status: number, body: string, type: string, cache: string) { const encoded = Buffer.from(body); response.writeHead(status, { "content-type": type, "content-length": encoded.byteLength, "cache-control": cache }); response.end(encoded); }
function json(response: ServerResponse, status: number, body: unknown, headers: Record<string, string | string[]> = {}) { const encoded = Buffer.from(JSON.stringify(body)); response.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": encoded.byteLength, "cache-control": "no-store", ...headers }); response.end(encoded); }

class WebHostError extends Error { constructor(readonly status: number, message: string) { super(message); } }

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const checked = validateSandboxWebEnvironment(process.env);
  const host = createSpaceMountainWebHost({ spmtOrigin: checked.spmtOrigin, port: Number(process.env.PORT ?? 8080), host: process.env.HOST ?? "0.0.0.0", buildSha: process.env.BUILD_SHA ?? "dev", ...(checked.nebulaArcadeOrigin ? { nebulaArcadeOrigin: checked.nebulaArcadeOrigin } : {}), ...(checked.candidateManifest ? { candidateManifest: checked.candidateManifest } : {}) });
  await host.listen();
}


