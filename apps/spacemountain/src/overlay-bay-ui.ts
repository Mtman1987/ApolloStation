import type { SpaceMountainShellSnapshotV1 } from "./index.js";
import { OVERLAY_BROADCAST_SLOTS, OVERLAY_SOURCE_KINDS, createBroadcastOverlayScene, createLoungeOverlayScene, createOverlayScene, createOverlaySource, fitOverlaySourceToBroadcastSlot, normalizeOverlayScenes, mergeOverlaySceneEdits, saveOverlayScene, sourceLabel, type OverlayBroadcastSlotV1, type OverlaySceneSourceV1, type OverlaySceneV1, type OverlaySourceKindV1 } from "./overlay-scenes.js";

const NEBULA_GAMES = [
  ["tag","Tag"],["quackverse","Quackverse"],["bingo","Bingo"],["chaosmode","Chaos Mode"],["chatgarden","Chat Garden"],["chatwars","Chat Wars"],["chickenroyale","Chicken Royale"],["colorsymphony","Color Symphony"],["colorwars","Color Wars"],["dancingparade","Dancing Parade"],["emojirain","Emoji Rain"],["emojitower","Emoji Tower"],["memorylane","Memory Lane"],["petrace","Pet Race"],["phraseguess","Phrase Guess"],["pixelbattle","Pixel Battle"],["rhythmpulse","Rhythm Pulse"],["treasurehunt","Treasure Hunt"],["wordchain","Word Chain"],["wordstorm","Word Storm"],
] as const;

// Existing Overlay Bay widget sources backed by the Bulletin task API.
const BULLETIN_COMPONENTS = [
  { id: "tasks", title: "Task Queue", x: 2, y: 3, width: 48, height: 57 },
  { id: "active", title: "Active Task", x: 52, y: 3, width: 46, height: 27 },
  { id: "reviews", title: "Review Requests", x: 52, y: 34, width: 46, height: 25 },
  { id: "activity", title: "Activity Log", x: 2, y: 63, width: 48, height: 34 },
  { id: "scheduler", title: "Scheduler", x: 52, y: 63, width: 46, height: 34 },
  { id: "history", title: "Task History", x: 2, y: 3, width: 48, height: 57 },
] as const;
const BULLETIN_APP_FRAME_LAYOUT = [
  { appId: "mission-control", x: 2, y: 3, width: 30, height: 25 },
  { appId: "streamweaver", x: 35, y: 3, width: 30, height: 25 },
  { appId: "discord-stream-hub", x: 68, y: 3, width: 30, height: 25 },
] as const;

function overlayIconUrl(snapshot: SpaceMountainShellSnapshotV1) {
  const workspace = record(snapshot.workspace);
  const appearance = record(workspace?.appearance);
  const raw = text(appearance?.theme);
  const theme = ["solar-flare", "nebula-purple", "oceanic-blue", "aurora-green"].includes(raw) ? raw : "solar-flare";
  return `/assets/product/app-icons/${theme}/overlay-bay.png`;
}

export class OverlayBayParityController {
  private snapshot: SpaceMountainShellSnapshotV1;
  private scenes: OverlaySceneV1[] = [];
  private activeSceneId = "";
  private selectedSourceId = "";
  private discoveredWidgets: Array<Record<string, unknown>> = [];
  private discoveryStarted = false;
  private discoveryMessage = "";
  private baseScenes: OverlaySceneV1[] = [];
  private editVersion = 0;
  private savedVersion = 0;
  private saving: Promise<void> | undefined;
  private saveTimer: number | undefined;
  private dragging = false;
  private saveMessage = "All changes saved";
  private output: "public" | "personal" = "public";
  // Camera/screen streams are session-local consent, never scene config:
  // they live only in this map, are re-asked every browser session, and
  // disconnect, source removal, or scene deletion stops their tracks.
  private localStreams = new Map<string, MediaStream>();
  private localSourceStatus = new Map<string, string>();

  constructor(private readonly root: HTMLElement, snapshot: SpaceMountainShellSnapshotV1) {
    this.snapshot = snapshot;
    this.loadSnapshot();
  }

  update(snapshot: SpaceMountainShellSnapshotV1) {
    if (Number(snapshot.workspace?.revision ?? 0) < Number(this.snapshot.workspace?.revision ?? 0)) return;
    this.snapshot = snapshot;
    if (this.saving || this.editVersion !== this.savedVersion || this.dragging) return;
    this.loadSnapshot();
    this.mount();
  }

  mount() {
    const bay = this.root.querySelector<HTMLElement>("[data-overlay-bay]");
    if (!bay) return;
    if(!this.discoveryStarted){this.discoveryStarted=true;void this.discoverWidgets(bay);}
    if (bay.dataset.overlayParity === "1" && bay.dataset.sceneRevision === String(this.snapshot.workspace?.revision ?? "")) return;
    bay.dataset.overlayParity = "1";
    bay.dataset.sceneRevision = String(this.snapshot.workspace?.revision ?? "");
    bay.classList.add("spmt-overlay-bay-parity");
    this.render(bay);
  }

  private loadSnapshot() {
    try { this.scenes = normalizeOverlayScenes(this.snapshot.workspace?.overlayScenes); }
    catch { this.scenes = []; }
    this.baseScenes = structuredClone(this.scenes);
    const field = this.output === "public" ? "activePublicOverlaySceneId" : "activePersonalOverlaySceneId";
    const named = typeof this.snapshot.workspace?.[field] === "string" ? String(this.snapshot.workspace[field]) : "";
    const legacy = typeof this.snapshot.workspace?.activeOverlaySceneId === "string" ? this.snapshot.workspace.activeOverlaySceneId : "";
    const requested = named || legacy;
    if (requested && this.scenes.some((scene) => scene.id === requested)) this.activeSceneId = requested;
    else if (!this.scenes.some((scene) => scene.id === this.activeSceneId)) this.activeSceneId = this.scenes[0]?.id ?? "";
    if (!this.activeSceneId) this.selectedSourceId = "";
  }

  private activeScene() { return this.scenes.find((scene) => scene.id === this.activeSceneId); }
  private selectedSource() { return this.activeScene()?.sources.find((source) => source.id === this.selectedSourceId); }

  private render(bay: HTMLElement) {
    const expanded = new Map([...bay.querySelectorAll<HTMLDetailsElement>("details[data-ob-section]")].map(node => [node.dataset.obSection,node.open]));
    const scene = this.activeScene();
    const owner = hasScope(this.snapshot.session, "overlay:outputs:write");
    const headActions = [`<button type="button" data-ob-avatar-studio>3D Avatar Studio</button>`, `<button type="button" data-ob-lounge>Lounge scene</button>`, `<button type="button" data-ob-broadcast>24/7 channel</button>`, `<button type="button" data-ob-bulletin>Personal Bulletin</button>`, `<button type="button" data-ob-new>New scene</button>`];
    if (scene) headActions.push(`<button type="button" data-ob-duplicate>Duplicate</button>`, `<button type="button" data-ob-delete>Delete</button>`);
    const tabs = this.scenes.length ? this.scenes.map((item) => `<button type="button" data-ob-scene="${esc(item.id)}" class="${item.id === this.activeSceneId ? "active" : ""}">${esc(item.name)}</button>`).join("") : `<span>No saved scenes yet.</span>`;
    const body = scene ? this.editor(scene, owner) : `<div class="ob-first"><h3>Create your first overlay scene</h3><p>Combine app widgets, a Nebula Game Mix, URLs, images, video, transparent frames, text, alerts, camera, screen, Xbox, links, ticker, and weather in one final browser source.</p><button type="button" data-ob-lounge class="primary">Create Lounge scene</button><button type="button" data-ob-broadcast>Create 24/7 channel</button><button type="button" data-ob-new>Create blank scene</button></div>`;
    bay.innerHTML = `<style>${OVERLAY_EDITOR_CSS}</style><header class="ob-head"><div style="display:flex;align-items:center;gap:14px"><img src="${overlayIconUrl(this.snapshot)}" alt="" style="width:72px;height:72px;object-fit:contain;filter:drop-shadow(0 0 16px var(--accent2))"><div><span>OVERLAY BAY</span><h2>Canonical ecosystem overlay editor</h2><p>Public is the OBS program. Personal is the private workspace HUD. They can use the same scene or different scenes.</p></div></div><div class="ob-head-actions"><button type="button" data-ob-output="public" class="${this.output === "public" ? "active" : ""}">Public</button><button type="button" data-ob-output="personal" class="${this.output === "personal" ? "active" : ""}">Personal</button>${headActions.join("")}</div></header><div class="ob-output-note">Editing <strong>${this.output === "public" ? "Public · OBS/browser source" : "Personal · signed-in workspace"}</strong></div><div class="ob-tabs">${tabs}</div>${body}${this.outputs(owner)}`;
    for (const section of bay.querySelectorAll<HTMLDetailsElement>("details[data-ob-section]")) if (expanded.has(section.dataset.obSection)) section.open = expanded.get(section.dataset.obSection)!;
    this.bind(bay);
    this.restoreLocalMedia(bay);
  }

