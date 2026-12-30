import { createAppFrameHost, measureShellLayout } from "@spmt/embed";
import type { EmbedBridgeMessageV1, RuntimeStateV1, ThemeTokensV1 } from "@spmt/contracts";
import { installProductBackdrop, resolveProductBackdrop, resolveProductTheme } from "@spmt/ui";
import { SpaceMountainShellUi as BaseShellUi, themedAppIconUrl, type SpaceMountainUiOptions } from "./shell-ui-base.js";
import { buildAppFrameTarget, type SpaceMountainAppCardV1, type SpaceMountainShellSnapshotV1 } from "./index.js";
import { OverlayBayParityController } from "./overlay-bay-ui.js";
export type { SpaceMountainUiOptions, SpaceMountainViewV1 } from "./shell-ui-base.js";
export { SPACE_MOUNTAIN_CSS } from "./shell-ui-base.js";

interface AppSurfacePageV1 { id: string; label: string; description?: string; glyph?: string; home?: boolean; group?: string; }
interface AppSurfaceManifestV1 {
  schemaVersion: 1;
  appId: string;
  scene: { imageUrl: string; imagePosition?: string };
  pages: AppSurfacePageV1[];
  shortcuts?: Array<{ id: string; label: string; pageId: string }>;
}
type AppSurfaceMessageV1 =
  | { protocol: "spmt.surface"; version: 1; type: "surface.manifest"; manifest: AppSurfaceManifestV1 }
  | { protocol: "spmt.surface"; version: 1; type: "page.changed"; appId: string; pageId: string }
  | { protocol: "spmt.surface"; version: 1; type: "shell.navigate"; appId: string; view: "account" | "settings" | "workspace" | "apps"; target?: string }
  | { protocol: "spmt.surface"; version: 1; type: "workspace.open"; appId: string; service: "commlink" | "overlay-bay" | "settings" }
  | { protocol: "spmt.surface"; version: 1; type: "simulation.open"; appId: string; roomId?: string };
function isAppSurfaceMessageV1(value: unknown): value is AppSurfaceMessageV1 {
  const message = record(value);
  if (!message || message.protocol !== "spmt.surface" || message.version !== 1) return false;
  if (message.type === "page.changed") return Boolean(text(message.appId) && text(message.pageId));
  if (message.type === "simulation.open") return Boolean(text(message.appId)) && (message.roomId === undefined || typeof message.roomId === "string" && message.roomId.length > 0 && message.roomId.length <= 200);
  if (message.type === "shell.navigate") return Boolean(text(message.appId) && ["account", "settings", "workspace", "apps"].includes(String(message.view)) && (message.target === undefined || (typeof message.target === "string" && message.target.length > 0 && message.target.length <= 64 && /^[a-z0-9][a-z0-9-_]*$/i.test(message.target))));
  if (message.type === "workspace.open") return Boolean(text(message.appId) && ["commlink", "overlay-bay", "settings"].includes(String(message.service)));
  if (message.type !== "surface.manifest") return false;
  const manifest = record(message.manifest);
  const scene = record(manifest?.scene);
  if (!manifest || manifest.schemaVersion !== 1 || !text(manifest.appId) || !scene || !text(scene.imageUrl) || !Array.isArray(manifest.pages) || !manifest.pages.length) return false;
  return manifest.pages.every((page) => { const item = record(page); return Boolean(item && text(item.id) && text(item.label)); });
}

