import { randomUUID } from "node:crypto";
import { NebulaControlSurface } from "./control-surface.js";
import { handleQuackverseArtRoute } from "./quackverse-art-route.js";
import { quackverseCards } from "./quackverse-data.js";
import { renderNebulaControlPage, NEBULA_CONTROL_JS } from "./control-page.js";
import { NEBULA_MOSAIC_LIBRARY_JS } from "./mosaic-library.js";
import { applyNebulaWidgetSettings } from "./game-settings.js";
import { SqliteNebulaArcadeActivityStore, NEBULA_ACTIVITY_CSS, NEBULA_ACTIVITY_HTML, NEBULA_ACTIVITY_JS } from "./arcade-activity.js";
import { AsyncNebulaArcadeActivityStore } from "./async-arcade-activity-store.js";
import { SqliteNebulaTagExperienceStore, isNebulaChannelOptedOut } from "./nebula-tag-experience.js";
import type { NormalizedChatMessageV1 } from "@spmt/contracts";
import { SqliteNebulaTabletopRuntime } from "./tabletop-runtime.js";
import { AsyncNebulaTabletopRuntime } from "./async-tabletop-runtime.js";
const isNebulaTabletopTursoMode = (mode: string): boolean => mode === "turso";
import { SqliteNebulaGameInputStore } from "./game-inputs.js";
import { AsyncNebulaGameInputStore } from "./async-game-input-store.js";
import { renderNebulaGameWidget, renderNebulaArcadeStage, NEBULA_IMPORTED_WIDGET_IDS, NEBULA_WIDGET_STAGE_JS, nebulaThreeJs } from "./game-widgets.js";
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { NEBULA_ARCADE_GAMES } from "./game-hub.js";
import { SqliteNebulaGameActionStore, validateNebulaGameAction } from "./game-actions.js";
import { AsyncNebulaGameActionStore } from "./async-game-action-store.js";
import { AsyncSqliteNebulaGameMixStore, TursoNebulaGameMixStore, type NebulaGameMixV1 } from "./game-mixes.js";
import { TursoHttpAdapter } from "@spmt/turso-http";
import { getNebulaGameStats, joinNebulaGame, leaveNebulaGame, normalizeNebulaPlayerId, resolveNebulaChannelGameIds, setNebulaChannelGameRunning } from "./game-runtime.js";
import { SqliteNebulaGameRuntimeStore } from "./game-runtime-store.js";
import { AsyncNebulaGameRuntimeStore } from "./async-game-runtime-store.js";
import { SqliteNebulaMosaicStore } from "./mosaic-store.js";
import { AsyncNebulaMosaicRecordStore } from "./mosaic-record-store.js";
import { findMosaicArtwork, mosaicPublicSnapshot, mosaicTemplate, publishMosaic, resumeMosaicProject, sharedMosaicProjects, startMosaicProject } from "./mosaic-core.js";
import { mosaicTemplatePng } from "./mosaic-export.js";
import { NEBULA_MOSAIC_OVERLAY_JS, renderNebulaMosaicOverlay } from "./mosaic-overlay.js";
import { buildNebulaGameplayManifest, NEBULA_GAMEPLAY_SHOWCASE_CSS, renderNebulaGameplayCapturePage } from "./gameplay-showcase.js";
import { createNebulaArcadeSandboxHost as createNebulaArcadeCoreHost, validateNebulaArcadeSandboxEnvironment, type NebulaArcadeSandboxHostOptions } from "./nebula-arcade-core-server.js";

const MAX_BODY_BYTES = 64 * 1024;
const APP_PATH = "/apps/nebula-arcade";
const GAME_IDS = new Set(NEBULA_ARCADE_GAMES.map((game) => game.id));