  private editor(scene: OverlaySceneV1, owner: boolean) {
    const paletteKinds = OVERLAY_SOURCE_KINDS.filter((kind) => kind !== "widget").map((kind) => `<button type="button" data-ob-add-kind="${kind}">${esc(sourceLabel(kind))}</button>`).join("");
    const widgetGroups = new Map<string, string[]>();
    const available=[...(this.snapshot.overlayWidgets??[]),...this.discoveredWidgets],seenWidgets=new Set<string>();
    for (const item of available) {
      const manifest = record(item.manifest); const appId = text(manifest?.appId); const widgetId = text(manifest?.widgetId); const title = text(manifest?.title) || widgetId;
      if (!appId || !widgetId || appId === "overlay-bay" || seenWidgets.has(appId+":"+widgetId)) continue;
      seenWidgets.add(appId+":"+widgetId);
      const entries=widgetGroups.get(appId)??[];
      entries.push(`<button type="button" data-ob-add-widget="${esc(appId)}|${esc(widgetId)}" data-renderer="${esc(text(manifest?.rendererUrl))}">${esc(title)}</button>`);widgetGroups.set(appId,entries);
    }
    const widgets=[...widgetGroups].map(([appId,entries])=>`<details data-ob-section="widgets-${esc(appId)}"><summary>${esc(this.snapshot.apps?.find(app=>app.appId===appId)?.name??appId)} <small>${entries.length}</small></summary><div class="ob-widgets">${entries.join("")}</div></details>`).join("")||`<small>Installed apps have not registered widgets yet.</small>`;
    const bulletinWidgets=BULLETIN_COMPONENTS.map(item=>`<button type="button" data-ob-add-bulletin-widget="${item.id}">${item.title}</button>`).join("");
    const appFrameButtons=this.snapshot.apps.filter(app=>app.installed&&app.enabled&&app.launchUrl&&app.surfaces.some(surface=>surface==="shell"||surface==="standalone")).map(app=>`<button type="button" data-ob-add-app-frame="${esc(app.appId)}">${esc(app.name)} · App frame</button>`).join("");
    const savedUrls=this.scenes.flatMap(saved=>saved.sources.filter(source=>source.kind==="web"||source.kind==="widget").map(source=>`<button type="button" data-ob-reuse-source="${esc(saved.id)}|${esc(source.id)}">${esc(source.name)}<small>${esc(saved.name)}</small></button>`)).join("");
    const sources = scene.sources.filter((source) => source.visible).map((source) => this.sourceCard(source)).join("") || `<div class="ob-empty">Add a source from the left. Nebula Arcade can contain any combination of all 20 games inside one source.</div>`;
    const issueButtons = owner ? `<button type="button" data-ob-copy-output="public">Copy Public URL</button><button type="button" data-ob-copy-output="personal">Copy Personal URL</button><button type="button" data-ob-issue="public">Issue temporary Public URL</button><button type="button" data-ob-issue="personal">Issue temporary Personal URL</button>` : "";
    return `<div class="ob-shell"><aside class="ob-palette"><details data-ob-section="source-types"><summary>Add source</summary><div class="ob-source-kinds">${paletteKinds}</div></details><details data-ob-section="app-widgets" open><summary>App overlays</summary><button type="button" data-ob-refresh-widgets>Refresh app overlays</button><p class="ob-discovery-status">${esc(this.discoveryMessage)}</p>${widgets}</details><details data-ob-section="bulletin-components"><summary>Bulletin components</summary><div class="ob-widgets">${bulletinWidgets}</div></details><details data-ob-section="app-frames"><summary>Installed app frames</summary><div class="ob-widgets">${appFrameButtons||"<small>No installed apps expose an embeddable shell or standalone URL.</small>"}</div></details><details data-ob-section="saved-urls"><summary>Saved overlay sources</summary><div class="ob-widgets">${savedUrls||"<p>No saved URL or widget sources.</p>"}</div></details><details data-ob-section="scene-sources" open><summary>Scene sources · ${scene.sources.length}</summary><div class="ob-layer-list">${scene.sources.map(source=>`<div><button type="button" data-ob-select="${esc(source.id)}" class="${source.id===this.selectedSourceId?"active":""}">${esc(source.name)}</button><label><input type="checkbox" data-ob-source-visible="${esc(source.id)}" ${source.visible?"checked":""}>Show</label><label><input type="checkbox" data-ob-source-locked="${esc(source.id)}" ${source.locked?"checked":""}>Lock</label></div>`).join("")||"<p>No sources yet.</p>"}</div></details></aside><main class="ob-stage-wrap"><div class="ob-stage-head"><input data-ob-scene-name maxlength="100" value="${esc(scene.name)}" aria-label="Scene name"><span>${scene.canvasWidth} × ${scene.canvasHeight}</span><button type="button" data-ob-preview>Preview in rooms</button><button type="button" data-ob-save class="primary">Save</button><span data-ob-save-state role="status">${esc(this.saveMessage)}</span>${issueButtons}</div><div class="ob-stage" data-ob-stage style="aspect-ratio:${scene.canvasWidth}/${scene.canvasHeight}">${sources}</div></main><aside class="ob-inspector"><details data-ob-section="source-properties" open><summary>${this.selectedSource()?"Source properties":"Scene properties"}</summary>${this.inspector(scene)}</details></aside></div>`;
  }

  private sourceCard(source: OverlaySceneSourceV1) {
    return `<article class="ob-source ${source.id === this.selectedSourceId ? "selected" : ""} ${source.locked ? "locked" : ""}" data-ob-source="${esc(source.id)}" style="left:${source.x}%;top:${source.y}%;width:${source.width}%;height:${source.height}%;opacity:${source.opacity};z-index:${source.zIndex}"><header><b>${esc(source.name)}</b><small>${esc(sourceLabel(source.kind))}</small></header><div>${this.preview(source)}</div><i data-ob-resize title="Resize"></i></article>`;
  }

  private preview(source: OverlaySceneSourceV1) {
    const config = source.config;
    if (source.kind === "camera" || source.kind === "screen") {
      const connected = this.localStreams.get(source.id)?.active === true;
      const status = this.localSourceStatus.get(source.id) ?? (connected ? "Connected locally for this browser session." : "Local permission is required each browser session. Detached OBS output stays transparent until a persistent adapter supplies media.");
      const button = connected
        ? `<button type="button" data-ob-disconnect-local="${esc(source.id)}">Disconnect</button>`
        : `<button type="button" data-ob-connect-local="${esc(source.id)}">${source.kind === "camera" ? "Connect camera" : "Share screen / window"}</button>`;
      return `<video data-ob-local-video="${esc(source.id)}" autoplay muted playsinline></video><span>${esc(status)}</span>${button}`;
    }
    if (source.kind === "image" && safePreviewUrl(config.url, true)) return `<img src="${esc(safePreviewUrl(config.url, true)!)}" alt="" referrerpolicy="no-referrer">`;
    if (source.kind === "video" && safePreviewUrl(config.url)) return `<video src="${esc(safePreviewUrl(config.url)!)}" autoplay muted loop playsinline referrerpolicy="no-referrer"></video>`;
    if (source.kind === "frame") return broadcastFrameMarkup();
    if (source.kind === "web" && typeof config.url === "string") return `<span>${esc(config.url)}</span>`;
    if (["text","alert","ticker","links","weather"].includes(source.kind)) return `<strong>${esc(String(config.text ?? source.name))}</strong>`;
    if (source.kind === "nebula") { const ids = strings(config.gameIds); return `<strong>${ids.length} game${ids.length === 1 ? "" : "s"}</strong><span>${esc(String(config.mode ?? "simultaneous"))}</span>`; }
    if (source.kind === "widget") return `<strong>${esc(String(config.widgetId ?? "App widget"))}</strong>`;
    return `<strong>${esc(source.name)}</strong>`;
  }