const APPFRAME_PRESENTATION_STYLE_ID = "spmt-appframe-presentation-contract";
const APPFRAME_PRESENTATION_CSS = `
.spmt-shell-header-stack{box-sizing:border-box!important}
.spmt-cosmic-header{height:72px!important;min-height:72px!important;max-height:72px!important;box-sizing:border-box!important;overflow:hidden!important}
.spmt-brand-cluster{min-width:max-content;display:flex;align-items:center;gap:10px;flex:0 0 auto!important}
.spmt-brand{flex:0 1 auto!important}.spmt-brand strong{display:block!important}
.spmt-header-clocks{flex:0 0 auto!important;margin-left:0!important}
.spmt-header-actions{min-width:0!important;flex:1 1 auto!important;overflow-x:auto!important;overflow-y:hidden!important;justify-content:flex-start!important;scrollbar-width:none!important}.spmt-header-actions::-webkit-scrollbar{display:none!important}
.spmt-embedded-app-shell{box-sizing:border-box!important;border:1px solid var(--theme-border,var(--border))!important;border-radius:var(--spmt-radius-6xl)!important;background:transparent!important;box-shadow:none!important;overflow:hidden!important}
.spmt-embedded-app-shell iframe[data-shell-app-frame]{display:block!important;width:100%!important;height:100%!important;border:0!important;border-radius:inherit!important;background:transparent!important;color-scheme:dark!important}
.spmt-space-root .spmt-space-main{padding:0!important;overflow:hidden!important}
.spmt-space-root[data-spmt-view="home"] .spmt-hero{width:100%!important;height:100%!important;box-sizing:border-box!important}
.spmt-space-root[data-spmt-view="home"] .spmt-hero-logo-large{width:min(100%,760px)!important;height:min(58cqh,520px)!important;max-width:none!important;max-height:none!important}
.spmt-space-root[data-spmt-view="app"] .spmt-space-main{position:fixed!important;right:14px!important;bottom:14px!important;left:14px!important;width:auto!important;max-width:none!important;height:auto!important;min-height:0!important;margin:0!important;padding:0!important;overflow:hidden!important}
.spmt-space-root[data-spmt-view="app"] .spmt-embedded-app-shell{width:100%!important;height:100%!important;min-height:0!important;overflow:hidden!important}
.spmt-rocket-dock{z-index:860!important}.spmt-workspace-tray{z-index:870!important}.spmt-shell-header-stack{z-index:880!important}
.spmt-dock-owned header{position:sticky;top:0;z-index:2;display:grid;grid-template-columns:26px minmax(0,1fr);align-items:center;gap:7px;padding:5px 5px 7px;background:linear-gradient(180deg,rgba(8,9,14,.96),rgba(8,9,14,.72));font-size:10.5px}.spmt-dock-owned header img{width:26px;height:26px;object-fit:contain}.spmt-dock-owned header strong{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.spmt-surface-glyph{width:27px;height:27px;display:grid;place-items:center;flex:0 0 auto;border:1px solid color-mix(in srgb,var(--accent2) 25%,transparent);border-radius:var(--spmt-radius-sm);color:var(--accent2);font-size:13px;font-weight:900}.spmt-dock-owned button[aria-current="page"]{color:#fff;border-color:color-mix(in srgb,var(--accent) 34%,transparent);background:color-mix(in srgb,var(--accent) 14%,transparent);box-shadow:inset 3px 0 0 var(--accent)}
.spmt-space-root *{scrollbar-width:thin;scrollbar-color:transparent transparent}.spmt-space-root *:hover{scrollbar-color:color-mix(in srgb,var(--accent) 62%,transparent) transparent}.spmt-space-root *::-webkit-scrollbar{width:4px;height:4px}.spmt-space-root *::-webkit-scrollbar-track{background:transparent}.spmt-space-root *::-webkit-scrollbar-thumb{border-radius:var(--spmt-radius-pill);background:transparent}.spmt-space-root *:hover::-webkit-scrollbar-thumb{background:color-mix(in srgb,var(--accent) 62%,transparent)}
.spmt-dock-group{display:flex;flex-direction:column;gap:2px}.spmt-dock-group>summary{cursor:pointer;list-style:none;padding:9px 8px 4px;font-size:11px;font-weight:900;letter-spacing:.1em;text-transform:uppercase;color:var(--accent2);min-height:32px}.spmt-dock-group>summary::-webkit-details-marker{display:none}.spmt-dock-group>summary::after{content:"▸";float:right;opacity:.7}.spmt-dock-group[open]>summary::after{content:"▾"}
.spmt-space-root[data-spmt-grouped-dock="true"] .spmt-rocket-dock nav button{min-height:44px!important;flex-direction:row!important;justify-content:flex-start!important;gap:9px!important;padding:7px 9px!important}
.spmt-space-root[data-spmt-grouped-dock="true"] .spmt-rocket-dock nav label{display:block!important;font-size:13px!important;font-weight:800;line-height:1.15;text-align:left}
.spmt-space-root[data-spmt-grouped-dock="true"] .spmt-dock-owned header{font-size:13px}.spmt-space-root[data-spmt-grouped-dock="true"] .spmt-dock-apps{scrollbar-width:thin}
@media(max-width:900px){
 .spmt-shell-header-stack{right:10px!important}
 .spmt-cosmic-header{height:72px!important;min-height:72px!important;max-height:72px!important;gap:6px!important;padding:6px 8px!important}
 .spmt-brand-cluster{gap:5px!important}.spmt-brand{gap:4px!important}.spmt-brand img{width:54px!important;height:38px!important}.spmt-brand strong{display:none!important}.spmt-header-clocks{display:none!important}.spmt-header-actions{overflow-x:visible!important}.spmt-header-action-icon{width:24px!important;height:24px!important}.spmt-header-actions .spmt-core-nav-icon{width:26px!important;height:26px!important}
 .spmt-header-actions{gap:3px!important}.spmt-header-actions button{min-height:34px!important;padding:5px 6px!important}.spmt-account-copy{display:none!important}
 .spmt-rocket-dock{left:10px!important;right:auto!important;box-sizing:border-box!important;display:flex!important;flex-direction:column!important;align-items:stretch!important;padding:0!important;overflow:hidden!important}
 .spmt-dock-orbit{display:grid!important;aspect-ratio:1!important;margin:0 auto 3px!important}
 .spmt-rocket-dock nav{width:100%!important;min-height:0!important;display:flex!important;flex:1!important;flex-direction:column!important;justify-content:flex-start!important;overflow:hidden!important}
 .spmt-dock-core,.spmt-dock-account,.spmt-dock-apps{min-width:0!important;display:flex!important;flex-direction:column!important}.spmt-dock-apps{overflow-y:auto!important;overflow-x:hidden!important}
 .spmt-rocket-dock nav button{min-height:52px!important;flex:0 0 auto!important;flex-direction:column!important;justify-content:center!important;gap:2px!important;padding:4px!important}.spmt-rocket-dock nav label{display:block!important;font-size:10.5px!important}.spmt-space-root[data-spmt-grouped-dock="true"] .spmt-rocket-dock nav label{display:block!important;font-size:10.5px!important}.spmt-space-root[data-spmt-grouped-dock="true"] .spmt-dock-group>summary{font-size:10.5px;padding:7px 4px 2px}.spmt-dock-owned header{grid-template-columns:1fr;justify-items:center}
 .spmt-space-root[data-spmt-dock="collapsed"] .spmt-rocket-dock{left:10px!important;right:auto!important;bottom:auto!important;padding:0!important;border-radius:var(--spmt-radius-circle)!important;overflow:hidden!important}.spmt-space-root[data-spmt-dock="collapsed"] .spmt-dock-orbit{display:grid!important;margin:0!important;border-radius:var(--spmt-radius-circle)!important}
 .spmt-space-root .spmt-space-main,.spmt-space-root[data-spmt-view="app"] .spmt-space-main{right:9px!important;bottom:9px!important;left:9px!important}
 .spmt-workspace-tray{left:10px!important;right:10px!important;bottom:max(10px,env(safe-area-inset-bottom))!important}.spmt-workspace-frames{height:min(68dvh,640px)!important}.spmt-workspace-tray.maximized .spmt-workspace-frames{left:10px!important;right:10px!important;bottom:84px!important}
}
@media(max-width:560px){
 .spmt-brand img{width:46px!important;height:32px!important}
 .spmt-header-actions{gap:2px!important}.spmt-header-actions button{padding:4px 5px!important}.spmt-header-action-icon{width:20px!important;height:20px!important}.spmt-header-actions .spmt-core-nav-icon{width:24px!important;height:24px!important}
}
`;