export function createNebulaArcadeSandboxHost(options: NebulaArcadeSandboxHostOptions) {
  const core = createNebulaArcadeCoreHost({ ...options, port: 0, host: "127.0.0.1" });
  const tabletopStoreMode=process.env.NEBULA_ARCADE_TABLETOP_STORE??"sqlite";
  if(tabletopStoreMode!=="sqlite"&&tabletopStoreMode!=="turso" && tabletopStoreMode !== "dev-store")throw new Error("NEBULA_ARCADE_TABLETOP_STORE must be sqlite, turso or dev-store");
  if (isNebulaTabletopTursoMode(tabletopStoreMode)) throw new Error("Nebula tabletop Turso mode is gated until the coupled arcade-network outbox and blacklist transactions are migrated; enabling tabletop alone would split durable state");
  if(tabletopStoreMode==="turso"&&(!process.env.NEBULA_ARCADE_GAME_RUNTIME_TURSO_DATABASE_URL||!process.env.NEBULA_ARCADE_GAME_RUNTIME_TURSO_AUTH_TOKEN))throw new Error("NEBULA_ARCADE_TABLETOP_STORE=turso requires the Nebula game-runtime Turso URL and token");
  const asyncTabletop=tabletopStoreMode!=="sqlite"?new AsyncNebulaTabletopRuntime({mode:tabletopStoreMode as "turso"|"dev-store",url:process.env.NEBULA_ARCADE_GAME_RUNTIME_TURSO_DATABASE_URL!,authToken:process.env.NEBULA_ARCADE_GAME_RUNTIME_TURSO_AUTH_TOKEN!}):undefined;
  const tabletop=asyncTabletop??new SqliteNebulaTabletopRuntime(options.databasePath);
  const tabletopReady=asyncTabletop?asyncTabletop.initialize():Promise.resolve();
  const gameRuntimeMode=process.env.NEBULA_ARCADE_GAME_RUNTIME_STORE??"sqlite";
  if(gameRuntimeMode!=="sqlite"&&gameRuntimeMode!=="turso" && gameRuntimeMode !== "dev-store")throw new Error("NEBULA_ARCADE_GAME_RUNTIME_STORE must be sqlite, turso or dev-store");
  if(gameRuntimeMode==="turso"&&(!process.env.NEBULA_ARCADE_GAME_RUNTIME_TURSO_DATABASE_URL||!process.env.NEBULA_ARCADE_GAME_RUNTIME_TURSO_AUTH_TOKEN))throw new Error("NEBULA_ARCADE_GAME_RUNTIME_STORE=turso requires NEBULA_ARCADE_GAME_RUNTIME_TURSO_DATABASE_URL and NEBULA_ARCADE_GAME_RUNTIME_TURSO_AUTH_TOKEN");
  const asyncInputs=gameRuntimeMode!=="sqlite"?new AsyncNebulaGameInputStore({mode:gameRuntimeMode as "turso"|"dev-store",url:process.env.NEBULA_ARCADE_GAME_RUNTIME_TURSO_DATABASE_URL!,authToken:process.env.NEBULA_ARCADE_GAME_RUNTIME_TURSO_AUTH_TOKEN!}):undefined;
  const inputs=asyncInputs??new SqliteNebulaGameInputStore(options.databasePath);
  const inputsReady=asyncInputs?asyncInputs.initialize():Promise.resolve();
  const asyncRuntime=gameRuntimeMode!=="sqlite"?new AsyncNebulaGameRuntimeStore({mode:gameRuntimeMode as "turso"|"dev-store",url:process.env.NEBULA_ARCADE_GAME_RUNTIME_TURSO_DATABASE_URL!,authToken:process.env.NEBULA_ARCADE_GAME_RUNTIME_TURSO_AUTH_TOKEN!}):undefined;
  const runtime=asyncRuntime??new SqliteNebulaGameRuntimeStore(options.databasePath);
  const runtimeReady=asyncRuntime?asyncRuntime.initialize():Promise.resolve();
  const asyncActions=gameRuntimeMode!=="sqlite"?new AsyncNebulaGameActionStore({mode:gameRuntimeMode as "turso"|"dev-store",url:process.env.NEBULA_ARCADE_GAME_RUNTIME_TURSO_DATABASE_URL!,authToken:process.env.NEBULA_ARCADE_GAME_RUNTIME_TURSO_AUTH_TOKEN!}):undefined;
  const actions=asyncActions??new SqliteNebulaGameActionStore(options.databasePath);
  const actionsReady=asyncActions?asyncActions.initialize():Promise.resolve();
  if (Boolean(options.gameMixTursoDatabaseUrl) !== Boolean(options.gameMixTursoAuthToken)) throw new Error("Nebula Game Mix Turso URL and token must be configured together");
  const mixes = options.gameMixTursoDatabaseUrl && options.gameMixTursoAuthToken
    ? new TursoNebulaGameMixStore(new TursoHttpAdapter({ url: options.gameMixTursoDatabaseUrl, authToken: options.gameMixTursoAuthToken }))
    : new AsyncSqliteNebulaGameMixStore(options.databasePath);
  const asyncActivity=gameRuntimeMode!=="sqlite"?new AsyncNebulaArcadeActivityStore({mode:gameRuntimeMode as "turso"|"dev-store",url:process.env.NEBULA_ARCADE_GAME_RUNTIME_TURSO_DATABASE_URL!,authToken:process.env.NEBULA_ARCADE_GAME_RUNTIME_TURSO_AUTH_TOKEN!}):undefined;
  const activity=asyncActivity??new SqliteNebulaArcadeActivityStore(options.databasePath);
  const activityReady=asyncActivity?asyncActivity.initialize():Promise.resolve();
  const policy = new SqliteNebulaTagExperienceStore(options.databasePath);
  const mosaicTursoDatabaseUrl = options.mosaicTursoDatabaseUrl ?? process.env.TURSO_DATABASE_URL;
  const mosaicTursoAuthToken = options.mosaicTursoAuthToken ?? process.env.TURSO_AUTH_TOKEN;
  if (Boolean(mosaicTursoDatabaseUrl) !== Boolean(mosaicTursoAuthToken)) throw new Error("Nebula Mosaic Turso URL and token must be configured together");
  const mosaicStoreMode = options.mosaicStoreMode ?? (process.env.NEBULA_ARCADE_MOSAIC_STORE === "turso" || process.env.NEBULA_ARCADE_MOSAIC_STORE === "dev-store" ? process.env.NEBULA_ARCADE_MOSAIC_STORE : "sqlite");
  if (mosaicStoreMode === "turso" && (!mosaicTursoDatabaseUrl || !mosaicTursoAuthToken)) throw new Error("Nebula Mosaic Turso mode requires TURSO_DATABASE_URL and TURSO_AUTH_TOKEN");
  const mosaics = mosaicStoreMode !== "sqlite"
    ? new AsyncNebulaMosaicRecordStore({ mode: mosaicStoreMode as "turso" | "dev-store", url: mosaicTursoDatabaseUrl!, authToken: mosaicTursoAuthToken! })
    : new SqliteNebulaMosaicStore(options.databasePath);
  const allowedMosaicChannels = new Set([options.channelId, ...(options.channels ?? [])].map((channel) => String(channel).replace(/^#/, "").trim().toLowerCase()));
  const mosaicGallery = async () => (await Promise.all([...allowedMosaicChannels].map(async (channel) => sharedMosaicProjects(await mosaics.get(options.tenantId, channel)).map((project) => ({ ...project, channel }))))).flat().sort((a, b) => b.publishedAt.localeCompare(a.publishedAt));
  const controls=new NebulaControlSurface(options);
  let corePort = 0;

  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url ?? "/", "http://nebula.green");
      if(request.method==="GET"&&url.pathname==="/health/ready"){
        await Promise.all([runtimeReady,actionsReady,activityReady,inputsReady,tabletopReady]);
        if(runtime instanceof AsyncNebulaGameRuntimeStore){const runtimeHealth=await runtime.health();if(!runtimeHealth.ready)throw new NebulaHostError(503,"Nebula game runtime persistence is unavailable");}
        else runtime.integrityCheck();
        if(actions instanceof AsyncNebulaGameActionStore){const actionHealth=await actions.health();if(!actionHealth.ready)throw new NebulaHostError(503,"Nebula game action persistence is unavailable");}
        if(activity instanceof AsyncNebulaArcadeActivityStore){const activityHealth=await activity.health();if(!activityHealth.ready)throw new NebulaHostError(503,"Nebula arcade activity persistence is unavailable");}
        if(tabletop instanceof AsyncNebulaTabletopRuntime){const tabletopHealth=await tabletop.health();if(!tabletopHealth.ready)throw new NebulaHostError(503,"Nebula tabletop persistence is unavailable");}
        await runtime.get(options.tenantId);
        if (!(await mixes.health()).ready) throw new NebulaHostError(503, "Nebula Game Mix persistence is unavailable");
        if (!(await mosaics.health()).ready) throw new NebulaHostError(503, "Nebula Mosaic control persistence is unavailable");
        const requireTurso=process.env.NEBULA_ARCADE_REQUIRE_TURSO==="1";
        const requireFullTurso=process.env.NEBULA_ARCADE_REQUIRE_FULL_TURSO==="1";
        const gameRuntimeStoreMode=gameRuntimeMode;
        const gameActionStoreMode=gameRuntimeMode;
        const activityStoreMode=gameRuntimeMode;
        const gameInputStoreMode=gameRuntimeMode;
        // Enrollment, blacklist, settings, presence and media outbox remain SQLite-backed.
        const networkStoreMode: string="sqlite";
        if(requireFullTurso&&tabletopStoreMode!=="turso")throw new NebulaHostError(503,"Nebula tabletop state, Bingo rewards, Quackverse trades, receipts, and media outbox must use Turso for production readiness");
        if(requireFullTurso&&networkStoreMode!=="turso")throw new NebulaHostError(503,"Nebula network enrollment, blacklist, settings, presence, and shared media outbox must use Turso for production readiness");
        if(requireFullTurso&&gameActionStoreMode!=="turso")throw new NebulaHostError(503,"Nebula game action history must use Turso for production readiness");
        if(requireFullTurso&&activityStoreMode!=="turso")throw new NebulaHostError(503,"Nebula arcade activity must use Turso for production readiness");
        if(requireFullTurso&&gameInputStoreMode!=="turso")throw new NebulaHostError(503,"Nebula game input feed must use Turso for production readiness");
        if(requireFullTurso&&gameRuntimeStoreMode!=="turso")throw new NebulaHostError(503,"Nebula game runtime must use Turso for production readiness");
        if(!corePort||!core.server.listening)throw new NebulaHostError(503,"Nebula Arcade core runtime is unavailable");
        const tagResponse=await fetch(`http://127.0.0.1:${corePort}/health/ready`,{signal:AbortSignal.timeout(3000)});
        let tagBody:Record<string,unknown>={};try{tagBody=await tagResponse.json() as Record<string,unknown>;}catch{}
        if(!tagResponse.ok||tagBody.tagStoreReady!==true)throw new NebulaHostError(503,"Nebula Tag persistence is unavailable");
        return json(response,200,{ready:true,app:"nebula-arcade",runtimeMode:options.authenticate?"production":"sandbox",gameRuntimeStoreReady:true,gameRuntimeStoreMode,gameRuntimeStoreRequired:requireFullTurso,gameActionStoreReady:true,gameActionStoreMode,gameActionStoreRequired:requireFullTurso,activityStoreReady:true,activityStoreMode,activityStoreRequired:requireFullTurso,gameInputStoreReady:true,gameInputStoreMode,gameInputStoreRequired:requireFullTurso,tabletopStoreReady:true,tabletopStoreMode,tabletopStoreRequired:requireFullTurso,networkStoreReady:true,networkStoreMode,networkStoreRequired:requireFullTurso,tagStoreReady:true,tagStoreMode:tagBody.tagStoreMode==="turso"||tagBody.tagStoreMode==="dev-store"?tagBody.tagStoreMode:"sqlite",gameMixStoreReady:true,gameMixStoreMode:options.gameMixTursoDatabaseUrl&&options.gameMixTursoAuthToken?"turso":"sqlite",mosaicControlStoreReady:true,mosaicControlStoreMode:mosaicStoreMode,...(!options.authenticate?{outboundIntegrations:"disabled"}:{}),buildSha:options.buildSha??"dev"});
      }
      if(url.pathname===APP_PATH&&url.searchParams.get("action")==="control"){
        const player=options.authenticate?await options.authenticate(request):{userId:"sandbox-player",username:"sandbox-player",moderator:true};
        if(request.method!=="GET")requireSameOrigin(request);
        return json(response,200,await controls.handle(request.method||"GET",url.searchParams.get("route")||"state",request.method==="GET"?{channel:url.searchParams.get("channel")||options.channelId}:await readJson(request,url.searchParams.get("route")==="art-upload"?70*1024*1024:MAX_BODY_BYTES),player));
      }
      if(url.pathname==="/api/quackverse/art"||(url.pathname.startsWith("/api/quackverse/art/")&&url.pathname!=="/api/quackverse/art/canon")){const body=request.method==="GET"?{}:await readJson(request,70*1024*1024);const result=await handleQuackverseArtRoute({tenantId:options.tenantId,botSecret:process.env.NEBULA_ARCADE_BOT_SECRET||process.env.BOT_SECRET||"",cards:quackverseCards,art:controls.art},request.method||"GET",url.pathname,request.headers,body);return json(response,result.status,result.body);}
      if(request.method==="GET"&&((url.pathname===APP_PATH&&url.searchParams.get("action")==="card-art")||url.pathname==="/api/quackverse/art/canon")){
        const art=controls.art.get(options.tenantId,Number(url.searchParams.get("cardId")),url.searchParams.get("variant")||"master");if(art.url){response.writeHead(302,{location:art.url,"cache-control":"no-store"});response.end();return;}response.writeHead(200,{"content-type":art.mime,"cache-control":"public,max-age=60","x-content-type-options":"nosniff"});response.end(art.bytes);return;
      }
      if(request.method==="GET"&&url.pathname===APP_PATH&&url.searchParams.get("action")==="pack-data"){
        const ids=(url.searchParams.get("ids")||"").split(",").map(Number).slice(0,9);return json(response,200,{cards:ids.map(id=>({...controls.art.prompt(id).card,artUrl:controls.art.get(options.tenantId,id).url??`/apps/nebula-arcade?action=card-art&cardId=${id}`}))});
      }
      if(request.method==="GET"&&url.pathname==="/assets/nebula-arcade/control.js")return javascript(response,NEBULA_CONTROL_JS);
      if(request.method==="GET"&&url.pathname==="/assets/nebula-arcade/mosaic-library.js")return javascript(response,NEBULA_MOSAIC_LIBRARY_JS);
      if(request.method==="GET"&&url.pathname===APP_PATH&&( ["controls","stats","art","mosaic"].includes(url.searchParams.get("view")||"") || url.searchParams.get("view")==="game"&&["bingo","quackverse"].includes(url.searchParams.get("game")||"")))return html(response,200,renderNebulaControlPage(url.searchParams.get("view")||"game",url.searchParams.get("game")||"quackverse",url.searchParams.get("surface")==="shell"));
      if (request.method === "GET" && url.pathname === "/assets/nebula-arcade/widgets/thirdparty/three.min.js") { response.writeHead(200, { "content-type":"text/javascript; charset=utf-8", "cache-control":"public,max-age=86400", "access-control-allow-origin":"*" }); response.end(nebulaThreeJs()); return; }
      if (request.method === "GET" && url.pathname === "/assets/nebula-arcade/mosaic-overlay.js") return javascript(response, NEBULA_MOSAIC_OVERLAY_JS);
      if (request.method === "GET" && url.pathname === "/overlay/mosaic") {
        const channel = String(url.searchParams.get("channel") || options.channelId).replace(/^#/, "").trim().toLowerCase();
        if (!allowedMosaicChannels.has(channel)) throw new NebulaHostError(404, "Mosaic channel not found");
        return html(response, 200, renderNebulaMosaicOverlay(channel));
      }
      if (url.pathname === APP_PATH && url.searchParams.get("action") === "mosaic-projects" && request.method === "GET") {
        const channel = String(url.searchParams.get("channel") || options.channelId).replace(/^#/, "").trim().toLowerCase();
        if (!allowedMosaicChannels.has(channel)) throw new NebulaHostError(404, "Mosaic channel not found");
        const sharedId = String(url.searchParams.get("shared") || url.searchParams.get("selected") || "");
        const gallery = await mosaicGallery();
        const selected = sharedId ? gallery.find((item) => item.id === sharedId) : undefined;
        if (sharedId && !selected) throw new NebulaHostError(404, "This painting is no longer shared");
        const format = url.searchParams.get("format");
        if (format) {
          let template = selected?.template;
          if (!template) {
            const player = options.authenticate ? await options.authenticate(request) : { userId: "sandbox-player", username: "sandbox-player", moderator: true };
            if (!player.moderator) throw new NebulaHostError(403, "Moderator permission required");
            const artwork = findMosaicArtwork(await mosaics.get(options.tenantId, channel), String(url.searchParams.get("artworkId") || ""));
            if (artwork) template = mosaicTemplate(artwork);
          }
          if (!template) throw new NebulaHostError(404, "Painting not found");
          if (format === "json") {
            response.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "content-disposition": 'attachment; filename="nebula-mosaic.json"' });
            response.end(JSON.stringify(template)); return;
          }
          if (format === "png") {
            response.writeHead(200, { "content-type": "image/png", "cache-control": "no-store", "content-disposition": 'attachment; filename="nebula-mosaic.png"' });
            response.end(mosaicTemplatePng(template)); return;
          }
          throw new NebulaHostError(400, "Choose PNG or JSON");
        }
        let player: Awaited<ReturnType<NonNullable<typeof options.authenticate>>> | null = null;
        const publicRead = url.searchParams.get("scope") === "gallery" || Boolean(sharedId);
        if (!publicRead) player = options.authenticate ? await options.authenticate(request) : { userId: "sandbox-player", username: "sandbox-player", moderator: true };
        const canManage = player?.moderator === true;
        const ownState = canManage ? await mosaics.get(options.tenantId, channel) : undefined;
        const ownArtwork = ownState ? [ownState.current, ...ownState.saves].filter((art, index, items) => art && items.findIndex((item) => item?.id === art.id) === index) : [];
        const own = ownArtwork.map((art) => ({ id: art!.id, theme: art!.theme, status: art!.status, sharedId: gallery.find((item) => item.channel === channel && item.artworkId === art!.id)?.id || "" }));
        const publicProjects = gallery.slice(0, 100).map((item) => ({ id: item.id, channel: item.channel, theme: item.template.theme, paletteId: item.template.paletteId, publishedAt: item.publishedAt }));
        return json(response, 200, { own, gallery: publicProjects, selected: selected ? { id: selected.id, channel: selected.channel, theme: selected.template.theme, paletteId: selected.template.paletteId, publishedAt: selected.publishedAt } : null, canManage });
      }
      if (url.pathname === APP_PATH && url.searchParams.get("action") === "mosaic-projects" && request.method === "POST") {
        requireSameOrigin(request);
        const player = options.authenticate ? await options.authenticate(request) : { userId: "sandbox-player", username: "sandbox-player", moderator: true };
        if (!player.moderator) throw new NebulaHostError(403, "Moderator permission required");
        const body = await readJson(request, 100_000);
        const channel = String(body.channel || options.channelId).replace(/^#/, "").trim().toLowerCase();
        if (!allowedMosaicChannels.has(channel)) throw new NebulaHostError(404, "Mosaic channel not found");
        const sharedId = String(body.shared || "");
        const selectedShared = sharedId ? (await mosaicGallery()).find((item) => item.id === sharedId) : undefined;
        try {
          const updated = await mosaics.update(options.tenantId, channel, (state) => {
            const action = String(body.action || "");
            if (action === "resume") return resumeMosaicProject(state, String(body.artworkId || ""), body.replace === true);
            if (action === "publish" || action === "unpublish") {
              const artworkId = String(body.artworkId || selectedShared?.artworkId || "");
              return publishMosaic(state, artworkId, action === "publish");
            }
            if (action === "start" || action === "import") {
              const artwork = body.artworkId ? findMosaicArtwork(state, String(body.artworkId)) : undefined;
              const template = action === "import" ? body.template : selectedShared?.template || (artwork ? mosaicTemplate(artwork) : undefined);
              if (!template) throw new Error("Painting not found");
              return startMosaicProject(state, template, body.replace === true);
            }
            throw new Error("Choose a valid project action");
          });
          return json(response, 200, { ok: true, result: updated.result });
        } catch (error) { throw new NebulaHostError(400, error instanceof Error ? error.message : "Painting could not be updated"); }
      }
      if (request.method === "GET" && url.pathname === "/v1/nebula/mosaic/snapshot") {
        const channel = String(url.searchParams.get("channel") || options.channelId).replace(/^#/, "").trim().toLowerCase();
        if (!allowedMosaicChannels.has(channel)) throw new NebulaHostError(404, "Mosaic channel not found");
        return json(response, 200, mosaicPublicSnapshot(await mosaics.get(options.tenantId, channel)));
      }
      if (request.method === "GET" && url.pathname === "/v1/nebula/game-inputs") { const feed=await inputs.list(options.tenantId,options.channelId); return json(response,200,{inputs:feed,tabletop:await tabletop.snapshot(options.tenantId,options.channelId)}); }
      if (request.method === "GET" && url.pathname === "/assets/nebula-arcade/widget-stage.js") return javascript(response,NEBULA_WIDGET_STAGE_JS);
      if (request.method === "GET" && url.pathname.startsWith("/assets/nebula-arcade/widgets/")) { const id=url.pathname.split("/").pop()?.replace(/\.html$/,"")||""; if(![...NEBULA_IMPORTED_WIDGET_IDS,"bingo","quackverse"].includes(id))return html(response,404,"Game not found");return widgetHtml(response,applyNebulaWidgetSettings(renderNebulaGameWidget(id),id,controls.network.settings(options.tenantId,options.channelId,id))); }
      if (request.method === "GET" && url.pathname === "/overlay/arcade/pixelbattle") return html(response, 200, renderNebulaMosaicOverlay(options.channelId));
      if (request.method === "GET" && url.pathname.startsWith("/overlay/arcade/")) { const id = url.pathname.split("/").pop()||""; if(!GAME_IDS.has(id))return html(response,404,"Game not found");return html(response,200,renderNebulaArcadeStage(false,[id])); }
      if (request.method === "GET" && url.pathname === "/overlay/arcade") return html(response,200,renderNebulaArcadeStage(false));
      if (request.method === "GET" && url.pathname === "/assets/nebula-game-mix.js") return javascript(response, GAME_MIX_CLIENT_JS);
      if (request.method === "GET" && url.pathname === "/assets/nebula-arcade/gameplay-showcase.css") return stylesheet(response, NEBULA_GAMEPLAY_SHOWCASE_CSS);
      if (request.method === "GET" && url.pathname === "/v1/nebula/gameplay/showcase-manifest") return json(response, 200, buildNebulaGameplayManifest(resolvePublicOrigin(request, options.publicOrigin)));
      if (request.method === "GET" && url.pathname.startsWith("/overlay/game-hub/showcase/")) {
        const gameId = decodeURIComponent(url.pathname.slice("/overlay/game-hub/showcase/".length));
        if (!GAME_IDS.has(gameId)) return html(response, 404, "<!doctype html><meta charset=utf-8><title>Game not found</title>");
        const stats = getNebulaGameStats(await runtime.get(options.tenantId), gameId);
        const recent = await actions.list(options.tenantId, { gameIds: [gameId], limit: 20 });
        return html(response, 200, renderNebulaGameplayCapturePage({ gameId, playerCount: stats.players.length, leaderboard: stats.leaderboard.slice(0, 5), actions: recent }));
      }
      if (request.method === "GET" && url.pathname === "/v1/nebula/game-actions") return json(response, 200, { actions: await actions.list(options.tenantId, { ...(url.searchParams.get("channel") ? { channel: url.searchParams.get("channel")! } : {}), ...(url.searchParams.getAll("gameId").length ? { gameIds: url.searchParams.getAll("gameId") } : {}), ...(url.searchParams.get("after") ? { after: url.searchParams.get("after")! } : {}), ...(url.searchParams.get("limit") ? { limit: Number(url.searchParams.get("limit")) } : {}) }) });
      if (request.method === "POST" && url.pathname === "/v1/nebula/game-actions") { requireSameOrigin(request); const body=await readJson(request); if(controls.network.blocked(options.tenantId,String(body.userId||""),String(body.username||""),options.channelId)||isNebulaChannelOptedOut(policy,options.tenantId,options.channelId,typeof body.channel === "string" ? body.channel : "")) throw new NebulaHostError(403,"This channel has opted out of Nebula Arcade"); return await handleAction(response, body, options, runtime, actions, inputs, tabletop, activity); }
      if (request.method === "GET" && (url.pathname === "/v1/nebula/game-mixes" || (url.pathname === APP_PATH && url.searchParams.get("action") === "game-mixes"))) return json(response, 200, { mixes: await mixes.list(options.tenantId) });
      if (request.method === "POST" && (url.pathname === "/v1/nebula/game-mixes" || (url.pathname === APP_PATH && url.searchParams.get("action") === "game-mixes"))) {
        requireSameOrigin(request); const body = await readJson(request); const mix = await mixes.save(options.tenantId, gameMixInput(body));
        return json(response, 200, { mix, rendererUrl: `${APP_PATH}?surface=overlay&mix=${encodeURIComponent(mix.id)}` });
      }
      if (request.method === "DELETE" && (url.pathname.startsWith("/v1/nebula/game-mixes/") || (url.pathname === APP_PATH && url.searchParams.get("action") === "game-mixes"))) {
        requireSameOrigin(request); const mixId = url.pathname.startsWith("/v1/nebula/game-mixes/") ? decodeURIComponent(url.pathname.slice("/v1/nebula/game-mixes/".length)) : url.searchParams.get("mix") ?? "";
        return json(response, await mixes.delete(options.tenantId, mixId) ? 200 : 404, { deleted: mixId });
      }
      if (request.method === "GET" && url.pathname === "/v1/nebula/game-mix-state") {
        const mix = await mixes.get(options.tenantId, url.searchParams.get("mix") ?? ""); if (!mix) return json(response, 404, { error: "mix_not_found" });
        return json(response, 200, await gameMixState(options.tenantId, options.channelId, mix, runtime, actions, activity));
      }
      const directMix = request.method === "GET" && url.pathname.startsWith("/overlay/game-mix/") ? decodeURIComponent(url.pathname.slice("/overlay/game-mix/".length)) : undefined;
      const queryMix = request.method === "GET" && url.pathname === APP_PATH && url.searchParams.get("surface") === "overlay" ? url.searchParams.get("mix") ?? undefined : undefined;
      if (directMix || queryMix) { const mix = await mixes.get(options.tenantId, directMix ?? queryMix!); return mix ? html(response, 200, renderGameMix(mix, options.channelId)) : html(response, 404, "<!doctype html><meta charset=utf-8><title>Game Mix not found</title>"); }
      if (request.method === "GET" && url.pathname === APP_PATH && url.searchParams.get("view") === "overlay" && url.searchParams.get("surface") !== "overlay") return html(response, 200, canonicalOverlayEditorPage());
      if (request.method === "GET" && (url.pathname === APP_PATH || url.pathname === "/") && url.searchParams.get("surface") !== "overlay") return proxyCore(request, response, corePort, true);
      return proxyCore(request, response, corePort, false);
    } catch (error) { const unavailable=error instanceof NebulaHostError&&error.status===503||error instanceof Error&&/corrupted|integrity|unavailable/i.test(error.message);return json(response, error instanceof NebulaHostError ? error.status : error instanceof Error&&/permission|excluded|sign.in/i.test(error.message)?403:unavailable?503:400, { ready:urlReady(request)?false:undefined,error: unavailable?"unavailable":"invalid_request", message: error instanceof Error ? error.message : "unknown error" }); }
  });

  return {
    server,
    async listen() { await Promise.all([runtimeReady,actionsReady,activityReady,inputsReady]); if (mosaics instanceof AsyncNebulaMosaicRecordStore) await mosaics.initialize(); await mixes.initialize(); await core.listen(); const address = core.server.address(); if (!address || typeof address === "string") throw new Error("Nebula Arcade core host did not bind a TCP port"); corePort = address.port; await listen(server, options.port ?? 8080, options.host ?? "0.0.0.0"); },
    async close() { if (server.listening) await close(server); await controls.close(); await activity.close(); policy.close(); await mosaics.close(); await mixes.close(); await actions.close(); await runtime.close(); await inputs.close(); await tabletop.close(); await core.close(); },
  };
}

async function handleAction(response: ServerResponse, body: Record<string, unknown>, options: NebulaArcadeSandboxHostOptions, runtime: SqliteNebulaGameRuntimeStore|AsyncNebulaGameRuntimeStore, actions: SqliteNebulaGameActionStore|AsyncNebulaGameActionStore, inputs: SqliteNebulaGameInputStore|AsyncNebulaGameInputStore, tabletop: SqliteNebulaTabletopRuntime|AsyncNebulaTabletopRuntime, activity: SqliteNebulaArcadeActivityStore|AsyncNebulaArcadeActivityStore) {
  const gameId = string(body.gameId, "gameId", 80).toLowerCase(); if (!GAME_IDS.has(gameId)) throw new NebulaHostError(400, "Unknown Nebula game");
  const checked = validateNebulaGameAction(gameId, typeof body.action === "string" ? body.action : "join", array(body.args));
  const channel = string(body.channel ?? options.channelId, "channel", 80).replace(/^#/, "").toLowerCase(), username = string(body.username, "username", 120).toLowerCase(), displayName = string(body.displayName ?? body.username, "displayName", 120), userId = string(body.userId ?? username, "userId", 160);
  const canControl = body.isBroadcaster === true || body.isModerator === true || body.isAdmin === true || username === channel;
  if ((checked.action === "start" || checked.action === "stop") && !canControl) throw new NebulaHostError(403, "Only the streamer or a moderator can start or stop a game");
  const now = new Date();
  const active=resolveNebulaChannelGameIds(await runtime.get(options.tenantId),channel);
  if(!["start","stop","leave"].includes(checked.action)&&gameId!=="tag"&&!active.includes(gameId))throw new NebulaHostError(409,`${gameId} is not active in #${channel}`);
  const message:NormalizedChatMessageV1={schemaVersion:1,tenantId:options.tenantId,provider:"twitch",connectionId:"nebula-app",channelId:channel,messageId:String(body.requestId||randomUUID()),text:`spmt ${gameId} ${checked.action} ${checked.args.join(" ")}`.trim(),occurredAt:now.toISOString(),actor:{providerUserId:userId,canonicalUserId:userId,username,displayName,isBot:false,roles:canControl?["moderator"]:["member"]},mentions:[]};
  const tabletopAction=["bingo","quackverse"].includes(gameId)&&!["start","stop","leave"].includes(checked.action);
  const result=tabletopAction?await tabletop.execute(message):undefined;
  if(tabletopAction&&!await tabletop.succeeded(message))throw new NebulaHostError(400,result||"Invalid game action");
  const updated = await runtime.update(options.tenantId, (state) => {
    if (checked.action === "start" || checked.action === "stop") setNebulaChannelGameRunning(state, channel, gameId, checked.action === "start", now);
    else if (checked.action !== "status") { const active = resolveNebulaChannelGameIds(state, channel); if (gameId !== "tag" && checked.action !== "leave" && !active.includes(gameId)) throw new NebulaHostError(409, `${gameId} is not active in #${channel}`); if (checked.action === "leave") leaveNebulaGame(state, normalizeNebulaPlayerId(userId, username), gameId, now); else joinNebulaGame(state, { userId, username, displayName, gameId }, now); }
    return getNebulaGameStats(state, gameId);
  }, "default", now);
  const action = await actions.record({ tenantId: options.tenantId, channel, gameId, actorId: userId, username, displayName, action: checked.action, args: checked.args, message: String(body.message ?? "").slice(0,500), occurredAt: now.toISOString() });
  await inputs.append(message,[gameId],options.channelId);
  const actorId=`spmt:${userId}`; await activity.observe(options.tenantId,options.channelId,actorId,message.text,now.getTime());
  if(!["start","stop","status"].includes(checked.action)) await activity.membership(options.tenantId,options.channelId,actorId,gameId,checked.action!=="leave",now.getTime());
  return json(response, 200, { handled: true, action, ...(result ? {result} : {}), game: updated.result, activeGameIds: resolveNebulaChannelGameIds(updated.state, channel) });
}

async function gameMixState(tenantId: string, channelId: string, mix: NebulaGameMixV1, runtimeStore: SqliteNebulaGameRuntimeStore|AsyncNebulaGameRuntimeStore, actionStore: SqliteNebulaGameActionStore|AsyncNebulaGameActionStore, activityStore: SqliteNebulaArcadeActivityStore|AsyncNebulaArcadeActivityStore) {
  const runtime = await runtimeStore.get(tenantId), gameIds = mix.layers.filter((layer) => layer.enabled).map((layer) => layer.gameId), recent = await actionStore.list(tenantId, { channel: channelId, gameIds, limit: 100 }), newest = new Map<string, (typeof recent)[number]>();
  const runningGameIds=resolveNebulaChannelGameIds(runtime,channelId,await activityStore.configuredGames(tenantId,channelId)),runningOverlayGameIds=gameIds.filter((gameId)=>runningGameIds.includes(gameId));
  const activity=await activityStore.snapshot(tenantId,channelId,gameIds,runningGameIds);
  for (const action of recent) newest.set(action.gameId, action);
  let visibleGameIds = [...runningOverlayGameIds];
  if (mix.mode === "activity") { const current = [...recent].reverse().find((action)=>runningOverlayGameIds.includes(action.gameId)); visibleGameIds = current ? [current.gameId] : visibleGameIds.slice(0,1); }
  else if (mix.mode === "manual") visibleGameIds = mix.activeGameId&&runningOverlayGameIds.includes(mix.activeGameId) ? [mix.activeGameId] : visibleGameIds.slice(0,1);
  else if (mix.mode === "rotate" && visibleGameIds.length) visibleGameIds = [visibleGameIds[Math.floor(Date.now() / (mix.rotationSeconds * 1000)) % visibleGameIds.length]!];
  return { schemaVersion:1, mix, visibleGameIds, ...(mix.activityBox?{activity}:{}), games:Object.fromEntries(gameIds.map((gameId)=>{const stats=getNebulaGameStats(runtime,gameId),action=newest.get(gameId);return[gameId,{playerCount:activity.games.find(game=>game.id===gameId)?.players??0,leaderboard:stats.leaderboard.slice(0,5),latestAction:action??null}];})) };
}
function renderGameMix(mix: NebulaGameMixV1, channelId: string) { const layers=mix.layers.filter((layer)=>layer.enabled).map((layer)=>`<section class="game-layer style-${layer.style}" data-game="${escapeHtml(layer.gameId)}" style="left:${layer.x}%;top:${layer.y}%;width:${layer.width}%;height:${layer.height}%;opacity:${layer.opacity};z-index:${layer.zIndex}"><header><strong>${escapeHtml(gameName(layer.gameId))}</strong><span data-players>0 players</span></header><iframe title="${escapeHtml(gameName(layer.gameId))}" src="/overlay/arcade/${layer.gameId}" style="width:100%;height:calc(100% - 32px);border:0;background:transparent"></iframe></section>`).join(""); return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(mix.name)}</title><style>${MIX_CSS}${NEBULA_ACTIVITY_CSS}</style></head><body data-state="/v1/nebula/game-mix-state?mix=${encodeURIComponent(mix.id)}" data-channel="${escapeHtml(channelId)}">${layers}${mix.activityBox?NEBULA_ACTIVITY_HTML:""}<script src="/assets/nebula-game-mix.js" defer></script></body></html>`; }
function canonicalOverlayEditorPage() { return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Nebula Arcade Overlay</title><style>${MANAGE_CSS}</style></head><body><main><span>NEBULA ARCADE · GAME MIX</span><h1>Overlay editing lives in Overlay Bay</h1><p>Nebula owns the twenty game runtimes and saved Game Mix data. SpaceMountain Overlay Bay is the single visual editor for choosing games, arranging them, styling them, and issuing the final OBS/browser-source URL.</p><a href="/?view=workspace" target="_top">Manage Nebula in Overlay Bay</a></main></body></html>`; }

function proxyCore(request: IncomingMessage, response: ServerResponse, port: number, transformPage: boolean) {
  if (!port) throw new Error("Nebula Arcade core runtime is not ready"); const headers={...request.headers};delete headers.connection;
  const upstream=httpRequest({hostname:"127.0.0.1",port,path:request.url??"/",method:request.method,headers},(incoming)=>{if(!transformPage||!String(incoming.headers["content-type"]??"").includes("text/html")){response.writeHead(incoming.statusCode??502,incoming.headers);incoming.pipe(response);return;}const chunks:Buffer[]=[];incoming.on("data",(chunk:Buffer|string)=>chunks.push(Buffer.isBuffer(chunk)?chunk:Buffer.from(chunk)));incoming.on("end",()=>{let body=Buffer.concat(chunks).toString("utf8");const encoded=Buffer.from(body),out={...incoming.headers,"content-length":String(encoded.byteLength)};response.writeHead(incoming.statusCode??200,out);response.end(encoded);});});upstream.on("error",(error)=>response.headersSent?response.destroy(error):json(response,502,{error:"core_runtime_unavailable"}));request.pipe(upstream);
}
function gameMixInput(body:Record<string,unknown>){const layers=Array.isArray(body.layers)?body.layers:Array.isArray(body.gameIds)?body.gameIds.map((gameId,index)=>({gameId,zIndex:index})):[];return{id:string(body.id,"id",80).toLowerCase(),name:string(body.name??body.id,"name",100),...(typeof body.mode==="string"?{mode:body.mode as NebulaGameMixV1["mode"]}:{}),...(typeof body.rotationSeconds==="number"?{rotationSeconds:body.rotationSeconds}:{}),...(typeof body.activeGameId==="string"?{activeGameId:body.activeGameId}:{}),...(body.activityBox!==undefined?{activityBox:body.activityBox as boolean}:{}),layers:layers as any[]};}
async function readJson(request:IncomingMessage,maxBytes=MAX_BODY_BYTES){const chunks:Buffer[]=[];let total=0;for await(const chunk of request){const part=Buffer.isBuffer(chunk)?chunk:Buffer.from(chunk);total+=part.byteLength;if(total>maxBytes)throw new NebulaHostError(413,"Request body is too large");chunks.push(part);}let value:unknown;try{value=JSON.parse(Buffer.concat(chunks).toString("utf8"));}catch{throw new NebulaHostError(400,"A JSON object is required");}if(!value||typeof value!=="object"||Array.isArray(value))throw new NebulaHostError(400,"A JSON object is required");return value as Record<string,unknown>;}
function requireSameOrigin(request:IncomingMessage){const origin=request.headers.origin,host=request.headers.host;if(!origin||!host)throw new NebulaHostError(403,"A same-origin browser request is required");let parsed:URL;try{parsed=new URL(origin);}catch{throw new NebulaHostError(403,"Origin is invalid");}if(parsed.host!==host)throw new NebulaHostError(403,"Cross-origin mutation is blocked");}
function urlReady(request:IncomingMessage){try{return new URL(request.url??"/","http://nebula.green").pathname==="/health/ready";}catch{return false;}}
function resolvePublicOrigin(request:IncomingMessage,configured?:string){if(configured)return configured;const host=request.headers.host;if(!host)throw new NebulaHostError(503,"Nebula gameplay public origin is not configured");const hostname=host.replace(/^\[/,"").replace(/\](?::\d+)?$/,"").split(":")[0]??"";const loopback=["127.0.0.1","localhost","::1"].includes(hostname);const forwarded=String(request.headers["x-forwarded-proto"]??"").split(",")[0]?.trim();const protocol=loopback&&forwarded!=="https"?"http":"https";return`${protocol}://${host}`;}
function string(value:unknown,name:string,max:number){if(typeof value!=="string"||!value.trim()||value.length>max)throw new NebulaHostError(400,`${name} is invalid`);return value.trim();}function array(value:unknown){return Array.isArray(value)?value.map((item)=>String(item??"").trim()).filter(Boolean).slice(0,8):[];}function gameName(id:string){return NEBULA_ARCADE_GAMES.find((game)=>game.id===id)?.name??id;}function escapeHtml(value:string){return value.replace(/[&<>"']/g,(char)=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"})[char]??char);}
function html(response:ServerResponse,status:number,body:string){const encoded=Buffer.from(body);response.writeHead(status,{"content-type":"text/html; charset=utf-8","content-length":encoded.byteLength,"cache-control":"no-store","x-content-type-options":"nosniff"});response.end(encoded);}function javascript(response:ServerResponse,body:string){const encoded=Buffer.from(body);response.writeHead(200,{"content-type":"text/javascript; charset=utf-8","content-length":encoded.byteLength,"cache-control":"public, max-age=300","x-content-type-options":"nosniff"});response.end(encoded);}function stylesheet(response:ServerResponse,body:string){const encoded=Buffer.from(body);response.writeHead(200,{"content-type":"text/css; charset=utf-8","content-length":encoded.byteLength,"cache-control":"public, max-age=300","x-content-type-options":"nosniff"});response.end(encoded);}function json(response:ServerResponse,status:number,body:unknown){const encoded=Buffer.from(JSON.stringify(body));response.writeHead(status,{"content-type":"application/json; charset=utf-8","content-length":encoded.byteLength,"cache-control":"no-store","x-content-type-options":"nosniff"});response.end(encoded);}function listen(server:ReturnType<typeof createServer>,port:number,host:string){return new Promise<void>((done,reject)=>{server.once("error",reject);server.listen(port,host,()=>{server.off("error",reject);done();});});}function close(server:ReturnType<typeof createServer>){return new Promise<void>((done,reject)=>server.close((error)=>error?reject(error):done()));}class NebulaHostError extends Error{constructor(readonly status:number,message:string){super(message);}}