  private inspector(scene: OverlaySceneV1) {
    const source = this.selectedSource();
    if (!source) return `<h3>Scene</h3><p>Select a source on the canvas to edit it.</p><label>Canvas width<input data-ob-canvas="width" type="number" min="320" max="7680" value="${scene.canvasWidth}"></label><label>Canvas height<input data-ob-canvas="height" type="number" min="180" max="4320" value="${scene.canvasHeight}"></label>`;
    const slot=String(source.config.layoutSlot??""),slotOptions=Object.entries(OVERLAY_BROADCAST_SLOTS).map(([id,value])=>`<option value="${id}" ${slot===id?"selected":""}>${esc(value.label)}</option>`).join("");
    return `<h3>${esc(source.name)}</h3><label>Name<input data-ob-field="name" maxlength="100" value="${esc(source.name)}"></label>${source.kind!=="video"&&source.kind!=="frame"?`<label>24/7 layout slot<select data-ob-config="layoutSlot"><option value="">Custom position</option>${slotOptions}</select></label>`:""}<div class="ob-grid">${numberField("x","X %",source.x,0,100)}${numberField("y","Y %",source.y,0,100)}${numberField("width","Width %",source.width,1,100)}${numberField("height","Height %",source.height,1,100)}</div><label>Opacity <output>${Math.round(source.opacity * 100)}%</output><input data-ob-field="opacity" type="range" min="0" max="1" step=".01" value="${source.opacity}"></label><label>Parallax <output>${Math.round(source.parallax)}%</output><input data-ob-field="parallax" type="range" min="0" max="100" step="1" value="${source.parallax}"></label><div class="ob-checks"><label><input data-ob-field="visible" type="checkbox" ${source.visible ? "checked" : ""}>Visible</label><label><input data-ob-field="locked" type="checkbox" ${source.locked ? "checked" : ""}>Locked</label><label><input data-ob-field="interactive" type="checkbox" ${source.interactive ? "checked" : ""}>Interactive</label></div>${this.configEditor(source)}<div class="ob-source-actions"><button type="button" data-ob-back>Send back</button><button type="button" data-ob-front>Bring front</button><button type="button" data-ob-copy>Duplicate</button><button type="button" data-ob-remove>Delete</button></div>`;
  }

  private configEditor(source: OverlaySceneSourceV1) {
    const config = source.config;
    if (source.kind === "web" || source.kind === "image" || source.kind === "video") return `<label>${source.kind === "image" ? "Image" : source.kind === "video" ? "Video" : "Web / overlay"} URL<input data-ob-config="url" value="${esc(String(config.url ?? ""))}" placeholder="/assets/… or https://…"></label>${source.kind === "video"?`<label>Fit<select data-ob-config="fit"><option value="cover" ${config.fit!=="contain"?"selected":""}>Cover</option><option value="contain" ${config.fit==="contain"?"selected":""}>Contain</option></select></label>`:""}`;
    if (source.kind === "frame") return `<p>Responsive transparent neon geometry for the 24/7 channel slots. It stays resolution-independent and should remain above content.</p>`;
    if (["text","alert","ticker","links","weather"].includes(source.kind)) return `<label>Content<textarea data-ob-config="text" rows="4">${esc(String(config.text ?? ""))}</textarea></label>${source.kind === "alert" ? `<button type="button" data-ob-test-alert>Test alert</button>` : ""}`;
    if (source.kind === "nebula") return this.nebulaEditor(source);
    if (source.kind === "widget") return `<p>Renderer: ${esc(String(config.appId ?? ""))} / ${esc(String(config.widgetId ?? ""))}</p><div class="ob-checks"><label><input data-ob-config="allowMicrophone" type="checkbox" ${config.allowMicrophone === true ? "checked" : ""}>Allow microphone</label><label><input data-ob-config="allowCamera" type="checkbox" ${config.allowCamera === true ? "checked" : ""}>Allow camera</label></div><p>Device permission is off unless this source explicitly allows it.</p>`;
    if (source.kind === "camera" || source.kind === "screen") {
      const connected = this.localStreams.get(source.id)?.active === true;
      return `<p>${source.kind === "camera" ? "Camera" : "Screen / window"} is a local permissioned source. Consent is asked in this browser session only, audio is never captured with it, and Disconnect revokes it immediately. The detached OBS browser source stays transparent until a persistent Companion or bridge adapter supplies the media.</p>${connected ? `<button type="button" data-ob-disconnect-local="${esc(source.id)}">Disconnect</button>` : `<button type="button" data-ob-connect-local="${esc(source.id)}">${source.kind === "camera" ? "Connect camera" : "Share screen / window"}</button>`}`;
    }
    if (source.kind === "xbox") return `<label>Xbox mode<select data-ob-config="mode"><option value="cloud" ${config.mode !== "remote" ? "selected" : ""}>Cloud Gaming</option><option value="remote" ${config.mode === "remote" ? "selected" : ""}>Remote Play</option></select></label><label>Isolated bridge renderer URL<input data-ob-config="rendererUrl" value="${esc(String(config.rendererUrl ?? ""))}" placeholder="https://…"></label><p>The Xbox picture comes from an isolated bridge renderer behind the scene contract. Without one this source stays transparent in OBS; sign-in stays inside that bridge, never in scene config.</p>`;
    return `<p>This source is capability-backed. Capture or bridge permission is granted at runtime; Overlay Bay owns its position, visibility, interaction, opacity, parallax, and layering.</p>`;
  }

  private nebulaEditor(source: OverlaySceneSourceV1) {
    const config = source.config; const selected = new Set(strings(config.gameIds)); const styles = record(config.gameStyles) ?? {};
    const games = NEBULA_GAMES.map(([id, name]) => `<label><input type="checkbox" data-ob-game="${id}" ${selected.has(id) ? "checked" : ""}><span>${esc(name)}</span><select data-ob-game-style="${id}"><option value="full">Full</option><option value="compact" ${styles[id] === "compact" ? "selected" : ""}>Compact</option><option value="minimal" ${styles[id] === "minimal" ? "selected" : ""}>Minimal</option></select></label>`).join("");
    const mode = String(config.mode ?? "simultaneous");
    return `<label><input data-ob-config="activityBox" type="checkbox" ${config.activityBox===true?"checked":""}> Show Arcade activity box</label><p>Shows joined players chatting in the last 5 minutes. Appears for 30 seconds after spmt. Include it in your personal or public output.</p><label>Display mode<select data-ob-config="mode"><option value="simultaneous" ${mode === "simultaneous" ? "selected" : ""}>Show together</option><option value="activity" ${mode === "activity" ? "selected" : ""}>Follow activity</option><option value="rotate" ${mode === "rotate" ? "selected" : ""}>Rotate</option><option value="manual" ${mode === "manual" ? "selected" : ""}>Manual focus</option></select></label><label>Rotation seconds<input data-ob-config="rotationSeconds" type="number" min="5" max="300" value="${Number(config.rotationSeconds ?? 20)}"></label><div class="ob-games">${games}</div>`;
  }