export class SpaceMountainShellUi {
  private readonly base: BaseShellUi;
  private readonly overlayBay: OverlayBayParityController;
  private observer: MutationObserver | undefined;
  private snapshot: SpaceMountainShellSnapshotV1;
  private appFrame: HTMLIFrameElement | undefined;
  private appFrameHost: ReturnType<typeof createAppFrameHost> | undefined;
  private appFrameOrigin = "";
  private surfaceManifest: AppSurfaceManifestV1 | undefined;
  private activeSurfacePage = "home";
  private lastSyncedSurfacePage = "";
  private surfaceListener: ((event: MessageEvent<unknown>) => void) | undefined;
  private geometryListener: (() => void) | undefined;
  private trayObserver: MutationObserver | undefined;
  private trayObserved: HTMLElement | undefined;

  constructor(private readonly options: SpaceMountainUiOptions) {
    this.snapshot = options.snapshot;
    this.base = new BaseShellUi(options);
    this.overlayBay = new OverlayBayParityController(options.root, this.snapshot);
  }
  mount() { this.installAppFramePresentationContract(); this.base.mount(); this.listenForAppSurfaces(); this.bindShellGeometry(); this.observe(); this.overlayBay.mount(); this.syncAppFrame(); return this; }
  updateWorkspace(workspace: Record<string, unknown>, tenantOutputs: SpaceMountainShellSnapshotV1["tenantOutputs"]) { if (workspace.revision === this.snapshot.workspace?.revision) return; this.snapshot = { ...this.snapshot, workspace, ...(tenantOutputs ? { tenantOutputs } : {}) }; this.base.updateWorkspace(workspace, tenantOutputs); this.overlayBay.update(this.snapshot); }
  update(snapshot: SpaceMountainShellSnapshotV1) { this.snapshot = snapshot; this.base.update(snapshot); this.overlayBay.update(snapshot); this.applyShellGeometry(); this.syncAppFrame(); this.applyAppSurfaceManifest(); }
  updateEvents(events: Array<Record<string, unknown>>) { this.snapshot = { ...this.snapshot, events, sources: { ...this.snapshot.sources, events: { state: "ready" } } }; this.base.updateEvents(events); }
  updateForumPosts(forumPosts: object[], force = false) { this.snapshot = { ...this.snapshot, forumPosts: forumPosts as Array<Record<string, unknown>> }; this.base.updateForumPosts(forumPosts, force); }
  openAppId(appId: string) { this.base.openAppId(appId); }
  updatePersonalUsage(usage: SpaceMountainShellSnapshotV1["usage"]) { this.base.updatePersonalUsage(usage); if (usage) this.snapshot = { ...this.snapshot, usage }; this.appFrameHost?.sync(); }
  destroy() { this.observer?.disconnect(); this.observer = undefined; this.trayObserver?.disconnect(); this.trayObserver = undefined; this.trayObserved = undefined; if (this.surfaceListener) window.removeEventListener("message", this.surfaceListener); this.surfaceListener = undefined; if (this.geometryListener) { window.removeEventListener("resize", this.geometryListener); window.visualViewport?.removeEventListener("resize", this.geometryListener); } this.geometryListener = undefined; this.stopAppFrame(); this.base.destroy(); }