const MIX_CSS=`*{box-sizing:border-box}html,body{width:100%;height:100%;margin:0;overflow:hidden;background:transparent;color:white;font-family:Inter,system-ui,sans-serif}.game-layer{position:absolute;border:1px solid rgba(80,210,255,.52);border-radius:18px;padding:14px;background:linear-gradient(145deg,rgba(5,12,30,.88),rgba(36,11,61,.82));box-shadow:0 0 26px rgba(120,70,255,.22);overflow:hidden}.game-layer[data-game="wordchain"]{border:0;border-radius:0;padding:0;background:transparent;box-shadow:none}.game-layer[data-game="wordchain"]>header{display:none}.game-layer[data-game="wordchain"]>iframe{height:100%!important}.game-layer[hidden]{display:none}.game-layer header{display:flex;justify-content:space-between;gap:12px;align-items:center}.game-layer strong{font-size:clamp(14px,2vw,28px)}.game-layer span,.latest,li{font-size:clamp(10px,1.1vw,16px)}.latest{margin:10px 0;color:#c9f4ff}.game-layer ol{margin:0;padding-left:22px}.style-minimal ol,.style-minimal .latest{display:none}.style-compact ol li:nth-child(n+3){display:none}`;
const MANAGE_CSS=`html,body{min-height:100%;margin:0;background:#050916;color:#eef8ff;font-family:Inter,system-ui,sans-serif}body{display:grid;place-items:center;padding:24px}main{max-width:760px;padding:32px;border:1px solid #315b84;border-radius:24px;background:rgba(11,22,45,.9)}span{color:#6de8ff;font-size:12px;letter-spacing:.14em}h1{font-size:clamp(30px,6vw,56px);margin:.35em 0}p{line-height:1.65;color:#bed2e5}a{display:inline-block;margin-top:16px;padding:13px 18px;border-radius:12px;background:#6de8ff;color:#05111d;font-weight:800;text-decoration:none}`;
const GAME_MIX_CLIENT_JS=NEBULA_ACTIVITY_JS+`(()=>{'use strict';const url=document.body.dataset.state;async function tick(){try{const r=await fetch(url,{cache:'no-store'});if(!r.ok)return;const s=await r.json(),visible=new Set(s.visibleGameIds||[]);window.renderNebulaActivity?.(s.activity);document.querySelectorAll('[data-game]').forEach(node=>{const id=node.dataset.game,g=s.games&&s.games[id];node.hidden=!visible.has(id);if(!g)return;const p=node.querySelector('[data-players]');if(p)p.textContent=g.playerCount+' players';const a=node.querySelector('[data-action]');if(a)a.textContent=g.latestAction?(g.latestAction.displayName+' · '+g.latestAction.action+(g.latestAction.args.length?' '+g.latestAction.args.join(' '):'')):'Waiting for game activity…';const l=node.querySelector('[data-leader]');if(l){l.replaceChildren();for(const item of g.leaderboard||[]){const li=document.createElement('li');li.textContent=item.displayName+' · '+item.score+' pts';l.append(li);}}});}catch{}}tick();setInterval(tick,1000);})();`;

export { validateNebulaArcadeSandboxEnvironment }; export type { NebulaArcadeSandboxHostOptions };
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) { const checked=validateNebulaArcadeSandboxEnvironment(process.env);const host=createNebulaArcadeSandboxHost({...checked,port:Number(process.env.PORT??8080),host:process.env.HOST??"0.0.0.0",buildSha:process.env.BUILD_SHA??"dev",...(process.env.NEBULA_ARCADE_PIN_USER_ID?{pinUserId:process.env.NEBULA_ARCADE_PIN_USER_ID}:{}),...(process.env.NEBULA_ARCADE_PUBLIC_ORIGIN?{publicOrigin:process.env.NEBULA_ARCADE_PUBLIC_ORIGIN}:{})});await host.listen(); }

function widgetHtml(response: ServerResponse, body: string) { response.writeHead(200, { "content-type":"text/html; charset=utf-8", "cache-control":"no-store", }); response.end(body); }