  private outputs(owner: boolean) {
    const canonical = this.snapshot.tenantOutputs;
    const named = canonical ? `<article><div><b>Public · canonical OBS program</b><small>${esc(canonical.public.url)}</small></div><button type="button" data-ob-copy-output="public">Copy</button></article><article><div><b>Personal · signed-in workspace HUD</b><small>${esc(canonical.personal.url)}</small></div><button type="button" data-ob-copy-output="personal">Copy</button></article>` : `<p>Canonical tenant output URLs are unavailable.</p>`;
    const items = (this.snapshot.overlayOutputs ?? []).map((item) => {
      const revoked = Boolean(text(item.revokedAt)); const status = revoked ? "revoked" : `expires ${esc(text(item.expiresAt) || "—")}`;
      const button = owner && !revoked ? `<button type="button" data-ob-revoke="${esc(text(item.grantId))}">Revoke</button>` : "";
      return `<article><div><b>${esc(text(item.appId) || "ecosystem")} · ${esc(text(item.widgetId) || "widget")}</b><small>${status}</small></div>${button}</article>`;
    }).join("");
    return `<section class="ob-outputs"><details data-ob-section="output-links"><summary>Overlay URLs</summary>${named}<details data-ob-section="temporary-grants"><summary>Temporary app/widget grants</summary>${items || `<p>No temporary grants.</p>`}</details></details></section>`;
  }

  private bind(bay: HTMLElement) {
    bay.querySelector<HTMLElement>("[data-ob-avatar-studio]")?.addEventListener("click", () => { window.open("/avatar-studio", "_blank", "noopener,noreferrer"); });
    bay.querySelector<HTMLElement>("[data-ob-refresh-widgets]")?.addEventListener("click",()=>void this.discoverWidgets(bay));
    bay.querySelector<HTMLElement>("[data-ob-bulletin]")?.addEventListener("click",()=>this.newBulletinScene(bay));
    bay.querySelectorAll<HTMLElement>("[data-ob-add-bulletin-widget]").forEach(node=>node.onclick=()=>this.addBulletinWidget(node.dataset.obAddBulletinWidget??"",bay));
    bay.querySelectorAll<HTMLElement>("[data-ob-add-app-frame]").forEach(node=>node.onclick=()=>this.addAppFrame(node.dataset.obAddAppFrame??"",bay));
    bay.querySelectorAll<HTMLElement>("[data-ob-lounge]").forEach((node) => node.onclick = () => this.newLoungeScene(bay));
    bay.querySelectorAll<HTMLElement>("[data-ob-broadcast]").forEach((node) => node.onclick = () => this.newBroadcastScene(bay));
    bay.querySelectorAll<HTMLElement>("[data-ob-new]").forEach((node) => node.onclick = () => this.newScene(bay));
    bay.querySelectorAll<HTMLElement>("[data-ob-output]").forEach((node) => node.onclick = () => { this.output = node.dataset.obOutput === "personal" ? "personal" : "public"; if(this.editVersion===this.savedVersion&&!this.saving)this.loadSnapshot(); this.render(bay); });
    bay.querySelectorAll<HTMLElement>("[data-ob-scene]").forEach((node) => node.onclick = () => { this.activeSceneId = node.dataset.obScene ?? ""; this.selectedSourceId = ""; this.changed(); this.render(bay); });
    bay.querySelector<HTMLElement>("[data-ob-duplicate]")?.addEventListener("click", () => this.duplicateScene(bay));
    bay.querySelector<HTMLElement>("[data-ob-delete]")?.addEventListener("click", () => void this.deleteScene(bay));
    bay.querySelector<HTMLElement>("[data-ob-save]")?.addEventListener("click", () => void this.persist(true).then(() => this.render(bay)).catch(showError));
    bay.querySelector<HTMLElement>("[data-ob-preview]")?.addEventListener("click", () => void this.previewScene().catch(showError));
    bay.querySelectorAll<HTMLElement>("[data-ob-copy-output]").forEach((node) => node.onclick = () => void this.copyOutput(node.dataset.obCopyOutput === "personal" ? "personal" : "public"));
    bay.querySelectorAll<HTMLElement>("[data-ob-issue]").forEach((node) => node.onclick = () => this.issue(node.dataset.obIssue === "personal", bay));
    bay.querySelectorAll<HTMLElement>("[data-ob-revoke]").forEach((node) => node.onclick = () => void this.revoke(node.dataset.obRevoke ?? "", bay));
    bay.querySelectorAll<HTMLElement>("[data-ob-connect-local]").forEach((node) => node.onclick = (event) => { event.stopPropagation(); void this.connectLocalSource(node.dataset.obConnectLocal ?? "", bay); });
    bay.querySelectorAll<HTMLElement>("[data-ob-disconnect-local]").forEach((node) => node.onclick = (event) => { event.stopPropagation(); this.disconnectLocalSource(node.dataset.obDisconnectLocal ?? "", bay); });
    bay.querySelectorAll<HTMLElement>("[data-ob-add-kind]").forEach((node) => node.onclick = () => this.addKind(node.dataset.obAddKind as OverlaySourceKindV1, bay));
    bay.querySelectorAll<HTMLElement>("[data-ob-reuse-source]").forEach(node=>node.onclick=()=>{const [sceneId,sourceId]=(node.dataset.obReuseSource??"").split("|"),source=this.scenes.find(scene=>scene.id===sceneId)?.sources.find(source=>source.id===sourceId);if(source)this.addSource({...structuredClone(source),id:`source-${crypto.randomUUID()}`},bay);});
    bay.querySelectorAll<HTMLElement>("[data-ob-add-widget]").forEach((node) => node.onclick = () => this.addWidget(node, bay));
    bay.querySelectorAll<HTMLElement>("[data-ob-select]").forEach(node=>node.onclick=()=>{this.selectedSourceId=node.dataset.obSelect??"";this.render(bay);});
    bay.querySelectorAll<HTMLInputElement>("[data-ob-source-visible]").forEach(node=>node.onchange=()=>{this.updateSource(node.dataset.obSourceVisible??"",{visible:node.checked});this.render(bay);});
    bay.querySelectorAll<HTMLInputElement>("[data-ob-source-locked]").forEach(node=>node.onchange=()=>{this.updateSource(node.dataset.obSourceLocked??"",{locked:node.checked});this.render(bay);});
    bay.querySelectorAll<HTMLElement>("[data-ob-source]").forEach((node) => { node.onclick = (event) => { if ((event.target as HTMLElement).hasAttribute("data-ob-resize")) return; this.selectedSourceId = node.dataset.obSource ?? ""; this.render(bay); }; this.drag(node, bay); });
    const name = bay.querySelector<HTMLInputElement>("[data-ob-scene-name]"); if (name) name.onchange = () => this.updateScene({ name: name.value });
    bay.querySelectorAll<HTMLInputElement>("[data-ob-canvas]").forEach((node) => node.onchange = () => this.updateScene(node.dataset.obCanvas === "width" ? { canvasWidth: Number(node.value) } : { canvasHeight: Number(node.value) }));
    bay.querySelectorAll<HTMLInputElement>("[data-ob-field]").forEach((node) => node.oninput = () => { const key = node.dataset.obField ?? ""; const value: unknown = node.type === "checkbox" ? node.checked : key === "name" ? node.value : Number(node.value); this.updateSelected({ [key]: value } as Partial<OverlaySceneSourceV1>); });
    bay.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>("[data-ob-config]").forEach((node) => node.onchange = () => { const source = this.selectedSource(); if (!source) return; const key = node.dataset.obConfig ?? ""; const value: unknown = node instanceof HTMLInputElement && node.type === "checkbox" ? node.checked : node instanceof HTMLInputElement && node.type === "number" ? Number(node.value) : node.value; if(key==="layoutSlot"&&typeof value==="string"&&value in OVERLAY_BROADCAST_SLOTS)this.updateSource(source.id,fitOverlaySourceToBroadcastSlot(source,value as OverlayBroadcastSlotV1));else this.updateSelected({ config: { ...source.config, [key]: value } }); this.render(bay); });
    bay.querySelectorAll<HTMLInputElement>("[data-ob-game]").forEach((node) => node.onchange = () => this.updateNebulaGames(bay));
    bay.querySelectorAll<HTMLSelectElement>("[data-ob-game-style]").forEach((node) => node.onchange = () => this.updateNebulaGames(bay));
    bay.querySelector<HTMLElement>("[data-ob-front]")?.addEventListener("click", () => this.reorder(1, bay));
    bay.querySelector<HTMLElement>("[data-ob-back]")?.addEventListener("click", () => this.reorder(-1, bay));
    bay.querySelector<HTMLElement>("[data-ob-copy]")?.addEventListener("click", () => this.copySource(bay));
    bay.querySelector<HTMLElement>("[data-ob-remove]")?.addEventListener("click", () => this.removeSource(bay));
    bay.querySelector<HTMLElement>("[data-ob-test-alert]")?.addEventListener("click", () => void this.testAlert(bay).catch(showError));
  }