  /** The geometry layer owns the clearance the app makes for the workspace
   * bar, so it has to hear about tray state changes directly: the base shell
   * flips the tray's class and hidden state inside syncWorkspaceTray, which
   * no render, navigation, or resize necessarily follows. Watching the tray
   * node itself keeps main's bottom edge in step with the bar in every view
   * (home, apps, workspace, settings, account, and inside an open app),
   * without touching the bar's contents, slots, or controls. */
  private observeWorkspaceTray(tray: HTMLElement) {
    if (this.trayObserved === tray && this.trayObserver) return;
    this.trayObserver?.disconnect();
    this.trayObserved = tray;
    this.trayObserver = new MutationObserver(() => this.applyShellGeometry());
    this.trayObserver.observe(tray, { attributes: true, attributeFilter: ["class", "hidden"] });
  }

  private installAppFramePresentationContract() {
    const document = this.options.root.ownerDocument;
    if (document.getElementById(APPFRAME_PRESENTATION_STYLE_ID)) return;
    const style = document.createElement("style");
    style.id = APPFRAME_PRESENTATION_STYLE_ID;
    style.textContent = APPFRAME_PRESENTATION_CSS;
    document.head.append(style);
  }

  private listenForAppSurfaces() {
    if (this.surfaceListener) return;
    this.surfaceListener = (event) => {
      if (event.origin === window.location.origin && isAppSurfaceMessageV1(event.data) && event.data.type === "simulation.open" && event.data.appId === "commlink") {
        const trusted = [...this.options.root.querySelectorAll<HTMLIFrameElement>(".spmt-workspace-frames iframe")].some(frame => event.source === frame.contentWindow && new URL(frame.src,window.location.origin).pathname === "/apps/commlink");
        if (trusted) { this.base.openSimulationRooms(event.data.roomId); return; }
      }
      const frame = this.appFrame;
      if (!frame || event.source !== frame.contentWindow || event.origin !== this.appFrameOrigin || !isAppSurfaceMessageV1(event.data)) return;
      const message = event.data;
      const appId = this.options.root.dataset.spmtApp ?? "";
      if (message.type === "surface.manifest") {
        if (message.manifest.appId !== appId) return;
        this.surfaceManifest = message.manifest;
        const home = message.manifest.pages.find((page) => page.home)?.id ?? "home";
        if (!message.manifest.pages.some((page) => page.id === this.activeSurfacePage)) this.activeSurfacePage = home;
        this.applyAppSurfaceManifest();
        // The iframe can publish once before syncAppFrame replaces its launch URL and
        // again after the final document loads. Re-open the remembered page so a dock
        // click made during that handoff cannot disappear into the old document.
        this.openSurfacePage(this.activeSurfacePage);
      } else if (message.appId === appId && message.type === "page.changed") {
        this.activeSurfacePage = message.pageId;
        this.syncSurfacePageState();
      } else if (message.appId === appId && message.type === "shell.navigate") {
        this.base.navigate(message.view, message.target);
      } else if (message.appId === appId && message.type === "workspace.open") {
        this.base.openWorkspaceTool(message.service);
      } else if (message.appId === appId && message.type === "simulation.open") {
        this.base.openSimulationRooms(message.roomId);
      }
    };
    window.addEventListener("message", this.surfaceListener);
  }

  private bindShellGeometry() {
    if (!this.geometryListener) {
      this.geometryListener = () => this.applyShellGeometry();
      window.addEventListener("resize", this.geometryListener);
      window.visualViewport?.addEventListener("resize", this.geometryListener);
    }
    this.applyShellGeometry();
  }