  private async connectLocalSource(sourceId: string, bay: HTMLElement) {
    const source = this.scenes.flatMap((scene) => scene.sources).find((item) => item.id === sourceId);
    if (!source || (source.kind !== "camera" && source.kind !== "screen")) return;
    this.disconnectLocalSource(sourceId, bay, false);
    try {
      if (window.isSecureContext === false || !navigator.mediaDevices) throw new Error("Local capture needs a secure browser page.");
      const stream = source.kind === "camera"
        ? await navigator.mediaDevices.getUserMedia({ video: true, audio: false })
        : await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: { ideal: 60, max: 60 } }, audio: false });
      this.localStreams.set(sourceId, stream);
      this.localSourceStatus.set(sourceId, "Connected locally for this browser session.");
      stream.getVideoTracks()[0]?.addEventListener("ended", () => {
        if (this.localStreams.get(sourceId) !== stream) return;
        this.localStreams.delete(sourceId);
        this.localSourceStatus.set(sourceId, "Local capture ended. Connect again to grant permission.");
        this.render(bay);
      }, { once: true });
    } catch (error) {
      this.localSourceStatus.set(sourceId, `${source.name} could not connect: ${error instanceof Error ? error.message : "permission denied"}`);
    }
    this.render(bay);
  }

  private disconnectLocalSource(sourceId: string, bay: HTMLElement, render = true) {
    const stream = this.localStreams.get(sourceId);
    if (stream) {
      this.localStreams.delete(sourceId);
      for (const track of stream.getTracks()) track.stop();
      this.localSourceStatus.set(sourceId, "Disconnected. Local permission will be asked again.");
    }
    if (render) this.render(bay);
  }

  private restoreLocalMedia(bay: HTMLElement) {
    for (const node of bay.querySelectorAll<HTMLVideoElement>("[data-ob-local-video]")) {
      const stream = this.localStreams.get(node.dataset.obLocalVideo ?? "");
      if (!stream?.active) continue;
      if (node.srcObject !== stream) node.srcObject = stream;
      void node.play?.().catch(() => {});
    }
  }

  private async discoverWidgets(bay:HTMLElement){
    const nebula=this.snapshot.apps?.find(app=>app.appId==="nebula-arcade"&&app.enabled!==false),items:Array<Record<string,unknown>>=[];
    if(nebula){
      const origin=new URL(nebula.launchUrl,window.location.origin).origin;
      for(const [id,title] of [["all","All active games"],...NEBULA_GAMES])items.push({manifest:{appId:"nebula-arcade",widgetId:`arcade:${id}`,title,rendererUrl:new URL(id==="all"?"/overlay/arcade":`/overlay/arcade/${id}`,origin).href}});
      try{
        const response=await fetch("/v1/nebula/game-mixes",{credentials:"same-origin",cache:"no-store",headers:{"x-spmt-tenant":this.snapshot.tenantId}}),payload=record(await safeJson(response));
        if(!response.ok)throw new Error("Saved game mixes could not be loaded. Refresh to retry.");
        for(const raw of Array.isArray(payload?.mixes)?payload.mixes:[]){const mix=record(raw),id=text(mix?.id);if(!id)continue;items.push({manifest:{appId:"nebula-arcade",widgetId:`saved-mix:${id}`,title:`Saved mix · ${text(mix?.name)||id}`,rendererUrl:new URL(`/overlay/game-mix/${encodeURIComponent(id)}`,origin).href}});}
        this.discoveryMessage="Registered app overlays and saved game mixes are up to date.";
      }catch(error){this.discoveryMessage=error instanceof Error?error.message:"Could not load saved app overlays.";}
    }else this.discoveryMessage="Registered overlays from installed apps.";
    this.discoveredWidgets=items;if(!this.dragging)this.render(bay);
  }

  private bulletinSource(component: typeof BULLETIN_COMPONENTS[number]) {
    const source=createOverlaySource("widget",component.title);
    source.x=component.x;source.y=component.y;source.width=component.width;source.height=component.height;
    source.config={appId:"apollo-bulletin",widgetId:`bulletin:${component.id}`,rendererUrl:new URL(`/bulletin/widgets/${component.id}`,window.location.origin).href};
    return source;
  }
  private appFrameSource(app: SpaceMountainShellSnapshotV1["apps"][number], layout: {x:number;y:number;width:number;height:number}) {
    const source=createOverlaySource("web",`${app.name} · App frame`);
    source.x=layout.x;source.y=layout.y;source.width=layout.width;source.height=layout.height;source.interactive=true;
    source.config={url:app.launchUrl};
    return source;
  }
  private addAppFrame(appId:string,bay:HTMLElement) {
    const app=this.snapshot.apps.find(item=>item.appId===appId&&item.installed&&item.enabled&&item.launchUrl);
    if(!app)return;
    this.addSource(this.appFrameSource(app,{x:10,y:10,width:40,height:30}),bay);
  }
  private newBulletinScene(bay: HTMLElement) {
    const existing=this.scenes.find(item=>item.name==="Personal Bulletin");
    if(existing){this.output="personal";this.activeSceneId=existing.id;this.selectedSourceId="";this.changed();this.render(bay);return;}
    const scene=createOverlayScene("Personal Bulletin");
    const appFrames=BULLETIN_APP_FRAME_LAYOUT.flatMap(layout=>{
      const app=this.snapshot.apps.find(item=>item.appId===layout.appId&&item.installed&&item.enabled&&item.launchUrl);
      return app?[this.appFrameSource(app,layout)]:[];
    });
    const taskQueue=this.bulletinSource(BULLETIN_COMPONENTS[0]);
    taskQueue.x=2;taskQueue.y=34;taskQueue.width=32;taskQueue.height=38;
    scene.sources=[...appFrames,taskQueue].map((source,index)=>({...source,zIndex:index}));
    this.scenes.push(scene);this.output="personal";this.activeSceneId=scene.id;this.selectedSourceId="";
    this.changed();this.render(bay);
  }
  private addBulletinWidget(id:string,bay:HTMLElement) {
    const component=BULLETIN_COMPONENTS.find(item=>item.id===id);if(!component)return;
    this.addSource(this.bulletinSource(component),bay);
  }
  private newScene(bay: HTMLElement) { const name = window.prompt("Scene name", "Stream Overlay")?.trim(); if (!name) return; const scene = createOverlayScene(name); this.scenes.push(scene); this.activeSceneId = scene.id; this.selectedSourceId = ""; this.changed(); this.render(bay); }
  private newLoungeScene(bay: HTMLElement) { const scene=createLoungeOverlayScene(window.location.origin,this.snapshot.tenantId||"spacemountainlive");this.scenes.push(scene);this.activeSceneId=scene.id;this.selectedSourceId="";this.changed();this.render(bay); }
  private newBroadcastScene(bay: HTMLElement) { const scene=createBroadcastOverlayScene("24/7 Channel",new Date().toISOString(),{origin:window.location.origin,tenantId:this.snapshot.tenantId||"spacemountainlive"});this.scenes.push(scene);this.activeSceneId=scene.id;this.selectedSourceId="";this.changed();this.render(bay); }
  private duplicateScene(bay: HTMLElement) { const scene = this.activeScene(); if (!scene) return; const now = new Date().toISOString(); const copy: OverlaySceneV1 = { ...structuredClone(scene), id: `scene-${crypto.randomUUID()}`, name: `${scene.name} Copy`, createdAt: now, updatedAt: now, sources: scene.sources.map((source) => ({ ...source, id: `source-${crypto.randomUUID()}` })) }; this.scenes.push(copy); this.activeSceneId = copy.id; this.selectedSourceId = ""; this.changed(); this.render(bay); }
  private async deleteScene(bay: HTMLElement) { const scene = this.activeScene(); if (!scene || !window.confirm(`Delete “${scene.name}”?`)) return; for (const source of scene.sources) this.disconnectLocalSource(source.id, bay, false); this.scenes = this.scenes.filter((item) => item.id !== scene.id); this.activeSceneId = this.scenes[0]?.id ?? ""; this.selectedSourceId = ""; this.changed(); await this.persist(false); this.render(bay); }
  private addKind(kind: OverlaySourceKindV1, bay: HTMLElement) { const source = createOverlaySource(kind, kind === "nebula" ? "Nebula Arcade Game Mix" : sourceLabel(kind)); if (kind === "nebula") source.config = { mixId: `mix-${crypto.randomUUID()}`, gameIds: ["tag"], mode: "simultaneous", rotationSeconds: 20, gameStyles: { tag: "full" } };if(kind==="video")source.config={url:"/assets/overlay-bay/starfield-pingpong.mp4",fit:"cover",loop:true,muted:true};if(kind==="frame")source.config={preset:"broadcast-v1",accent:"#21e6ff",secondary:"#7557ff"}; this.addSource(source, bay); }
  private addWidget(node: HTMLElement, bay: HTMLElement) { const [appId = "", widgetId = ""] = String(node.dataset.obAddWidget ?? "").split("|"); const source = createOverlaySource("widget", node.textContent?.trim().slice(0, 100) || widgetId); source.config = { appId, widgetId, rendererUrl: node.dataset.renderer ?? "" }; this.addSource(source, bay); }
  private addSource(source: OverlaySceneSourceV1, bay: HTMLElement) { const scene = this.activeScene(); if (!scene) return; const frameIndex=scene.sources.findIndex(item=>item.kind==="frame"),sources=[...scene.sources];if(source.kind!=="frame"&&frameIndex>=0)sources.splice(frameIndex,0,source);else sources.push(source);this.updateScene({ sources: sources.map((item,zIndex)=>({...item,zIndex})) }); this.selectedSourceId = source.id; this.render(bay); }
  private copySource(bay: HTMLElement) { const scene = this.activeScene(); const source = this.selectedSource(); if (!scene || !source) return; const copy = { ...structuredClone(source), id: `source-${crypto.randomUUID()}`, name: `${source.name} Copy`, zIndex: scene.sources.length }; this.addSource(copy, bay); }
  private removeSource(bay: HTMLElement) { const scene = this.activeScene(); const source = this.selectedSource(); if (!scene || !source) return; this.disconnectLocalSource(source.id, bay, false); this.updateScene({ sources: scene.sources.filter((item) => item.id !== source.id).map((item, zIndex) => ({ ...item, zIndex })) }); this.selectedSourceId = ""; this.render(bay); }
  private reorder(direction: number, bay: HTMLElement) { const scene = this.activeScene(); const source = this.selectedSource(); if (!scene || !source) return; const ordered = [...scene.sources].sort((a, b) => a.zIndex - b.zIndex); const index = ordered.findIndex((item) => item.id === source.id); const target = clamp(index + direction, 0, ordered.length - 1); if (index < 0 || target === index) return; const [moved] = ordered.splice(index, 1); if (!moved) return; ordered.splice(target, 0, moved); this.updateScene({ sources: ordered.map((item, zIndex) => ({ ...item, zIndex })) }); this.render(bay); }
  private updateScene(patch: Partial<Pick<OverlaySceneV1, "name" | "canvasWidth" | "canvasHeight" | "sources">>) { const scene = this.activeScene(); if (!scene) return; const updated = saveOverlayScene(scene, patch); this.scenes = this.scenes.map((item) => item.id === scene.id ? updated : item); this.changed(); }
  private updateSelected(patch: Partial<OverlaySceneSourceV1>) { this.updateSource(this.selectedSourceId, patch); }
  private updateSource(sourceId: string, patch: Partial<OverlaySceneSourceV1>) { const scene = this.activeScene(); const source = scene?.sources.find(item => item.id === sourceId); if (!scene || !source) return; this.updateScene({ sources: scene.sources.map((item) => item.id === source.id ? { ...item, ...patch } : item) });
    const current=this.activeScene()?.sources.find(item=>item.id===sourceId),node=[...this.root.querySelectorAll<HTMLElement>("[data-ob-source]")].find(node=>node.dataset.obSource===sourceId);
    if(current&&node){node.style.left=`${current.x}%`;node.style.top=`${current.y}%`;node.style.width=`${current.width}%`;node.style.height=`${current.height}%`;node.style.opacity=String(current.opacity);node.hidden=!current.visible;node.classList.toggle("locked",current.locked);}
  }
  private updateNebulaGames(bay: HTMLElement) { const source = this.selectedSource(); if (!source || source.kind !== "nebula") return; const gameIds = [...bay.querySelectorAll<HTMLInputElement>("[data-ob-game]:checked")].map((node) => node.dataset.obGame ?? "").filter(Boolean); const gameStyles = Object.fromEntries([...bay.querySelectorAll<HTMLSelectElement>("[data-ob-game-style]")].map((node) => [node.dataset.obGameStyle ?? "", node.value]).filter(([key]) => Boolean(key))); this.updateSelected({ config: { ...source.config, gameIds, gameStyles } }); this.render(bay); }

  private drag(node: HTMLElement, bay: HTMLElement) {
    node.onpointerdown = (event) => {
      const source = this.activeScene()?.sources.find((item) => item.id === node.dataset.obSource); const stage = bay.querySelector<HTMLElement>("[data-ob-stage]"); if (!source || source.locked || !stage) return;
      this.selectedSourceId = source.id; this.dragging = true;
      const resize = (event.target as HTMLElement).hasAttribute("data-ob-resize"); event.preventDefault(); node.setPointerCapture(event.pointerId);
      const rect = stage.getBoundingClientRect(); const startX = event.clientX; const startY = event.clientY; const original = { x: source.x, y: source.y, width: source.width, height: source.height };
      node.onpointermove = (move) => { const dx = (move.clientX - startX) / rect.width * 100; const dy = (move.clientY - startY) / rect.height * 100; if (resize) this.updateSource(source.id, { width: clamp(original.width + dx, 1, 100 - original.x), height: clamp(original.height + dy, 1, 100 - original.y) }); else this.updateSource(source.id, { x: clamp(original.x + dx, 0, 100 - original.width), y: clamp(original.y + dy, 0, 100 - original.height) }); const current = this.activeScene()?.sources.find(item => item.id === source.id); if (current) { node.style.left = `${current.x}%`; node.style.top = `${current.y}%`; node.style.width = `${current.width}%`; node.style.height = `${current.height}%`; } };
      const finish = () => { node.onpointermove = null; node.onpointerup = null; node.onpointercancel = null; this.dragging = false; if(node.hasPointerCapture?.(event.pointerId))node.releasePointerCapture(event.pointerId); this.queueSave(); this.render(bay); };
      node.onpointerup = finish; node.onpointercancel = finish;
    };
  }

  private async testAlert(bay: HTMLElement) { const stage = bay.querySelector<HTMLElement>("[data-ob-stage]"), source = this.selectedSource(); if (!stage || !source) return; const test = document.createElement("div"); test.className = "ob-alert-test"; test.style.cssText = `left:${source.x}%;top:${source.y}%;width:${source.width}%;height:${source.height}%;opacity:${source.opacity};z-index:${source.zIndex + 1}`; test.textContent = String(source.config.text || source.name || "Test alert"); stage.append(test); window.setTimeout(() => test.remove(), 2200); await this.publishSimulation("Overlay Bay alert preview", test.textContent, { sourceId: source.id, sourceKind: source.kind, sceneId: this.activeSceneId, x: source.x, y: source.y, width: source.width, height: source.height, opacity: source.opacity, zIndex: source.zIndex, config: source.config }); }

  private async previewScene() {
    const scene = this.activeScene(); if (!scene) return;
    await this.publishSimulation(`Overlay Bay ${this.output} scene preview`, `${scene.name} · ${scene.sources.filter((source) => source.visible).length} visible sources`, { sceneId: scene.id, output: this.output, canvas: { width: scene.canvasWidth, height: scene.canvasHeight }, sources: scene.sources.map((source) => ({ id: source.id, name: source.name, kind: source.kind, visible: source.visible, x: source.x, y: source.y, width: source.width, height: source.height, opacity: source.opacity, interactive: source.interactive, config: source.config, zIndex: source.zIndex, ...(source.kind === "nebula" ? { gameIds: strings(source.config.gameIds) } : {}) })) });
  }

  private async publishSimulation(title: string, body: string, data: Record<string, unknown>) {
    const sceneId = this.activeScene()?.id ?? "overlay", occurredAt = new Date().toISOString();
    const response = await fetch("/v1/simulation-rooms/events", { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json", "x-spmt-tenant": this.snapshot.tenantId, "idempotency-key": `overlay-preview:${sceneId}:${crypto.randomUUID()}` }, body: JSON.stringify({ schemaVersion: 1, roomId: `overlay:${this.output}:${sceneId}`, lane: "overlay", direction: "preview", title, body: body.slice(0, 8_000), data, occurredAt }) });
    if (!response.ok) throw new Error(`Simulation Room preview failed (${response.status})`);
  }

  private changed() { this.editVersion++; this.saveMessage = "Unsaved changes"; this.queueSave(); }
  private queueSave() {
    if(this.saveTimer!==undefined)window.clearTimeout(this.saveTimer);
    if(this.dragging)return;
    this.saveTimer=window.setTimeout(()=>{this.saveTimer=undefined;void this.persist(true).catch(error=>this.saveStatus(error instanceof Error?error.message:"Could not save. Use Save to retry."));},350);
  }
  private saveStatus(message:string){this.saveMessage=message;const status=this.root.querySelector<HTMLElement>("[data-ob-save-state]");if(status)status.textContent=message;}
  private async persist(syncNebula: boolean):Promise<void> {
    if(this.saveTimer!==undefined){window.clearTimeout(this.saveTimer);this.saveTimer=undefined;}
    if(this.saving){await this.saving;if(this.editVersion===this.savedVersion)return;}
    this.saving=this.persistNow(syncNebula);
    try{await this.saving;}finally{this.saving=undefined;if(this.editVersion!==this.savedVersion&&this.saveMessage==="All changes saved")this.queueSave();}
  }
  private async persistNow(syncNebula:boolean) {
    this.saveStatus("Saving…");
    if(syncNebula)await this.syncNebula();
    for(let attempt=0;attempt<2;attempt++){
      const current=await fetch("/v1/workspace/profile",{credentials:"same-origin",cache:"no-store",headers:{"x-spmt-tenant":this.snapshot.tenantId}}),workspace=record(await safeJson(current));
      if(!current.ok||!workspace)throw new Error("Could not read the latest workspace. Your edits are still here; use Save to retry.");
      const revision=numeric(workspace.revision);if(!revision)throw new Error("Workspace revision is unavailable");
      const draft=structuredClone(this.scenes),version=this.editVersion,scenes=mergeOverlaySceneEdits(this.baseScenes,draft,normalizeOverlayScenes(workspace.overlayScenes));
      const ids=new Set(scenes.map(item=>item.id)),priorPublic=text(workspace.activePublicOverlaySceneId)||text(workspace.activeOverlaySceneId),priorPersonal=text(workspace.activePersonalOverlaySceneId)||priorPublic;
      const activePublicOverlaySceneId=this.output==="public"?this.activeSceneId||null:ids.has(priorPublic)?priorPublic:null;
      const activePersonalOverlaySceneId=this.output==="personal"?this.activeSceneId||null:ids.has(priorPersonal)?priorPersonal:activePublicOverlaySceneId;
      const response=await fetch("/v1/workspace/profile",{method:"PATCH",credentials:"same-origin",headers:{"content-type":"application/json","x-spmt-tenant":this.snapshot.tenantId},body:JSON.stringify({expectedRevision:revision,patch:{overlayScenes:scenes,activeOverlaySceneId:activePublicOverlaySceneId||undefined,activePublicOverlaySceneId,activePersonalOverlaySceneId}})});
      const body=record(await safeJson(response));if(response.status===409&&attempt===0)continue;
      if(!response.ok)throw new Error(String(body?.message??`Overlay scene save failed (${response.status}). Your edits are still here.`));
      const saved=body??{...workspace,overlayScenes:scenes,revision:revision+1};
      this.snapshot.workspace={...this.snapshot.workspace,...saved};
      this.baseScenes=normalizeOverlayScenes(saved.overlayScenes);
      this.scenes=mergeOverlaySceneEdits(draft,this.scenes,this.baseScenes);this.savedVersion=version;
      this.saveStatus("All changes saved");return;
    }
  }

  private async syncNebula() {
    for (const scene of this.scenes) for (const source of scene.sources.filter((item) => item.kind === "nebula")) {
      const gameIds = strings(source.config.gameIds); if (!gameIds.length) continue;
      const body = { id: String(source.config.mixId ?? source.id), name: source.name, activityBox: source.config.activityBox===true, mode: String(source.config.mode ?? "simultaneous"), rotationSeconds: Number(source.config.rotationSeconds ?? 20), layers: gridLayers(gameIds, record(source.config.gameStyles) ?? {}) };
      const response = await fetch("/v1/nebula/game-mixes", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      if (!response.ok) throw new Error(`Nebula Game Mix save failed (${response.status})`);
    }
  }

  private async issue(personal: boolean, bay: HTMLElement) {
    try {
      await this.persist(true); const scene = this.activeScene(); if (!scene) return;
      const registration = await fetch("/v1/overlay/scenes/register", { method: "POST", headers: { "content-type": "application/json", "x-spmt-tenant": this.snapshot.tenantId }, body: JSON.stringify({ tenantId: this.snapshot.tenantId, sceneId: scene.id }) });
      if (!registration.ok) throw new Error(`Scene registration failed (${registration.status})`);
      const payload: Record<string, unknown> = { appId: "overlay-bay", widgetId: `scene:${scene.id}` }; if (personal) payload.viewerUserId = this.snapshot.userId;
      const issued = await fetch("/v1/overlay/outputs", { method: "POST", headers: { "content-type": "application/json", "x-spmt-tenant": this.snapshot.tenantId }, body: JSON.stringify(payload) });
      const result = record(await safeJson(issued)); if (!issued.ok) throw new Error(String(result?.message ?? `Output issue failed (${issued.status})`));
      const grant = record(result?.grant); if (grant) this.snapshot.overlayOutputs = [...(this.snapshot.overlayOutputs ?? []), grant];
      const url = text(result?.browserSourceUrl); if (url) window.prompt("Copy this browser-source URL now. It is intentionally shown only once.", url);
      this.render(bay);
    } catch (error) { showError(error); }
  }

  private async copyOutput(output: "public" | "personal") { const url = this.snapshot.tenantOutputs?.[output].url; if (!url) return showError(new Error("Canonical tenant output URL is unavailable")); if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(url); else window.prompt(`Copy ${output} overlay URL`, url); }

  private async revoke(grantId: string, bay: HTMLElement) { if (!grantId || !window.confirm("Revoke this browser source?")) return; const response = await fetch(`/v1/overlay/outputs/${encodeURIComponent(grantId)}/revoke`, { method: "POST", headers: { "content-type": "application/json", "x-spmt-tenant": this.snapshot.tenantId }, body: "{}" }); if (!response.ok) showError(new Error(`Revoke failed (${response.status})`)); else { this.snapshot.overlayOutputs = this.snapshot.overlayOutputs.map((item) => text(item.grantId) === grantId ? { ...item, revokedAt: new Date().toISOString() } : item); this.render(bay); } }
}

// Editor preview follows the browser-source policy: HTTPS or same-origin
// relative media only (plus data:image), no credentials, no private hosts,
// so opening the editor cannot make the browser reach a private network.
function safePreviewUrl(value: unknown, allowDataImage = false) {
  if (typeof value !== "string") return undefined;
  const url = value.trim();
  if (!url || /[\s\0]/.test(url)) return undefined;
  if (allowDataImage && /^data:image\/(?:png|jpeg|gif|webp|svg\+xml)[;,]/i.test(url)) return url;
  if (/^\/(?!\/)/.test(url) || /^\.\.?\//.test(url)) return url;
  let parsed: URL;
  try { parsed = new URL(url); } catch { return undefined; }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || privatePreviewHost(parsed.hostname)) return undefined;
  return parsed.toString();
}
function privatePreviewHost(hostname: string) {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal") || host === "::1" || host === "::" || host.startsWith("fe80:") || (host.startsWith("fc") && host.includes(":")) || (host.startsWith("fd") && host.includes(":"))) return true;
  const parts = host.split(".");
  if (parts.length !== 4 || parts.some((part) => !/^\d{1,3}$/.test(part))) return false;
  const a = Number(parts[0]), b = Number(parts[1]);
  return a === 0 || a === 10 || a === 127 || a >= 240 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19));
}