  private applyShellGeometry() {
    const root = this.options.root;
    const header = root.querySelector<HTMLElement>("[data-spmt-shell-header]");
    const main = root.querySelector<HTMLElement>(".spmt-space-main");
    const dock = root.querySelector<HTMLElement>(".spmt-rocket-dock");
    if (!header || !main || !dock) return;
    if (root.dataset.workspaceSurface === "service") {
      for (const edge of ["top", "right", "bottom", "left"]) main.style.setProperty(edge, "0", "important");
      main.style.setProperty("position", "fixed", "important");
      main.style.setProperty("padding", "12px", "important");
      main.style.setProperty("overflow", "auto", "important");
      return;
    }
    const headerBar = header.querySelector<HTMLElement>(".spmt-cosmic-header");
    if (!headerBar) return;
    const headerRect = headerBar.getBoundingClientRect();
    const mobile = window.matchMedia("(max-width:900px)").matches;
    const gap = mobile ? 10 : 14;
    const edge = mobile ? 9 : 14;
    const dockLeft = mobile ? 10 : 16;
    // The bar and launcher are one fixed unit. Trays beneath the bar must never
    // resize the launcher, move the page, or make the circular control oval.
    const toggleSize = 72;
    const groupedDock = Boolean(this.surfaceManifest?.pages.some((page) => page.group)) && root.dataset.spmtDock !== "collapsed";
    root.dataset.spmtGroupedDock = groupedDock ? "true" : "false";
    const dockWidth = groupedDock && !mobile ? 184 : toggleSize;
    header.style.setProperty("position", "fixed", "important");
    header.style.setProperty("left", `${dockLeft + dockWidth + gap}px`, "important");
    header.style.setProperty("right", `${mobile ? 10 : 16}px`, "important");
    // The workspace bar is a footer the app makes room for, not an overlay
    // that deadens the page under it: when the tray is open, main's bottom
    // edge rises above the tray's topmost visible part (its frames window
    // when expanded, its footer strip otherwise), so no app surface ever
    // sits covered underneath the bar. The tray's state lives in the base
    // shell; this layer only reads its current box, in every view.
    const tray = root.querySelector<HTMLElement>(".spmt-workspace-tray");
    let trayClearance = 0;
    if (tray && root.dataset.workspaceSurface !== "popout") {
      this.observeWorkspaceTray(tray);
      if (!tray.hidden && !tray.classList.contains("spmt-in-popout")) {
        const frames = tray.querySelector<HTMLElement>(".spmt-workspace-frames");
        const framesRect = tray.classList.contains("expanded") && frames ? frames.getBoundingClientRect() : undefined;
        const footer = tray.querySelector<HTMLElement>("footer");
        const trayTop = framesRect && framesRect.height > 0 ? framesRect.top : footer?.getBoundingClientRect().top;
        if (trayTop !== undefined && trayTop > 0) trayClearance = Math.max(0, Math.ceil(window.innerHeight - trayTop) + gap);
      }
    }
    main.style.setProperty("position", "fixed", "important");
    main.style.setProperty("top", `${Math.ceil(headerRect.top) + toggleSize + gap}px`, "important");
    main.style.setProperty("right", `${edge}px`, "important");
    main.style.setProperty("bottom", `${Math.max(edge, trayClearance)}px`, "important");
    main.style.setProperty("left", `${dockLeft + dockWidth + gap}px`, "important");
    main.style.setProperty("width", "auto", "important");
    main.style.setProperty("max-width", "none", "important");
    main.style.setProperty("height", "auto", "important");
    main.style.setProperty("min-height", "0", "important");
    main.style.setProperty("margin", "0", "important");
    if (root.dataset.spmtView === "app" && main.querySelector("[data-shell-app-frame]")) {
      main.style.setProperty("padding", "0", "important");
      main.style.setProperty("overflow", "hidden", "important");
    } else if (root.dataset.spmtView === "app" || root.dataset.spmtView === "account" || root.dataset.spmtView === "settings" || root.dataset.spmtView === "apps") {
      // Renderer apps (Commlink, Stellar Core) also land here: they render
      // document pages directly into main with no iframe, so the framed-app
      // overflow:hidden above would clip every section below the box with
      // no way to scroll to it — the Stellar page showed only fragments.
      // Document views render in the same fixed main box the geometry sets
      // above, but their pages run taller than the box. The stylesheet's
      // unscoped overflow:hidden on .spmt-space-main then clipped the page
      // bottom with no scrollbar anywhere (the Account page's lower
      // sections, including the Restream keeper card, were unreachable
      // except by zooming out). Give the document views their scroll back,
      // the same overflow the service surface branch sets for its main.
      main.style.setProperty("overflow-y", "auto", "important");
      main.style.setProperty("overflow-x", "hidden", "important");
    }
    dock.style.setProperty("position", "fixed", "important");
    dock.style.setProperty("left", `${dockLeft}px`, "important");
    dock.style.setProperty("right", "auto", "important");
    dock.style.setProperty("top", `${Math.max(8, Math.ceil(headerRect.top))}px`, "important");
    dock.style.setProperty("width", `${dockWidth}px`, "important");
    dock.style.setProperty("padding", "0", "important");
    dock.style.setProperty("border-radius", `${dockWidth > toggleSize ? 26 : Math.ceil(toggleSize / 2)}px`, "important");
    if (tray) {
      tray.style.setProperty("left", `${mobile ? dockLeft : dockLeft + dockWidth + gap}px`, "important");
      const frames = tray.querySelector<HTMLElement>(".spmt-workspace-frames");
      if (frames) {
        if (tray.classList.contains("maximized") && !mobile) frames.style.setProperty("left", `${dockLeft + dockWidth + gap}px`, "important");
        else frames.style.removeProperty("left");
      }
    }
    const orbit = dock.querySelector<HTMLElement>(".spmt-dock-orbit");
    if (orbit) {
      orbit.style.setProperty("width", `${toggleSize}px`, "important");
      orbit.style.setProperty("height", `${toggleSize}px`, "important");
      orbit.style.setProperty("min-height", `${toggleSize}px`, "important");
      orbit.style.setProperty("margin", "0", "important");
      orbit.style.setProperty("border-radius", "50%", "important");
    }
    if (root.dataset.spmtDock === "collapsed") {
      dock.style.setProperty("bottom", "auto", "important");
      dock.style.setProperty("height", `${toggleSize}px`, "important");
      dock.style.setProperty("min-height", `${toggleSize}px`, "important");
    } else {
      const mainBottom = Math.floor(main.getBoundingClientRect().bottom);
      dock.style.setProperty("bottom", "auto", "important");
      dock.style.setProperty("height", `${Math.max(toggleSize, mainBottom - Math.ceil(headerRect.top))}px`, "important");
      dock.style.setProperty("max-height", `${Math.max(toggleSize, mainBottom - Math.ceil(headerRect.top))}px`, "important");
      dock.style.setProperty("min-height", "0", "important");
    }
  }