function gridLayers(gameIds: string[], styles: Record<string, unknown>) { const columns = Math.ceil(Math.sqrt(gameIds.length)); const rows = Math.ceil(gameIds.length / columns); const width = 100 / columns; const height = 100 / rows; return gameIds.map((gameId, index) => ({ gameId, enabled: true, zIndex: index, x: (index % columns) * width, y: Math.floor(index / columns) * height, width, height, opacity: 1, style: ["compact","minimal"].includes(String(styles[gameId])) ? String(styles[gameId]) : "full" })); }
function numberField(key: string, label: string, value: number, min: number, max: number) { return `<label>${label}<input data-ob-field="${key}" type="number" min="${min}" max="${max}" step=".5" value="${value}"></label>`; }
function hasScope(value: unknown, scope: string) { const scopes = record(value)?.scopes; return Array.isArray(scopes) && scopes.includes(scope); }
function record(value: unknown) { return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined; }
function text(value: unknown) { return typeof value === "string" ? value : ""; }
function numeric(value: unknown) { return typeof value === "number" && Number.isFinite(value) ? value : undefined; }
function strings(value: unknown) { return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []; }
function clamp(value: number, min: number, max: number) { return Math.max(min, Math.min(max, value)); }
function esc(value: string) { return value.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char] ?? char); }
async function safeJson(response: Response) { try { return await response.json() as unknown; } catch { return undefined; } }
function showError(error: unknown) { window.alert(error instanceof Error ? error.message : "Overlay Bay operation failed"); }

function broadcastFrameMarkup(){return`<div class="broadcast-frame-preview">${Object.entries(OVERLAY_BROADCAST_SLOTS).map(([id,slot])=>`<i data-slot="${id}" style="left:${slot.x}%;top:${slot.y}%;width:${slot.width}%;height:${slot.height}%"></i>`).join("")}</div>`;}

const OVERLAY_EDITOR_CSS = `.spmt-overlay-bay-parity{display:block!important;padding:0!important;overflow:hidden}.ob-head{display:flex;justify-content:space-between;gap:16px;padding:18px 20px;border-bottom:1px solid rgba(255,255,255,.12)}.ob-head h2{margin:.15em 0}.ob-head p{margin:0;opacity:.72}.ob-head-actions,.ob-stage-head,.ob-source-actions{display:flex;gap:8px;align-items:center}.ob-tabs{display:flex;gap:6px;padding:10px 14px;overflow:auto;border-bottom:1px solid rgba(255,255,255,.1)}.ob-tabs button.active{outline:1px solid var(--accent)}.ob-shell{display:grid;grid-template-columns:190px minmax(0,1fr) 280px;min-height:620px}.ob-palette,.ob-inspector{padding:14px;overflow:auto;background:rgba(3,8,20,.28)}.ob-palette{border-right:1px solid rgba(255,255,255,.1)}.ob-inspector{border-left:1px solid rgba(255,255,255,.1)}.ob-source-kinds,.ob-widgets{display:grid;gap:6px;padding:8px 0}.ob-palette details,.ob-inspector details{border-bottom:1px solid var(--border,#ffffff25);padding:6px 0}.ob-palette summary,.ob-inspector summary,.ob-outputs summary{cursor:pointer;padding:10px 0;font-weight:800}.ob-layer-list>div{display:grid;grid-template-columns:1fr 1fr;gap:5px;padding:8px 0}.ob-layer-list button{grid-column:1/-1;overflow-wrap:anywhere}.ob-layer-list label{display:flex;gap:4px;align-items:center;font-size:12px}.ob-layer-list input{width:auto}.ob-layer-list .active{outline:1px solid var(--accent)}[data-ob-save-state]{font-size:12px}.ob-palette button{text-align:left}.ob-palette button small{display:block;opacity:.6}.ob-stage-wrap{min-width:0;padding:12px;display:flex;flex-direction:column;gap:10px}.ob-stage-head input{min-width:160px;flex:1}.ob-stage{position:relative;aspect-ratio:16/9;max-height:70vh;width:100%;overflow:hidden;border:1px solid rgba(100,210,255,.3);border-radius:14px;background:radial-gradient(circle at 30% 20%,rgba(95,60,160,.18),rgba(2,8,20,.72));touch-action:none}.ob-empty{position:absolute;inset:0;display:grid;place-items:center;padding:30px;text-align:center;opacity:.62}.ob-source{position:absolute;border:1px solid rgba(100,220,255,.55);border-radius:10px;background:rgba(7,16,35,.82);box-shadow:0 0 20px rgba(75,80,180,.2);overflow:hidden;user-select:none;touch-action:none}.ob-source.selected{outline:2px solid var(--accent)}.ob-source.locked{border-style:dashed}.ob-source header{display:flex;justify-content:space-between;gap:8px;padding:5px 8px;background:rgba(0,0,0,.25);font-size:11px}.ob-source>div{height:calc(100% - 28px);display:flex;align-items:center;justify-content:center;gap:8px;flex-direction:column;padding:8px;text-align:center}.ob-source img,.ob-source video{width:100%;height:100%;object-fit:cover}.ob-source .broadcast-frame-preview{position:relative;width:100%;height:100%;display:block;padding:0;background:transparent}.broadcast-frame-preview i{position:absolute;border:2px solid #21e6ff;border-radius:8px;box-shadow:0 0 5px #fff,0 0 12px #21e6ff,0 0 24px #7557ff inset}.ob-source i[data-ob-resize]{position:absolute;right:0;bottom:0;width:18px;height:18px;cursor:nwse-resize;background:linear-gradient(135deg,transparent 45%,var(--accent) 46%)}.ob-inspector label{display:grid;gap:5px;margin:9px 0;font-size:12px}.ob-inspector input,.ob-inspector select,.ob-inspector textarea,.ob-stage-head input{width:100%}.ob-grid{display:grid;grid-template-columns:1fr 1fr;gap:7px}.ob-checks{display:grid;grid-template-columns:1fr 1fr;gap:4px}.ob-checks label{display:flex;align-items:center;gap:6px}.ob-checks input{width:auto}.ob-games{display:grid;gap:5px;max-height:280px;overflow:auto}.ob-games label{grid-template-columns:auto 1fr 78px;align-items:center;margin:0;padding:4px;border-bottom:1px solid rgba(255,255,255,.06)}.ob-games input{width:auto}.ob-outputs{padding:14px 18px;border-top:1px solid rgba(255,255,255,.1)}.ob-outputs article{display:flex;justify-content:space-between;align-items:center;padding:8px 0;border-bottom:1px solid rgba(255,255,255,.06)}.ob-outputs small{display:block;opacity:.6}.ob-first{padding:30px}.ob-first button{margin-right:8px}.ob-alert-test{position:absolute;overflow:hidden;white-space:pre-wrap;background:transparent;color:white;font:700 clamp(14px,2vw,42px)/1.2 system-ui;text-shadow:0 2px 8px #000;pointer-events:none}@keyframes obtest{from{opacity:0;transform:scale(.8)}to{opacity:1;transform:scale(1)}}@media(max-width:900px){.ob-shell{grid-template-columns:1fr}.ob-palette{border-right:0;border-bottom:1px solid rgba(255,255,255,.1)}.ob-source-kinds,.ob-widgets{grid-template-columns:repeat(2,minmax(0,1fr))}.ob-inspector{border-left:0;border-top:1px solid rgba(255,255,255,.1)}.ob-stage{min-height:0}.ob-head{flex-direction:column}.ob-stage-head{flex-wrap:wrap}}`;