  private observe() {
    this.observer?.disconnect();
    this.observer = new MutationObserver(() => queueMicrotask(() => { this.overlayBay.mount(); this.applyShellGeometry(); this.syncAppFrame(); this.applyAppSurfaceManifest(); }));
    this.observer.observe(this.options.root, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-spmt-dock"] });
  }

  private syncAppFrame() {
    this.applyShellGeometry();
    const frame = this.options.root.querySelector<HTMLIFrameElement>("[data-shell-app-frame]") ?? undefined;
    if (!frame) { this.stopAppFrame(); return; }
    this.applyAppFramePresentation(frame);
    if (frame === this.appFrame && this.appFrameHost) { this.appFrameHost.sync(); this.applyAppSurfaceManifest(); return; }
    const appId = this.options.root.dataset.spmtApp ?? "";
    const app = this.snapshot.apps.find((item) => item.appId === appId && item.installed && item.enabled && item.surfaces.includes("shell"));
    if (!app) { this.stopAppFrame(); return; }

    this.stopAppFrame();
    const target = buildAppFrameTarget(app, this.snapshot.tenantId, "shell", crypto.randomUUID());
    if (frame.getAttribute("src") !== target.url) frame.setAttribute("src", target.url);
    this.appFrame = frame;
    this.appFrameOrigin = target.allowedOrigin;
    this.activeSurfacePage = "home";
    this.appFrameHost = createAppFrameHost({
      frame,
      allowedOrigin: target.allowedOrigin,
      launch: target.launch,
      getState: () => {
        const runtimeDetail = appRuntimeDetail(this.snapshot, app);
        return {
          authenticated: Boolean(this.snapshot.session),
          userId: this.snapshot.userId,
          tenantId: this.snapshot.tenantId,
          theme: bridgeTheme(this.snapshot.workspace),
          layout: this.shellLayout(),
          grants: app.grantedScopes.map((scope) => ({ scope, granted: true })),
          runtimeState: appRuntimeState(this.snapshot, app),
          ...(runtimeDetail ? { runtimeDetail } : {}),
        };
      },
      onMessage: (message) => this.handleAppFrameMessage(frame, target.allowedOrigin, message),
    });
    this.appFrameHost.start();
  }

  private applyAppFramePresentation(frame: HTMLIFrameElement) {
    const shell = frame.closest<HTMLElement>(".spmt-embedded-app-shell");
    if (shell) {
      shell.style.border = "0";
      shell.style.borderRadius = "0";
      shell.style.background = "transparent";
      shell.style.boxShadow = "none";
    }
    frame.style.background = "transparent";
    frame.style.setProperty("color-scheme", "dark");
    frame.setAttribute("allowtransparency", "true");
  }

  private applyAppSurfaceManifest() {
    const manifest = this.surfaceManifest;
    const frame = this.appFrame;
    const appId = this.options.root.dataset.spmtApp ?? "";
    if (!manifest || !frame || manifest.appId !== appId) return;
    const appearance = record(this.snapshot.workspace?.appearance);
    installProductBackdrop(this.options.root, resolveProductBackdrop(
      { appId, imageUrl: manifest.scene.imageUrl, ...(manifest.scene.imagePosition ? { imagePosition: manifest.scene.imagePosition } : {}) },
      text(appearance?.theme), text(appearance?.accent), text(appearance?.backgroundUrl), text(appearance?.accentSecondary),
    ));
    const owner = this.options.root.querySelector<HTMLElement>(".spmt-dock-owned");
    const app = this.snapshot.apps.find((item) => item.appId === appId);
    if (!owner || !app) return;
    const signature = `${manifest.appId}:${manifest.pages.map((page) => `${page.id}:${page.label}:${page.group ?? ""}:${page.glyph ?? ""}`).join("|")}`;
    if (owner.dataset.spmtSurfaceSignature !== signature) {
      owner.dataset.spmtSurfaceSignature = signature;
      const theme = bridgeTheme(this.snapshot.workspace);
      const iconUrl = themedAppIconUrl(theme.themeId ?? "solar-flare", appId) ?? app.iconUrl ?? `/assets/product/app-icons/${theme.themeId ?? "solar-flare"}/${encodeURIComponent(appId)}.png`;
      const pageButton = (page: AppSurfacePageV1) => `<button type="button" data-spmt-surface-page="${escapeHtml(page.id)}" aria-label="${escapeHtml(page.description ? `${page.label} — ${page.description}` : page.label)}" title="${escapeHtml(page.description ? `${page.label} — ${page.description}` : page.label)}"><span class="spmt-surface-glyph" aria-hidden="true">${escapeHtml(page.glyph ?? (page.home ? "⌂" : "◇"))}</span><label>${escapeHtml(page.label)}</label></button>`;
      // Group by name in first-appearance order; only the active page's
      // group starts open. Ungrouped manifests render exactly as before.
      const seenGroups = new Set<string>();
      const navHtml: string[] = [];
      for (const page of manifest.pages) {
        if (!page.group) { navHtml.push(pageButton(page)); continue; }
        if (seenGroups.has(page.group)) continue;
        seenGroups.add(page.group);
        const members = manifest.pages.filter((candidate) => candidate.group === page.group);
        const open = members.some((member) => member.id === this.activeSurfacePage);
        navHtml.push(`<details class="spmt-dock-group" data-spmt-dock-group="${escapeHtml(page.group)}"${open ? " open" : ""}><summary>${escapeHtml(page.group)}</summary>${members.map(pageButton).join("")}</details>`);
      }
      owner.innerHTML = `<header><img src="${escapeHtml(iconUrl)}" alt=""><strong>${escapeHtml(app.name)}</strong></header>${navHtml.join("")}`;
      owner.querySelectorAll<HTMLButtonElement>("[data-spmt-surface-page]").forEach((button) => button.addEventListener("click", () => this.openSurfacePage(button.dataset.spmtSurfacePage ?? "")));
    }
    this.syncSurfacePageState();
    this.applyShellGeometry();
  }

  private openSurfacePage(pageId: string) {
    const manifest = this.surfaceManifest;
    const frame = this.appFrame;
    if (!manifest || !frame || !manifest.pages.some((page) => page.id === pageId)) return;
    this.activeSurfacePage = pageId;
    this.syncSurfacePageState();
    frame.contentWindow?.postMessage({ protocol: "spmt.surface", version: 1, type: "page.open", appId: manifest.appId, pageId }, this.appFrameOrigin);
  }

  private syncSurfacePageState() {
    const manifest = this.surfaceManifest;
    const surfacePage = manifest?.pages.find((page) => page.id === this.activeSurfacePage);
    if (manifest && surfacePage && typeof document !== "undefined") { const app = this.snapshot.apps.find((item) => item.appId === manifest.appId); document.title = `${surfacePage.label} \u00b7 ${app?.name ?? manifest.appId} \u00b7 SpaceMountain`; }
    this.options.root.querySelectorAll<HTMLButtonElement>("[data-spmt-surface-page]").forEach((button) => {
      const active = button.dataset.spmtSurfacePage === this.activeSurfacePage;
      button.classList.toggle("active", active);
      if (active) {
        button.setAttribute("aria-current", "page");
        const group = button.closest<HTMLDetailsElement>("details.spmt-dock-group");
        if (group && !group.open) group.open = true;
        if (this.lastSyncedSurfacePage !== this.activeSurfacePage) button.scrollIntoView({ block: "nearest" });
      } else button.removeAttribute("aria-current");
    });
    this.lastSyncedSurfacePage = this.activeSurfacePage;
  }

  private stopAppFrame() { this.appFrameHost?.stop(); this.appFrameHost = undefined; this.appFrame = undefined; this.appFrameOrigin = ""; this.surfaceManifest = undefined; this.activeSurfacePage = "home"; }
  private shellLayout() {
    const header = this.options.root.querySelector<HTMLElement>("[data-spmt-shell-header]");
    if (header) {
      const layout = measureShellLayout({ header, onChange: () => undefined });
      const headerTop = Math.max(0, Math.ceil(header.getBoundingClientRect().top));
      return { ...layout, safeTop: Math.max(layout.safeTop, headerTop) };
    }
    return { schemaVersion: 1 as const, headerHeight: 0, safeTop: 0, safeRight: 0, safeBottom: 0, safeLeft: 0, availableWidth: window.innerWidth, availableHeight: window.innerHeight, measuredAt: new Date().toISOString() };
  }
  private handleAppFrameMessage(frame: HTMLIFrameElement, allowedOrigin: string, message: EmbedBridgeMessageV1) {
    if (message.type !== "navigation.open") return;
    let target: URL;
    try { target = new URL(message.url, frame.src); } catch { return; }
    if (target.origin !== allowedOrigin) return;
    if (message.target === "shell") frame.src = target.toString();
    else window.open(target.toString(), message.target === "popout" ? `spmt-${this.options.root.dataset.spmtApp ?? "app"}` : "_blank", "noopener,noreferrer");
  }
}

type ExtendedThemeTokensV1 = ThemeTokensV1 & { themeId?: string; accentSecondary?: string; backgroundUrl?: string; starDensity?: number; glassOpacity?: number; blurStrength?: number; glowIntensity?: number; nebulaIntensity?: number; parallaxDepth?: number; borderStrength?: number; chatTransparency?: number; };
function bridgeTheme(workspace: Record<string, unknown> | undefined): ExtendedThemeTokensV1 {
  const appearance = record(workspace?.appearance);
  const preset = resolveProductTheme(text(appearance?.theme), text(appearance?.accent), text(appearance?.accentSecondary));
  const density = appearance?.density === "compact" || appearance?.density === "spacious" ? appearance.density : "comfortable";
  const motion = appearance?.smoothTransitions === false ? "reduced" : "full";
  const backgroundUrl = text(appearance?.backgroundUrl);
  return { schemaVersion: 1, background: backgroundUrl ?? "#050710", surface: "#080a11", text: "#f8fafc", accent: preset.accent, radius: "24px", density, motion, themeId: preset.id, accentSecondary: preset.accentSecondary, ...(backgroundUrl ? { backgroundUrl } : {}), starDensity: boundedNumber(appearance?.starDensity, 70), glassOpacity: boundedNumber(appearance?.glassOpacity, 76), blurStrength: boundedNumber(appearance?.blurStrength, 18), glowIntensity: boundedNumber(appearance?.glowIntensity, 55), nebulaIntensity: boundedNumber(appearance?.nebulaIntensity, 55), parallaxDepth: boundedNumber(appearance?.parallaxDepth, 35), borderStrength: boundedNumber(appearance?.borderStrength, 35), chatTransparency: boundedNumber(appearance?.chatTransparency, 15) };
}
function appRuntimeState(snapshot: SpaceMountainShellSnapshotV1, app: SpaceMountainAppCardV1): RuntimeStateV1 { const projection = snapshot.runtimeStates.find((item) => text(item.appId) === app.appId); const state = text(projection?.state); return state === "starting" || state === "ready" || state === "degraded" || state === "draining" || state === "unavailable" ? state : "ready"; }
function appRuntimeDetail(snapshot: SpaceMountainShellSnapshotV1, app: SpaceMountainAppCardV1) { return text(snapshot.runtimeStates.find((item) => text(item.appId) === app.appId)?.detail); }
function record(value: unknown): Record<string, unknown> | undefined { return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined; }
function text(value: unknown) { return typeof value === "string" && value ? value : undefined; }
function boundedNumber(value: unknown, fallback: number) { const number = typeof value === "number" && Number.isFinite(value) ? value : fallback; return Math.max(0, Math.min(100, number)); }
function escapeHtml(value: string) { return value.replace(/[&<>"']/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]!); }
