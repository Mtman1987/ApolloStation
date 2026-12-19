import { DatabaseSync } from "node:sqlite";
import type { IncomingMessage, ServerResponse } from "node:http";
import { DshLoungeStateStore } from "./lounge-state.js";
import { DshLoungeHostStore } from "./lounge-host.js";
import { SqliteDshLoungeAvatarStore } from "./lounge-avatar.js";
import type { DshLoungeAvatarManifestV1 } from "./lounge-avatar.js";
import type { DshLoungeStateV1 } from "./lounge-state.js";
import type { DshLoungeHostStateV1 } from "./lounge-host.js";
import { createAsyncJsonRecordStore } from "@spmt/async-json-store/factory";
import type { AsyncJsonRecordStore } from "@spmt/async-json-store";
import { DshLoungeProgramScheduler, DSH_LOUNGE_RECOMMENDED_RESTART_HOURS, dshLoungeBroadcastClock } from "./lounge-program.js";
import { DshLoungeMediaLanes } from "./lounge-media-lanes.js";
import { DshLoungeGames } from "./lounge-games.js";
import { DshLoungeStella } from "./lounge-stella.js";
import type { LoungeChatCommandV1, LoungeCommandResultV1 } from "./lounge-media-lanes.js";
import { DshLoungeMoneyEvents } from "./lounge-money-events.js";
import type { LoungeMoneyEventCardV1 } from "./lounge-money-events.js";
import { DshLoungePresenceService } from "./lounge-presence.js";


/**
 * Lounge decoupling (MT, 2026-12-16): the 24/7 scene shell lives on static
 * hosting (spacemountain.live/lounge-scene/, GitHub Pages) so Node folder
 * deploys never restart the Restream browser source. The shell iframes the
 * panels from Node 1 and probes state cross-origin; panels may also be
 * served/cached statically later, so the read/advance lanes answer CORS for
 * the static origins and preflight. Command/event ingress stays
 * credentialed server-side only and gets no CORS. No credentials are ever
 * allowed cross-origin (no Allow-Credentials), so echoing an allowlisted
 * origin cannot leak session data.
 */
const LOUNGE_CORS_ORIGINS = new Set([
  "https://spacemountain.live",
  "http://spacemountain.live",
  "https://www.spacemountain.live",
  "http://www.spacemountain.live",
  "https://mtman1987.github.io",
]);
const LOUNGE_CORS_PATHS = new Set([
  "/apps/discord-stream-hub/api/lounge/state",
  "/api/discord-stream-hub/lounge/state",
  "/apps/discord-stream-hub/api/lounge/media",
  "/api/discord-stream-hub/lounge/media",
  "/apps/discord-stream-hub/api/lounge/media/advance",
  "/api/discord-stream-hub/lounge/media/advance",
  "/apps/discord-stream-hub/api/lounge/stella/advance",
  "/api/discord-stream-hub/lounge/stella/advance",
]);
/** Sets CORS headers for allowlisted static origins; returns true when the
 * request was a preflight that has been fully answered. */
function handleLoungeCors(request: IncomingMessage, response: ServerResponse, url: URL): boolean {
  if (!LOUNGE_CORS_PATHS.has(url.pathname)) return false;
  const origin = String(request.headers.origin ?? "");
  if (LOUNGE_CORS_ORIGINS.has(origin)) {
    response.setHeader("access-control-allow-origin", origin);
    response.setHeader("vary", "Origin");
  }
  if (request.method !== "OPTIONS") return false;
  response.writeHead(204, {
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-allow-headers": "content-type",
    "access-control-max-age": "86400",
    "content-length": "0",
  });
  response.end();
  return true;
}
/** ?api=https://host[:port] pins panel polling/advance calls to an absolute
 * Node origin, so a statically served panel keeps working when its own
 * origin is not the node. Anything else is ignored (relative = same node). */
function loungeApiBase(url: URL): string {
  const raw = String(url.searchParams.get("api") ?? "").trim().replace(/\/+$/, "");
  return /^https:\/\/[a-z0-9.-]+(?::\d{1,5})?$/i.test(raw) ? raw : "";
}

export class DshLoungeOverlayWeb {
  private readonly db: DatabaseSync;
  private readonly lounge: DshLoungeStateStore;
  private readonly host: DshLoungeHostStore;
  private readonly avatars: SqliteDshLoungeAvatarStore;
  private readonly lanes: DshLoungeMediaLanes;
  private readonly games: DshLoungeGames;
  private readonly money: DshLoungeMoneyEvents;
  private readonly stella: DshLoungeStella;
  private readonly presence: DshLoungePresenceService;
  private readonly scheduler = new DshLoungeProgramScheduler();
  constructor(path: string, private readonly now: () => string = () => new Date().toISOString()) {
    this.db = new DatabaseSync(path, { timeout: 5_000 });
    this.db.exec("PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS dsh_lounge_broadcast(tenant_id TEXT PRIMARY KEY,started_at TEXT NOT NULL,target_hours REAL NOT NULL) STRICT;");
    this.lounge = new DshLoungeStateStore(path, now); this.host = new DshLoungeHostStore(path, now); this.avatars = new SqliteDshLoungeAvatarStore(path); this.lanes = new DshLoungeMediaLanes({ databasePath: path, now }); this.games = new DshLoungeGames({ databasePath: path, now }); this.money = new DshLoungeMoneyEvents({ databasePath: path, now, onEvent: (tenantId, card) => this.stellaReact(tenantId, card) }); this.stella = new DshLoungeStella({ databasePath: path, now }); wireStellaDelegate(this.lanes, this.games, this.stella);
    this.presence = new DshLoungePresenceService({ databasePath: path, now, ...presenceEnvOptions() });
    this.presence.start();
    this.lanes.setCommandDelegate(async (command) => { const presence = await this.presence.handleIngress(command); if (presence.handled) return presence; const hosted = this.stella.handleCommand(command); return hosted.handled ? hosted : this.games.handleCommand(command); });
  }
  close() { this.presence.close(); this.stella.close(); this.money.close(); this.games.close(); this.lanes.close(); this.avatars.close(); this.host.close(); this.lounge.close(); this.db.close(); }

  async handle(request: IncomingMessage, response: ServerResponse, url: URL): Promise<boolean> {
    if (handleLoungeCors(request, response, url)) return true;
    if (request.method === "GET" && url.pathname === "/apps/discord-stream-hub/overlay/lounge") { this.overlay(response, url); return true; }
    if (request.method === "GET" && (url.pathname === "/apps/discord-stream-hub/api/lounge/state" || url.pathname === "/api/discord-stream-hub/lounge/state")) { this.state(response, url); return true; }
    if (request.method === "GET" && (url.pathname === "/apps/discord-stream-hub/api/lounge/presence" || url.pathname === "/api/discord-stream-hub/lounge/presence")) return this.presence.handle(request, response, url);
    if (await this.stella.handleHttp(request, response, url)) return true;
    if (await this.money.handleHttp(request, response, url)) return true;
    if (await this.lanes.handleHttp(request, response, url)) return true;
    return this.games.handleHttp(request, response, url);
  }

  /** Stella reaction hook: money cards make Stella gesture + name the event. */
  private stellaReact(tenantId: string, card: LoungeMoneyEventCardV1) {
    try { this.host.gesture(tenantId, card.kind === "ad-break" ? "wave" : "jump", card.title); } catch { /* host state is best-effort */ }
    // Wave 3: Stella also says it (real events only — test cards stay silent live).
    if (!card.test) { try { this.stella.react(tenantId, moneyReactionKind(card.kind), card.actor ?? "", card.kind === "raid" && card.amount ? `${card.amount} viewers` : "", card.id); } catch { /* voice is best-effort */ } }
  }

  private state(response: ServerResponse, url: URL) {
    try {
      const tenantId = tenant(url), state = this.lounge.view(tenantId), host = this.host.view(tenantId), avatar = this.avatars.get(tenantId), broadcast = this.broadcast(tenantId), clock = dshLoungeBroadcastClock(broadcast.startedAt, this.now(), broadcast.targetHours), program = this.scheduler.select(state, this.now(), clock);
      sendJson(response, 200, { schemaVersion: 1, twitchLogin: "spacemountainlive", state, host, avatar: avatar ?? null, broadcast: clock, program, media: mediaView(this.lanes, tenantId), games: gamesView(this.games, tenantId), money: moneyView(this.money, tenantId), stella: stellaView(this.stella, tenantId), presence: presenceView(this.presence) });
    } catch (error) { sendJson(response, 400, { error: safe(error) }); }
  }

  private overlay(response: ServerResponse, url: URL) {
    let tenantId: string; try { tenantId = tenant(url); } catch (error) { response.writeHead(400, { "content-type": "text/plain; charset=utf-8" }); response.end(safe(error)); return; }
    const apiBase = loungeApiBase(url);
    const endpoint = `${apiBase}/apps/discord-stream-hub/api/lounge/state?tenant=${encodeURIComponent(tenantId)}`;
    response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", });
    response.end(renderOverlay(endpoint, loungePanel(url)).replace("/assets/overlay-bay/starfield-pingpong.mp4", `${apiBase}/assets/overlay-bay/starfield-pingpong.mp4`));
  }

  private broadcast(tenantId: string) {
    const row = this.db.prepare("SELECT started_at AS startedAt,target_hours AS targetHours FROM dsh_lounge_broadcast WHERE tenant_id=?").get(tenantId) as { startedAt: string; targetHours: number } | undefined;
    if (row) return row;
    const startedAt = this.now(), targetHours = DSH_LOUNGE_RECOMMENDED_RESTART_HOURS;
    this.db.prepare("INSERT INTO dsh_lounge_broadcast(tenant_id,started_at,target_hours) VALUES(?,?,?)").run(tenantId, startedAt, targetHours);
    return { startedAt, targetHours };
  }
}

/** Async Turso-backed read model for the Lounge overlay. */
export class AsyncDshLoungeOverlayWeb {
  private readonly records:AsyncJsonRecordStore;
  constructor(options:{databasePath?:string;mode?:"sqlite"|"turso";url?:string;authToken?:string;now?:()=>string}={}){
    this.now=options.now??(()=>new Date().toISOString());
    this.records=createAsyncJsonRecordStore({service:"discord-stream-hub",...(options.databasePath?{databasePath:options.databasePath}:{}),...(options.mode?{mode:options.mode}:{}),...(options.url?{url:options.url}:{}),...(options.authToken?{authToken:options.authToken}:{})});
    const gamesDb=options.databasePath??process.env.LOUNGE_MEDIA_LANES_DB??"/tmp/apollo-lounge-media-lanes.db";this.lanes=new DshLoungeMediaLanes({databasePath:gamesDb,now:this.now});this.games=new DshLoungeGames({databasePath:gamesDb,now:this.now});this.money=new DshLoungeMoneyEvents({databasePath:gamesDb,now:this.now,onEvent:(tenantId,card)=>{void this.stellaReact(tenantId,card).catch(()=>undefined);}});this.stella=new DshLoungeStella({databasePath:gamesDb,now:this.now});wireStellaDelegate(this.lanes,this.games,this.stella);this.presence=new DshLoungePresenceService({databasePath:gamesDb,now:this.now,writerEnabled:options.mode!=="turso",...presenceEnvOptions()});this.presence.start();this.lanes.setCommandDelegate(async(command)=>{const presence=await this.presence.handleIngress(command);if(presence.handled)return presence;const hosted=this.stella.handleCommand(command);return hosted.handled?hosted:this.games.handleCommand(command);});
  }
  private readonly lanes:DshLoungeMediaLanes;
  private readonly games:DshLoungeGames;
  private readonly money:DshLoungeMoneyEvents;
  private readonly stella:DshLoungeStella;
  private readonly presence:DshLoungePresenceService;
  private readonly now:()=>string;
  initialize(){return this.records.initialize();}
  health(){return this.records.health();}
  close(){this.presence.close();this.stella.close();this.money.close();this.games.close();this.lanes.close();return this.records.close();}
  async handle(request:IncomingMessage,response:ServerResponse,url:URL):Promise<boolean>{
    if(handleLoungeCors(request,response,url))return true;
    if(request.method==="GET"&&url.pathname==="/apps/discord-stream-hub/overlay/lounge"){this.overlay(response,url);return true;}
    if(request.method==="GET"&&(url.pathname==="/apps/discord-stream-hub/api/lounge/state"||url.pathname==="/api/discord-stream-hub/lounge/state")){await this.state(response,url);return true;}
    if(request.method==="GET"&&(url.pathname==="/apps/discord-stream-hub/api/lounge/presence"||url.pathname==="/api/discord-stream-hub/lounge/presence"))return this.presence.handle(request,response,url);
    if(await this.stella.handleHttp(request,response,url))return true;
    if(await this.money.handleHttp(request,response,url))return true;
    if(await this.lanes.handleHttp(request,response,url))return true;
    return this.games.handleHttp(request,response,url);
  }
  private async stellaReact(tenantId:string,card:LoungeMoneyEventCardV1){
    if(!card.test){try{this.stella.react(tenantId,moneyReactionKind(card.kind),card.actor??"",card.kind==="raid"&&card.amount?`${card.amount} viewers`:"",card.id);}catch{/* voice is best-effort */}}
    await this.records.transaction(async tx=>{
      const host=await tx.get<DshLoungeHostStateV1>("lounge-host",tenantId,"current")??defaultLoungeHost(tenantId,this.now());
      await tx.put("lounge-host",tenantId,"current",{...host,gesture:card.kind==="ad-break"?"wave":"jump",gestureNonce:(host.gestureNonce??0)+1,currentTopic:card.title,updatedAt:this.now()});
    });
  }
  private overlay(response:ServerResponse,url:URL){
    let tenantId:string;try{tenantId=tenant(url);}catch(error){response.writeHead(400,{"content-type":"text/plain; charset=utf-8"});response.end(safe(error));return;}
    const apiBase=loungeApiBase(url);
    const endpoint=`${apiBase}/apps/discord-stream-hub/api/lounge/state?tenant=${encodeURIComponent(tenantId)}`;
    response.writeHead(200,{"content-type":"text/html; charset=utf-8","cache-control":"no-store",});
    response.end(renderOverlay(endpoint,loungePanel(url)).replace("/assets/overlay-bay/starfield-pingpong.mp4",`${apiBase}/assets/overlay-bay/starfield-pingpong.mp4`));
  }
  private async state(response:ServerResponse,url:URL){
    try{
      const tenantId=tenant(url),state=await this.records.get<DshLoungeStateV1>("lounge-state",tenantId,"current")??defaultLoungeState(tenantId,this.now());
      const host=await this.records.get<DshLoungeHostStateV1>("lounge-host",tenantId,"current")??defaultLoungeHost(tenantId,this.now());
      const avatar=await this.records.get<DshLoungeAvatarManifestV1>("lounge-avatar",tenantId,"manifest");
      const broadcast=await this.records.transaction(async tx=>{
        await tx.put("lounge-tenants","_index",tenantId,{tenantId});
        const current=await tx.get<{startedAt:string;targetHours:number}>("lounge-broadcast",tenantId,"current");
        if(current)return current;
        const value={startedAt:this.now(),targetHours:DSH_LOUNGE_RECOMMENDED_RESTART_HOURS};
        await tx.put("lounge-broadcast",tenantId,"current",value);return value;
      });
      const clock=dshLoungeBroadcastClock(broadcast.startedAt,this.now(),broadcast.targetHours),program=this.scheduler.select(state,this.now(),clock);
      sendJson(response,200,{schemaVersion:1,twitchLogin:"spacemountainlive",state,host,avatar:avatar??null,broadcast:clock,program,media:mediaView(this.lanes,tenantId),games:gamesView(this.games,tenantId),money:moneyView(this.money,tenantId),stella:stellaView(this.stella,tenantId),presence:presenceView(this.presence)});
    }catch(error){sendJson(response,400,{error:safe(error)});}
  }
  private readonly scheduler=new DshLoungeProgramScheduler();
}
function defaultLoungeState(tenantId:string,now:string):DshLoungeStateV1{return{schemaVersion:1,tenantId,twitchLogin:"spacemountainlive",mode:"lounge",headline:"SpaceMountainLive Lounge",features:[],pileIds:[],raidReturnPending:false,updatedAt:now};}
function defaultLoungeHost(tenantId:string,now:string):DshLoungeHostStateV1{return{schemaVersion:1,tenantId,host:"stella",persistent:"idle",gestureNonce:0,speaking:false,updatedAt:now};}

/** Runtime env for presence: Discord bot + Twitch APP credentials.
 * Helix live-creator checks use an app token (client_credentials) —
 * no user OAuth; OAuth stays for chat/bot/ads only. */
function presenceEnvOptions() {
  return {
    ...(process.env.DISCORD_BOT_TOKEN ? { discordBotToken: process.env.DISCORD_BOT_TOKEN } : {}),
    ...(process.env.DISCORD_GUILD_ID ? { discordGuildId: process.env.DISCORD_GUILD_ID } : {}),
    ...(process.env.DSH_SERVICE_SECRET ? { serviceCredential: process.env.DSH_SERVICE_SECRET } : {}),
    ...(process.env.TWITCH_CLIENT_ID ? { twitchClientId: process.env.TWITCH_CLIENT_ID } : {}),
    ...(process.env.TWITCH_CLIENT_SECRET ? { twitchClientSecret: process.env.TWITCH_CLIENT_SECRET } : {}),
    ...(process.env.LOUNGE_CREATOR_LOGINS ? { creatorLogins: process.env.LOUNGE_CREATOR_LOGINS.split(/[\s,]+/).filter(Boolean) } : {}),
  };
}

/** Presence degrades to null: the overlay keeps its placeholder cards. */
function presenceView(presence: DshLoungePresenceService) {
  try { const s = presence.summary(); return { gatewayReady: s.gatewayReady, reducedIntents: s.reducedIntents, lastSyncAt: s.lastSyncAt, discordOnlineCount: s.discordOnlineCount, top5Source: s.top5Source, xpLeaderboard: s.xpLeaderboard, tag: s.tag, liveCreators: s.liveCreators, creators: s.creators, chatFeed: s.chatFeed, tagStats: s.tagStats, top5: s.top5, twitchHelix: s.twitchHelix, checkins: s.checkins }; } catch { return null; }
}

/** Media lanes degrade to null: the overlay keeps its placeholder cards. */
function mediaView(lanes: DshLoungeMediaLanes, tenantId: string) {
  try { return lanes.view(tenantId); } catch { return null; }
}

/** Games lane degrades to null the same way (Wave 2A, gap #6). */
function gamesView(games: DshLoungeGames, tenantId: string) {
  try { return games.view(tenantId); } catch { return null; }
}

function moneyReactionKind(kind: string): string {
  return kind === "gift-sub" ? "gift" : kind;
}

/** Stella host lane degrades to null: overlay stays silent/idle (Wave 3, gap #3). */
function stellaView(stella: DshLoungeStella, tenantId: string) {
  try { return stella.view(tenantId); } catch { return null; }
}

/**
 * Command delegate composition: Stella owns !say/!img/!hush/!stella(+event),
 * games own the rest. Media-lane successes feed Stella reactions in-process
 * (song/votebump/movie) so she hosts what viewers actually see change.
 */
function wireStellaDelegate(lanes: DshLoungeMediaLanes, games: DshLoungeGames, stella: DshLoungeStella) {
  lanes.setCommandDelegate(async (command: LoungeChatCommandV1) => {
    const hosted = stella.handleCommand(command);
    if (hosted.handled) return hosted;
    const played = await games.handleCommand(command);
    // Stella hosts game starts too (gap #3): react once a game/mosaic is
    // actually on screen, not on paint/status chatter (cooldown in react()).
    try {
      const active = (played.games as { activeGame?: { name?: string } } | undefined)?.activeGame;
      const text = String(command.text ?? "").trim();
      const startsGame = /^!(game|mosaic|pixelbattle)\b/i.test(text) || /^!?@?spmt\s+(?!paint\b|[a-t]\d)/i.test(text);
      if (played.handled && played.ok && active?.name && startsGame && !/\b(off|clear|none|status|help)\b/i.test(text)) {
        stella.react(command.tenantId ?? "spacemountainlive", "game", String(command.displayName ?? command.userId ?? ""), active.name);
      }
    } catch { /* reactions never break a command */ }
    return played;
  });
  lanes.setCommandObserver((command: LoungeChatCommandV1, result: LoungeCommandResultV1) => {
    if (!result.handled || !result.ok) return;
    const name = /^!([a-z]+)/i.exec(String(command.text ?? "").trim())?.[1]?.toLowerCase();
    const who = String(command.displayName ?? command.userId ?? "");
    try {
      if (name === "sr" || name === "songrequest") stella.react(command.tenantId ?? "spacemountainlive", "song", who, who);
      else if (name === "votebump" && result.state.spotlight.current) stella.react(command.tenantId ?? "spacemountainlive", "votebump", who, result.state.spotlight.current.login);
      else if (name === "bump") stella.react(command.tenantId ?? "spacemountainlive", "spotlight", who, result.state.spotlight.current?.login ?? "");
      else if (name === "wr" || name === "watchrequest") stella.react(command.tenantId ?? "spacemountainlive", "movie", who, result.state.movie.queue.at(-1)?.query ?? "");
    } catch { /* reactions never break a command */ }
  });
}

/** Money events degrade to null: overlay keeps rotating placeholder cards. */
function moneyView(money: DshLoungeMoneyEvents, tenantId: string) {
  try { return money.view(tenantId); } catch { return null; }
}

/**
 * Wave 2B presentation layer (gap #16): Stella avatar, gestures, status
 * strip, attribution marquee, BRB fallback card — all rendered by the
 * Restream browser source from lounge state; Node 1 serves this page and
 * the state JSON only (min-max).
 *
 * Avatar: when a rendered avatar manifest exists in state it wins
 * (existing plumbing). Until then the donor idle/talking clips are
 * referenced where they already live — the public streamweaver repo,
 * served by the jsDelivr CDN (video/mp4, week-long cache) — so nothing
 * heavy is copied onto the tiny nodes and Restream/CDN carry the bytes.
 * Gestures from host state (gesture + gestureNonce) play as CSS motion
 * on the avatar frame and a label in the status strip.
 */
const STELLA_DONOR_AVATAR_BASE = "https://cdn.jsdelivr.net/gh/Mtman1987/streamweaver@main/public/avatars";

// Resurrected old Lounge composite (MT screenshots 2026-12-16): OverlayBay starfield
// video + neon broadcast frame (#21e6ff, tenant-output.html), Stella bottom-left,
// right rail (now/clock, music worker panel, Space Mountain Chat/Top 5), bottom
// live-creator + ChatTag cards, Powered by spacemountain.live / Built by Mtman1987.
const LOUNGE_PANELS = new Set(["main","now","music","chat","creator0","creator1","tag","athena"]);
function loungePanel(url: URL): string { const panel = String(url.searchParams.get("panel") || "").trim().toLowerCase(); return LOUNGE_PANELS.has(panel) ? panel : ""; }
function renderOverlay(endpoint: string, panel = "") {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>SpaceMountainLive Lounge</title><style>
/* Resurrected old Lounge composite (MT screenshots 2026-12-16): starfield, neon-cyan
   frames, Stella bottom-left over stage, right rail, bottom creator + ChatTag cards.
   Layout/CSS rebuilt lean to match; Stella donor avatar videos via CDN as before. */
html,body{margin:0;width:100%;height:100%;overflow:hidden;background:#01030d;color:#fff;font-family:system-ui,-apple-system,"Segoe UI",sans-serif}
*{box-sizing:border-box}
.stage{position:relative;width:100vw;height:100vh;padding:1.6vh 1.4vw;background:radial-gradient(circle at 30% 20%,#12265c55,transparent 45%),radial-gradient(circle at 85% 80%,#2a106055,transparent 40%),linear-gradient(160deg,#02040f,#050b24 55%,#02030c)}
.stars-video{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;pointer-events:none;opacity:.9}.stars{position:absolute;inset:0;pointer-events:none;background-image:radial-gradient(#fff 1px,transparent 1.4px),radial-gradient(#bfe9ff 1px,transparent 1.4px),radial-gradient(#fff .6px,transparent 1px);background-size:110px 110px,170px 170px,64px 64px;background-position:0 0,40px 70px,15px 30px;opacity:.75}
.stage::after{content:"";position:absolute;inset:6px;z-index:7;border:2px solid #21e6ff;border-radius:20px;box-shadow:0 0 4px #fff,0 0 16px #21e6ff,0 0 36px #7557ff,inset 0 0 24px #21e6ff66;pointer-events:none}
.grid{position:relative;z-index:2;display:grid;height:100%;grid-template-columns:minmax(0,1fr) 24.5vw;grid-template-rows:minmax(0,1fr) 17.5vh;gap:1.6vh 1.2vw}
.frame{border:2px solid #21e6ff;border-radius:18px;background:linear-gradient(165deg,#3b1d8f66,#160a3db3);box-shadow:0 0 4px #fff8,0 0 18px #21e6ff88,0 0 34px #7557ff55,inset 0 0 24px #21e6ff22,0 18px 50px #000a}
.main{position:relative;overflow:hidden;background:radial-gradient(circle at 50% 38%,#4b2bb359,transparent 62%),linear-gradient(160deg,#2a106066,#0a05308c)}
.spotlight-media,.img-lane{position:absolute;inset:0;width:100%;height:100%;border:0;background:transparent}
.img-lane{object-fit:cover}
.lane-placeholder{position:absolute;inset:0;display:grid;place-items:center;text-align:center;padding:24px;color:#bfe9ff;font-size:clamp(15px,1.5vw,24px);line-height:1.45;background:radial-gradient(circle at 50% 40%,#4b2bb34d,transparent 65%),linear-gradient(160deg,#2a106059,#0a053066)}
.lane-placeholder b{display:block;font-size:1.5em;letter-spacing:.14em;color:#fff;margin-bottom:.4em;text-shadow:0 0 18px #19d7ff}
.card-info{position:absolute;z-index:3;left:0;right:0;bottom:0;padding:12px 18px 12px 12.5vw;background:linear-gradient(transparent,#02061a99 38%,#02061ab3);pointer-events:none}
.eyebrow{text-transform:uppercase;letter-spacing:.22em;color:#8fdcff;font-size:clamp(11px,1vw,17px);font-weight:800}
h1{font-size:clamp(26px,3.2vw,54px);line-height:1;margin:.12em 0;text-shadow:0 0 22px #19d7ff66}
.detail{font-size:clamp(14px,1.35vw,23px);line-height:1.3;opacity:.92;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.meta{display:flex;gap:8px;flex-wrap:wrap;margin-top:8px}
.pill{display:inline-flex;align-items:center;gap:7px;padding:5px 12px;border:1px solid #19d7ff77;border-radius:999px;background:#0a2150cc;font-size:clamp(11px,.9vw,16px);white-space:nowrap;font-weight:700}
.dot{width:.62em;height:.62em;border-radius:50%;background:#ff3b57;box-shadow:0 0 12px #ff3b57;animation:pulse 1.6s infinite}
.dot.brb{background:#ffd56a;box-shadow:0 0 12px #ffd56a}
@keyframes pulse{50%{opacity:.35}}
.maintenance{color:#ffd56a}
/* Stella bottom-left overlapping stage, as in every old screenshot */
.stella{position:absolute;z-index:5;left:.2vw;bottom:15vh;width:min(15vw,270px);height:min(42vh,460px);display:grid;place-items:end center;pointer-events:none}
.stella .frame{position:relative;width:100%;height:100%;display:grid;place-items:end center;border:0;background:none;box-shadow:none;transform-origin:50% 100%}
.stella img,.stella video{max-width:100%;max-height:100%;filter:drop-shadow(0 12px 24px #000c) drop-shadow(0 0 26px #2cc7ff88)}
.stella .name{position:absolute;left:50%;transform:translateX(-50%);bottom:-8px;padding:5px 14px;border-radius:999px;background:#071126e6;border:1px solid #19d7ff88;font-weight:900;font-size:clamp(11px,.95vw,16px);white-space:nowrap;z-index:2}
.stella.speaking .name{border-color:#2cc7ff;color:#bfe9ff;box-shadow:0 0 18px #2cc7ff88}
.gesture-wave{animation:gw 1.4s ease-in-out 2}.gesture-jump{animation:gj .7s ease-in-out 3}.gesture-waiting{animation:gwait 2.2s ease-in-out infinite}.gesture-working{animation:gwork .5s ease-in-out 6}.gesture-look-a{animation:gla 1.6s ease-in-out 2}.gesture-look-b{animation:glb 1.6s ease-in-out 2}.gesture-running-right{animation:grr 1.2s ease-in-out 2}.gesture-running-left{animation:grl 1.2s ease-in-out 2}.gesture-failed{animation:gfail .45s ease-in-out 4}.gesture-review{animation:gla 1.2s ease-in-out 2}
@keyframes gw{25%{transform:rotate(-4deg) translateY(-2%)}75%{transform:rotate(4deg)}}@keyframes gj{40%{transform:translateY(-9%)}}@keyframes gwait{50%{transform:translateY(1.5%) scale(.995)}}@keyframes gwork{50%{transform:translateY(-1.2%)}}@keyframes gla{50%{transform:rotate(-3deg) translateX(-2%)}}@keyframes glb{50%{transform:rotate(3deg) translateX(2%)}}@keyframes grr{50%{transform:translateX(6%) rotate(2deg)}}@keyframes grl{50%{transform:translateX(-6%) rotate(-2deg)}}@keyframes gfail{25%{transform:translateX(-2%)}75%{transform:translateX(2%)}}
/* Right rail */
.rail{display:grid;grid-template-rows:auto 27% minmax(0,1fr) auto;gap:1.4vh;min-height:0}
.now-pill{display:flex;align-items:center;gap:12px;padding:10px 16px}
.now-pill .who{min-width:0}
.now-pill small{display:block;letter-spacing:.18em;font-size:clamp(10px,.8vw,14px);color:#bfe9ff;font-weight:800}
.now-pill b{display:block;font-size:clamp(18px,1.9vw,34px);line-height:1.05;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.now-pill .avatar-dot{flex:0 0 auto;width:clamp(34px,3vw,54px);height:clamp(34px,3vw,54px);border-radius:50%;border:2px solid #19d7ff;display:grid;place-items:center;font-weight:900;background:radial-gradient(circle at 35% 30%,#2a6cff,#0a1c4a);box-shadow:0 0 14px #19d7ff77}
.worker-panel{position:relative;overflow:hidden;background:#000}
.music-frame{position:absolute;inset:0;width:100%;height:100%;border:0;background:#000}
.worker-panel .lane-placeholder{font-size:clamp(14px,1.3vw,22px)}
.chat-panel{display:flex;flex-direction:column;overflow:hidden;background:linear-gradient(180deg,#3b1d8f99,#071638b3 34%)}
.chat-panel h2{margin:0;padding:12px 14px 8px;text-align:center;font-size:clamp(16px,1.55vw,28px);letter-spacing:.08em;line-height:1.1;text-shadow:0 0 16px #8fdcff88}
.chat-feed{flex:1;min-height:0;overflow:hidden;margin:0 12px 12px;padding:14px;border-radius:14px;background:#02061a99;display:flex;flex-direction:column;gap:12px}
.chat-msg{font-size:clamp(13px,1.15vw,20px);line-height:1.3}
.chat-msg b{color:#c9a7ff}
.chat-msg .tag{display:inline-block;padding:1px 7px;border-radius:6px;background:#9146ff;font-size:.68em;font-weight:900;letter-spacing:.08em;vertical-align:2px;margin-left:6px}
.chat-empty{margin:auto;text-align:center;color:#dbeafe;font-size:clamp(15px,1.4vw,24px);line-height:1.35}
.chat-empty .spark{font-size:2em;color:#fff;text-shadow:0 0 22px #fff}
.top5-row{display:flex;align-items:center;gap:10px;padding:7px 4px;border-bottom:1px solid #19d7ff33;font-size:clamp(13px,1.1vw,19px)}
.top5-row .rank{flex:0 0 1.7em;height:1.7em;border-radius:50%;display:grid;place-items:center;background:#123a7d;border:1px solid #19d7ff88;font-weight:900}
.top5-row .pts{margin-left:auto;text-align:right;font-weight:900}
.top5-row .pts small{display:block;font-size:.62em;letter-spacing:.14em;color:#bfe9ff}
.footer{text-align:right;font-size:clamp(10px,.85vw,15px);letter-spacing:.14em;color:#bfe9ff;line-height:1.35}
.footer b{display:block;font-size:1.25em;letter-spacing:.02em;color:#fff;font-style:italic}
/* Bottom row */
.bottom{display:grid;grid-template-columns:1fr 1fr 1.05fr;gap:1.2vw;min-height:0}
.creator-card{display:flex;align-items:center;gap:14px;padding:12px 18px;overflow:hidden}
.creator-card .avatar-dot{flex:0 0 auto;width:clamp(52px,5.2vw,92px);height:clamp(52px,5.2vw,92px);border-radius:50%;border:2px solid #19d7ff;display:grid;place-items:center;font-size:clamp(20px,2vw,34px);font-weight:900;background:radial-gradient(circle at 35% 30%,#2a6cff,#0a1c4a);box-shadow:0 0 16px #19d7ff66}
.creator-card .avatar-dot{overflow:hidden}.creator-card .avatar-dot img{width:100%;height:100%;object-fit:cover;border-radius:50%}
.creator-card .who{min-width:0}
.creator-card .live-badge{display:inline-flex;gap:6px;align-items:center;padding:2px 10px;border-radius:8px;background:#1a0b2e;border:1px solid #ff3b5766;color:#ffd7dd;font-weight:900;font-size:clamp(11px,.95vw,16px)}
.creator-card .live-badge i{width:.55em;height:.55em;border-radius:50%;background:#ff3b57;box-shadow:0 0 10px #ff3b57}
.creator-card b{display:block;font-size:clamp(17px,1.7vw,30px);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.creator-card span.game{display:block;color:#dbeafe;font-size:clamp(13px,1.15vw,20px);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.tag-card{display:flex;flex-direction:column;justify-content:center;padding:10px 18px;background:linear-gradient(165deg,#0b5f8f99,#062b52b3)}
.tag-card .tag-name{font-size:clamp(24px,2.7vw,46px);font-weight:800;line-height:1;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.tag-stats{display:flex;gap:2.2vw;margin-top:8px}
.tag-stats div b{display:block;font-size:clamp(20px,2.2vw,38px);line-height:1}
.tag-stats div span{font-size:clamp(10px,.85vw,14px);letter-spacing:.16em;color:#bfe9ff;font-weight:800}
/* status strip + marquee kept, tucked into old frame */
.strip{position:absolute;z-index:6;top:2.2vh;left:2vw;display:flex;gap:8px;flex-wrap:wrap;max-width:60vw}
.marquee{position:absolute;z-index:6;left:0;right:0;bottom:0;height:34px;display:flex;align-items:center;background:#02061ad9;border-top:1px solid #19d7ff44;font-size:clamp(12px,1vw,17px);overflow:hidden}
.marquee .track{display:inline-flex;white-space:nowrap;will-change:transform;animation:scroll 60s linear infinite}
.marquee .track span{padding-right:4em}
@keyframes scroll{to{transform:translateX(-50%)}}
.money-banner{position:absolute;z-index:8;left:50%;top:8vh;transform:translateX(-50%);max-width:70vw;padding:16px 32px;border:2px solid #ffd56a;border-radius:20px;background:#1a1206ee;box-shadow:0 0 40px #ffd56a44;text-align:center}
.money-banner b{display:block;font-size:clamp(24px,3vw,48px);color:#ffd56a}
.money-banner span{font-size:clamp(14px,1.4vw,22px)}
.break-card,.brb-card{position:absolute;inset:0;z-index:4;display:grid;place-items:center;text-align:center;padding:32px;background:radial-gradient(circle at 50% 38%,#17305d99,transparent 62%),linear-gradient(160deg,#040715f2,#09152df2)}
.break-card b,.brb-card b{display:block;font-size:clamp(40px,5.5vw,92px);letter-spacing:.06em;line-height:1}
.break-card span,.brb-card .sub{font-size:clamp(17px,1.8vw,30px);opacity:.9;margin-top:.5em}
.brb-card .since{margin-top:1em;color:#8fdcff;letter-spacing:.18em;text-transform:uppercase;font-size:clamp(12px,1.1vw,18px)}
.hidden{display:none!important}
/* Mod !layout modes (default composite unchanged) */
body[data-layout="spotlight"] .grid{grid-template-columns:minmax(0,1fr);grid-template-rows:minmax(0,1fr)}body[data-layout="spotlight"] .rail,body[data-layout="spotlight"] .bottom{display:none}
body[data-layout="music"] .grid{grid-template-columns:minmax(0,1fr) 38vw}body[data-layout="chat"] .grid{grid-template-columns:minmax(0,1fr) 34vw}
body[data-layout="minimal"] .grid{grid-template-rows:minmax(0,1fr)}body[data-layout="minimal"] .bottom,body[data-layout="minimal"] .marquee{display:none}
/* OverlayBay panel mode: one Lounge frontend, each region is an editable
   OverlayBay widget source (?panel=main|now|music|chat|creator0|creator1|tag|athena).
   The 24/7 Channel scene composes these; direct URL keeps full composite. */
body[data-panel]:not([data-panel=""]){background:transparent}:root:has(body[data-panel]:not([data-panel=""])){background:transparent}body[data-panel]:not([data-panel=""]) .stage{padding:0;background:transparent}body[data-panel]:not([data-panel=""]) .stage::after{display:none}
body[data-panel]:not([data-panel=""]) .stars-video,body[data-panel]:not([data-panel=""]) .stars,body[data-panel]:not([data-panel=""]) .strip,body[data-panel]:not([data-panel=""]) .marquee,body[data-panel]:not([data-panel=""]) .money-banner,body[data-panel]:not([data-panel=""]) .break-card{display:none!important}
body[data-panel]:not([data-panel=""]) .grid{display:block;height:100%}
body[data-panel]:not([data-panel=""]) .main,body[data-panel]:not([data-panel=""]) .rail,body[data-panel]:not([data-panel=""]) .bottom,body[data-panel]:not([data-panel=""]) .stella{display:none!important}
body[data-panel="main"]:not([data-panel=""]) .main{display:block!important;position:absolute;inset:0}
body[data-panel="now"]:not([data-panel=""]) .rail,body[data-panel="music"]:not([data-panel=""]) .rail,body[data-panel="chat"]:not([data-panel=""]) .rail{display:block!important;position:absolute;inset:0}
body[data-panel="now"]:not([data-panel=""]) .rail>*:not(.now-pill),body[data-panel="music"]:not([data-panel=""]) .rail>*:not(.worker-panel),body[data-panel="chat"]:not([data-panel=""]) .rail>*:not(.chat-panel){display:none!important}
body[data-panel="now"]:not([data-panel=""]) .now-pill,body[data-panel="music"]:not([data-panel=""]) .worker-panel,body[data-panel="chat"]:not([data-panel=""]) .chat-panel{position:absolute;inset:0;height:100%}
body[data-panel="creator0"]:not([data-panel=""]) .bottom,body[data-panel="creator1"]:not([data-panel=""]) .bottom,body[data-panel="tag"]:not([data-panel=""]) .bottom{display:block!important;position:absolute;inset:0}
body[data-panel="creator0"]:not([data-panel=""]) .bottom>*:not(#creatorCard0),body[data-panel="creator1"]:not([data-panel=""]) .bottom>*:not(#creatorCard1),body[data-panel="tag"]:not([data-panel=""]) .bottom>*:not(.tag-card){display:none!important}
body[data-panel="creator0"]:not([data-panel=""]) #creatorCard0,body[data-panel="creator1"]:not([data-panel=""]) #creatorCard1,body[data-panel="tag"]:not([data-panel=""]) .tag-card{position:absolute;inset:0;height:100%}
body[data-panel="athena"]:not([data-panel=""]) .stella{display:grid!important;left:0;bottom:0;width:100%;height:100%}body[data-panel="athena"]:not([data-panel=""]) .stella video,body[data-panel="athena"]:not([data-panel=""]) .stella canvas,body[data-panel="athena"]:not([data-panel=""]) .stella img{height:100%;width:100%;object-fit:contain}
.stella canvas{max-width:100%;max-height:100%;filter:drop-shadow(0 12px 24px #000c) drop-shadow(0 0 26px #2cc7ff88)}
</style></head><body${panel?` data-panel="${panel}"`:""}><main class="stage"><video class="stars-video" autoplay muted loop playsinline preload="auto" src="/assets/overlay-bay/starfield-pingpong.mp4"></video><div class="stars"></div>
<div class="strip" aria-label="Lounge status"><span class="pill"><span id="liveDot" class="dot"></span><span id="liveLabel">LIVE</span></span><span id="stripHost" class="pill">STELLA · IDLE</span><span id="stripMusic" class="pill hidden"></span><span id="stripSpot" class="pill hidden"></span><span id="stripMovie" class="pill hidden"></span><span id="stripGame" class="pill hidden"></span><span id="stripMode" class="pill">LOUNGE</span></div>
<div class="grid">
<section class="main frame">
<div id="spotlightPlaceholder" class="lane-placeholder"><div><b>COMMUNITY SPOTLIGHT</b>!votebump &lt;twitch login&gt; puts a creator here · spmt &lt;game&gt; join · !say &lt;text&gt; Stella reads it · !img &lt;prompt&gt; art on screen</div></div>
<iframe id="spotlightFrame" class="spotlight-media hidden" title="Spotlight Media" allow="autoplay; fullscreen; picture-in-picture" allowfullscreen></iframe>
<iframe id="gameFrame" class="spotlight-media hidden" title="Nebula Arcade game" allow="autoplay; fullscreen; picture-in-picture" allowfullscreen></iframe>
<img id="imgLane" class="img-lane hidden" alt="Lounge generated art">
<div id="brbCard" class="brb-card hidden"><div><b>BE RIGHT BACK</b><div id="brbMessage" class="sub">The Lounge is on a quick break — Stella is holding the room.</div><div id="brbSince" class="since"></div></div></div>
<div class="card-info"><div id="eyebrow" class="eyebrow">Community online</div><h1 id="headline">SpaceMountainLive Lounge</h1><div id="detail" class="detail">Loading community systems…</div><div class="meta"><span id="mode" class="pill">LOUNGE</span><span id="audience" class="pill hidden"></span><span id="target" class="pill hidden"></span><span id="spotlightPill" class="pill hidden"></span><span id="moviePill" class="pill hidden"></span><span id="gamePill" class="pill hidden"></span><span id="imgPill" class="pill hidden"></span><span id="bitsPill" class="pill hidden"></span><span id="restart" class="pill"></span></div></div>
</section>
<aside class="rail">
<div class="now-pill frame"><div class="avatar-dot" id="nowAvatar">S</div><div class="who"><small id="nowLabel">NOW STREAMING</small><b id="nowWho">@spacemountainlive</b></div></div>
<section class="worker-panel frame" aria-label="Lounge music lane"><div id="musicPlaceholder" class="lane-placeholder"><div><b>MUSIC LANE</b>!sr &lt;YouTube link&gt;</div></div><div id="musicPlayer"></div></section>
<section class="chat-panel frame"><h2 id="railTitle">SPACE MOUNTAIN CHAT</h2><div class="chat-feed" id="chatFeed"><div class="chat-empty"><div class="spark">✦</div>Waiting for the next<br>community message…</div></div></section>
<div class="footer">POWERED BY SPACEMOUNTAIN.LIVE<b>Built by Mtman1987</b></div>
</aside>
<div class="bottom">
<div class="creator-card frame" id="creatorCard0"></div>
<div class="creator-card frame" id="creatorCard1"></div>
<div class="tag-card frame"><div class="tag-name" id="tagName">ChatTag</div><div class="tag-stats"><div><b id="tagLive">0</b><span>LIVE</span></div><div><b id="tagIt">—</b><span>IT TIME</span></div><div><b id="tagPlayers">0</b><span>PLAYERS</span></div></div></div>
</div>
<div></div>
</div>
<aside class="stella" id="stellaAside"><div id="stellaFrame" class="frame"><video id="stellaVideo" autoplay muted loop playsinline preload="auto" crossorigin="anonymous" aria-label="Athena" src="${STELLA_DONOR_AVATAR_BASE}/idle.mp4"></video><canvas id="athenaCanvas" class="hidden" aria-label="Athena"></canvas><img id="stella" class="hidden" alt="Stella"></div><div class="name">ATHENA · HOST</div></aside>
<div id="moneyBanner" class="money-banner hidden"><b id="moneyTitle"></b><span id="moneyDetail"></span></div>
<div id="breakCard" class="break-card hidden"><div><b>COMMERCIAL BREAK</b><span id="breakDetail">Back soon — ads keep the Lounge free.</span></div></div>
<div id="marquee" class="marquee"><div id="marqueeTrack" class="track"><span>Welcome to the SpaceMountain community.</span></div></div>
<audio id="speech" preload="auto"></audio></main>
<script>
const endpoint=${JSON.stringify(endpoint)},avatarBase=${JSON.stringify(STELLA_DONOR_AVATAR_BASE)};let lastAudio='',lastGesture=-1,lastAvatar='',lastMarquee='',avatarState='idle';const img=document.getElementById('stella'),video=document.getElementById('stellaVideo'),frame=document.getElementById('stellaFrame'),audio=document.getElementById('speech');
/* Athena stand-in clips are green-screen donor mp4s (no Stella GIFs yet):
   chroma-key green to alpha on canvas so she composites over the stage,
   as in MT's old screenshots. CDN sends CORS *, canvas stays untainted;
   on any failure fall back to the raw video. */
const athenaCanvas=document.getElementById('athenaCanvas'),athenaCtx=athenaCanvas.getContext('2d',{willReadFrequently:true});let chromaOk=true,chromaBusy=false,chromaLive=false,avatarMode='video',athenaWatchdog=0;
/* Athena must never be invisible: raw video is shown by default (src is in the
   HTML), the chroma canvas only replaces it after a first successful keyed
   frame, and any stall/error/paused state falls back to the raw video. In a
   Restream browser source a paused/not-ready video previously left a blank
   transparent canvas as the only visible layer. */
function showRawAthena(){chromaLive=false;athenaCanvas.classList.add('hidden');if(avatarMode==='video')video.classList.remove('hidden')}
function armAthenaWatchdog(){clearTimeout(athenaWatchdog);athenaWatchdog=setTimeout(()=>{if(avatarMode!=='video'||chromaLive)return;showRawAthena();if(video.paused)video.play().catch(()=>{})},3000)}
video.addEventListener('error',()=>{showRawAthena();armAthenaWatchdog()});
video.addEventListener('pause',()=>{if(avatarMode==='video'&&chromaLive){showRawAthena();armAthenaWatchdog()}});
armAthenaWatchdog();video.play().catch(()=>{});
function chromaTick(){requestAnimationFrame(chromaTick);if(chromaBusy||!chromaOk||avatarMode!=='video')return;if(video.readyState<2||video.paused)return;chromaBusy=true;try{const w=Math.min(540,video.videoWidth||540),h=Math.max(1,Math.round(w*(video.videoHeight||540)/(video.videoWidth||540)));if(athenaCanvas.width!==w){athenaCanvas.width=w;athenaCanvas.height=h}athenaCtx.drawImage(video,0,0,w,h);const px=athenaCtx.getImageData(0,0,w,h),d=px.data;for(let i=0;i<d.length;i+=4){const r=d[i],g=d[i+1],b=d[i+2],m=Math.max(r,b),key=g-m;if(key>24){d[i+3]=key>90?0:Math.round(255*(1-(key-24)/66));d[i+1]=m}}athenaCtx.putImageData(px,0,0);if(!chromaLive){chromaLive=true;clearTimeout(athenaWatchdog);athenaCanvas.classList.remove('hidden');video.classList.add('hidden')}}catch{chromaOk=false;showRawAthena()}chromaBusy=false}
requestAnimationFrame(chromaTick);
function text(id,value){document.getElementById(id).textContent=value||''}function pill(id,value){const el=document.getElementById(id);el.textContent=value||'';el.classList.toggle('hidden',!value)}function fmt(sec){sec=Math.max(0,sec|0);const h=Math.floor(sec/3600),m=Math.floor((sec%3600)/60);return h+'h '+String(m).padStart(2,'0')+'m'}
function pickAnimation(data){const manifest=data.avatar?.animations||{},host=data.host||{};const desired=host.gesture||host.persistent||'idle';return manifest[desired]||manifest[host.persistent]||manifest.idle||null}
function applyAvatar(data){const host=data.host||{},animation=pickAnimation(data);
 if(animation&&animation.url){avatarMode='image';if(animation.url!==lastAvatar){lastAvatar=animation.url;img.src=animation.url}img.classList.remove('hidden');video.classList.add('hidden');athenaCanvas.classList.add('hidden');chromaLive=false;if(!video.paused)video.pause()}
 else{avatarMode='video';img.classList.add('hidden');if(!chromaLive)video.classList.remove('hidden');const wanted=host.speaking||host.persistent==='talking'||data.stella?.speaking?'talking':'idle';if(wanted!==avatarState){avatarState=wanted;showRawAthena();video.src=avatarBase+'/'+wanted+'.mp4';video.play().catch(()=>{});armAthenaWatchdog()}else if(video.paused&&video.readyState>2){showRawAthena();video.play().catch(()=>{});armAthenaWatchdog()}}
 const nonce=host.gestureNonce??0;
 if(host.gesture&&nonce!==lastGesture){frame.className='frame';void frame.offsetWidth;frame.classList.add('gesture-'+host.gesture)}
 lastGesture=nonce;}
function applyStrip(data){const state=data.state||{},host=data.host||{},media=data.media||{},brb=media.presentation?.brb||{};
 text('liveLabel',brb.active?'BRB':'LIVE');document.getElementById('liveDot').classList.toggle('brb',!!brb.active);
 const hostState=brb.active?'WAITING':(data.stella?.speaking?'TALKING':host.gesture||(host.speaking?'TALKING':host.persistent||'idle')).toString().toUpperCase().replace(/-/g,' ');
 text('stripHost','STELLA · '+hostState);
 const queue=media.music?.queue?.length||0,now=media.music?.nowPlaying;
 pill('stripMusic',now?'MUSIC · '+(media.presentation?.controls?.paused?.music?'PAUSED':queue?queue+' QUEUED':'PLAYING'):'');
 pill('stripSpot',media.spotlight?.current?'SPOTLIGHT · '+media.spotlight.current.login:'');
 pill('stripMovie',media.movie?.queue?.length?'MOVIES · '+media.movie.queue.length+' QUEUED':'');
 pill('stripGame',data.games?.activeGame?'GAME · '+data.games.activeGame.name:'');
 text('stripMode',(brb.active?'BRB':state.mode||'lounge').toUpperCase().replace(/-/g,' '));
 const card=document.getElementById('brbCard');card.classList.toggle('hidden',!brb.active);
 if(brb.active){text('brbMessage',brb.message||'The Lounge is on a quick break — Stella is holding the room.');
  const since=brb.since?Math.max(0,(Date.now()-Date.parse(brb.since))/1000):0;
  text('brbSince','Back soon'+(brb.by?' · called by '+brb.by:'')+(since>5?' · away '+fmt(since):''));}}
function marqueeItems(data){const state=data.state||{},host=data.host||{},media=data.media||{},items=[];
 if(data.stella?.current?.text)items.push('STELLA — '+data.stella.current.text);else if(host.currentSpeech)items.push('STELLA — '+host.currentSpeech);
 const now=media.music?.nowPlaying;if(now)items.push('NOW PLAYING — youtube.com/watch?v='+now.videoId+' · requested by '+now.requestedByName);
 for(const song of media.music?.queue||[])items.push('UP NEXT — youtube.com/watch?v='+song.videoId+' · requested by '+song.requestedByName);
 if(media.spotlight?.current)items.push('SPOTLIGHT — twitch.tv/'+media.spotlight.current.login+' · via '+media.spotlight.current.via);
 for(const movie of media.movie?.queue||[])items.push('MOVIE QUEUE — “'+movie.query+'” · requested by '+movie.requestedByName);
 for(const feature of state.features||[])if(feature.title)items.push(feature.title+(feature.detail?' — '+feature.detail:''));
 if(data.games?.activeGame)items.push('NOW PLAYING — '+data.games.activeGame.name+' · type spmt '+data.games.activeGame.id+' to join');
 if(state.announcedTarget)items.push('NEXT RAID — '+state.announcedTarget);
 items.push('COMMANDS — !sr <YouTube link> · !votebump <twitch login> · !say <text> · !img <prompt> · !commands');
 items.push('Thanks to our community, our partners, and viewers like you for helping make SpaceMountain.live possible.');
 items.push('POWERED BY — DiscordStreamHub · HearMeOut · StreamWeaver · Nebula Arcade · OverlayBay · spacemountain.live');
 return items;}
function applyMarquee(data){const joined=marqueeItems(data).join('   ✦   ');if(joined===lastMarquee)return;lastMarquee=joined;
 const track=document.getElementById('marqueeTrack');track.textContent='';
 const first=document.createElement('span');first.textContent=joined;track.appendChild(first);
 const second=document.createElement('span');second.textContent=joined;second.setAttribute('aria-hidden','true');track.appendChild(second);
 const seconds=Math.max(30,Math.min(180,joined.length/7));track.style.animationDuration=seconds+'s';}
let lastSpotlight='',lastGameUrl='',lastMusicId='',ytPlayer=null,ytReady=false,currentMusicItem=null,currentControls=null,lastSpotMuted=null,lastMusicPaused=null;
function applyMedia(media){try{
 const controls=media?.presentation?.controls||null;currentControls=controls;
 if(controls&&/^(default|spotlight|music|chat|minimal)$/.test(controls.layout||''))document.body.dataset.layout=controls.layout;
 const spotPaused=!!controls?.paused?.spotlight,musicPaused=!!controls?.paused?.music;
 const spot=media?.spotlight?.current||null,frameEl=document.getElementById('spotlightFrame'),ph=document.getElementById('spotlightPlaceholder');
 const login=!spotPaused&&spot&&/^[a-z0-9_]{1,25}$/.test(spot.login)?spot.login:'';
 const spotMuted=(controls?.volume?.spotlight??80)<=0;
 if(login!==lastSpotlight||(login&&spotMuted!==lastSpotMuted)){lastSpotlight=login;lastSpotMuted=spotMuted;
  if(login){const parents=[...new Set([location.hostname,'spacemountain.live','www.spacemountain.live','apollo-node-1.hostless.app'])].map(h=>'parent='+encodeURIComponent(h)).join('&');
   frameEl.src='https://player.twitch.tv/?channel='+encodeURIComponent(login)+'&'+parents+'&autoplay=true&muted='+spotMuted;frameEl.classList.remove('hidden');ph.classList.add('hidden')}
  else{frameEl.removeAttribute('src');frameEl.classList.add('hidden');ph.classList.remove('hidden')}}
 pill('spotlightPill',login?'SPOTLIGHT: '+login:'');
 const movie=media?.movie?.queue?.[0]||null;
 pill('moviePill',movie?'MOVIE QUEUE: '+movie.query+(media.movie.playbackEnabled?'':' (gated)'):'');
 const song=media?.music?.nowPlaying||null;currentMusicItem=song;
 const mph=document.getElementById('musicPlaceholder');
 if(ytReady&&ytPlayer&&ytPlayer.setVolume)try{ytPlayer.setVolume(controls?.volume?.music??80)}catch{}
 if(!song){if(lastMusicId){lastMusicId='';if(ytPlayer&&ytPlayer.stopVideo)ytPlayer.stopVideo()}mph.classList.remove('hidden');return}
 mph.classList.add('hidden');
 if(song.id!==lastMusicId){lastMusicId=song.id;lastMusicPaused=musicPaused;
  if(ytReady&&ytPlayer&&ytPlayer.loadVideoById){if(musicPaused&&ytPlayer.cueVideoById)ytPlayer.cueVideoById(song.videoId);else ytPlayer.loadVideoById(song.videoId)}
  else if(!musicPaused){const wanted=song;setTimeout(function(){if(!ytReady&&currentMusicItem&&currentMusicItem.id===wanted.id&&!currentControls?.paused?.music){const holder=document.getElementById('musicPlayer');if(holder)holder.innerHTML='<iframe class="music-frame" title="Lounge music" allow="autoplay; fullscreen; picture-in-picture" allowfullscreen src="https://www.youtube-nocookie.com/embed/'+encodeURIComponent(wanted.videoId)+'?autoplay=1&rel=0"></iframe>'}},4000)}}
 else if(musicPaused!==lastMusicPaused){lastMusicPaused=musicPaused;
  if(ytReady&&ytPlayer){try{if(musicPaused)ytPlayer.pauseVideo();else ytPlayer.playVideo()}catch{}}
  else if(musicPaused){const holder=document.getElementById('musicPlayer');if(holder)holder.innerHTML='';lastMusicId=''}}
}catch{}}
let gameReady=false,gameRetryAt=0;
window.addEventListener('message',function(ev){if(ev.data&&ev.data.type==='nebula-mosaic-ready'){gameReady=true;const f=document.getElementById('gameFrame'),ph=document.getElementById('spotlightPlaceholder');f.classList.remove('hidden');ph.classList.add('hidden')}});
function applyGames(games,media){try{const active=games?.activeGame||null;const spot=media?.spotlight?.current||null;const frameEl=document.getElementById('gameFrame'),ph=document.getElementById('spotlightPlaceholder');
 pill('gamePill',active?'GAME: '+active.name+' · spmt '+active.id+' join':'');
 const url=active&&!spot&&/^https:\\/\\//.test(active.embedUrl||'')?active.embedUrl:'';
 const needsHandshake=/\\/mosaic(?:\\?|$)/.test(url);
 if(url!==lastGameUrl){lastGameUrl=url;gameReady=false;gameRetryAt=Date.now()+30000;
  if(url){frameEl.src=url;if(needsHandshake){frameEl.classList.add('hidden');ph.classList.remove('hidden')}else{frameEl.classList.remove('hidden');ph.classList.add('hidden')}}
  else{frameEl.removeAttribute('src');frameEl.classList.add('hidden');if(!spot)ph.classList.remove('hidden')}}
 else if(url&&needsHandshake&&!gameReady&&Date.now()>gameRetryAt){gameRetryAt=Date.now()+30000;frameEl.src=url}
}catch{}}
function applyMoney(money){try{
 const card=money?.current||null,banner=document.getElementById('moneyBanner'),brk=document.getElementById('breakCard');
 const onBreak=!!money?.break?.active;
 brk.classList.toggle('hidden',!onBreak);
 if(onBreak)text('breakDetail',(money.break.test?'Test break card — no live ad. ':'')+'Back at '+new Date(money.break.endsAt).toLocaleTimeString([],{hour:'numeric',minute:'2-digit'})+' — ads keep the Lounge free.');
 if(card&&card.kind!=='ad-break'){text('moneyTitle',card.title);text('moneyDetail',card.detail||'');banner.classList.remove('hidden')}else banner.classList.add('hidden');
 const top=money?.bitsLeaderboard?.[0];pill('bitsPill',top?'TOP CHEER: '+top.actor+' '+top.bits+' bits':'');
}catch{}}
window.onYouTubeIframeAPIReady=function(){try{ytPlayer=new YT.Player('musicPlayer',{width:'100%',height:'100%',playerVars:{autoplay:1,rel:0},events:{onReady:function(){ytReady=true;const holder=document.getElementById('musicPlayer');if(holder)holder.classList.add('music-frame');if(currentMusicItem){lastMusicId='';applyMedia({music:{nowPlaying:currentMusicItem}})}},onStateChange:function(event){if(event.data===0&&currentMusicItem){fetch(endpoint.replace('/state','/media/advance'),{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({tenant:new URLSearchParams(location.search).get('tenant')||'spacemountainlive',itemId:currentMusicItem.id})}).catch(()=>{})}}}})}catch{}};
(function(){const tag=document.createElement('script');tag.src='https://www.youtube.com/iframe_api';document.head.appendChild(tag)})();
let lastSpeechId='',speechAckTimer=null,lastImgUrl='';
function ackSpeech(id){fetch(endpoint.replace('/state','/stella/advance'),{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({tenant:new URLSearchParams(location.search).get('tenant')||'spacemountainlive',itemId:id})}).catch(()=>{})}
function applyStella(stella){try{
 const aside=document.getElementById('stellaAside'),current=stella&&!stella.muted?stella.current:null;
 aside.classList.toggle('speaking',!!current);
 document.querySelector('.stella .name').textContent=current?'ATHENA · SPEAKING':'ATHENA · HOST';
 if(current&&current.id!==lastSpeechId){lastSpeechId=current.id;
  const est=Math.min(30000,Math.max(2500,current.estMs||4000));
  clearTimeout(speechAckTimer);
  speechAckTimer=setTimeout(function(){ackSpeech(current.id)},est+5000);
  try{
   if('speechSynthesis' in window){window.speechSynthesis.cancel();
    const utter=new SpeechSynthesisUtterance(current.text);
    utter.volume=currentControls?.volume?.stella!=null?currentControls.volume.stella/100:((stella.tts&&stella.tts.volume)||0.55);utter.rate=(stella.tts&&stella.tts.rate)||1.02;utter.pitch=1.05;
    const voices=window.speechSynthesis.getVoices()||[];
    const voice=voices.find(function(v){return /^en/i.test(v.lang)&&/female|zira|samantha|aria|jenny|google us english/i.test(v.name)})||voices.find(function(v){return /^en/i.test(v.lang)});
    if(voice)utter.voice=voice;
    utter.onend=function(){clearTimeout(speechAckTimer);ackSpeech(current.id)};
    utter.onerror=function(){clearTimeout(speechAckTimer);speechAckTimer=setTimeout(function(){ackSpeech(current.id)},Math.min(est,8000))};
    window.speechSynthesis.speak(utter);
   }else{speechAckTimer=setTimeout(function(){ackSpeech(current.id)},est)}
  }catch{speechAckTimer=setTimeout(function(){ackSpeech(current.id)},est)}
 }
 if(!current&&lastSpeechId){lastSpeechId='';clearTimeout(speechAckTimer);try{if('speechSynthesis' in window)window.speechSynthesis.cancel()}catch{}}
 const image=stella&&stella.image&&/^https:\\/\\/image\\.pollinations\\.ai\\//.test(stella.image.url||'')?stella.image:null;
 const showImg=image&&!lastSpotlight&&!lastGameUrl?image.url:'';
 const imgEl=document.getElementById('imgLane'),ph=document.getElementById('spotlightPlaceholder');
 if(showImg!==lastImgUrl){lastImgUrl=showImg;
  if(showImg){imgEl.src=showImg;imgEl.classList.remove('hidden');ph.classList.add('hidden')}
  else{imgEl.removeAttribute('src');imgEl.classList.add('hidden');if(!lastSpotlight&&!lastGameUrl)ph.classList.remove('hidden')}}
 pill('imgPill',image?'ART: '+image.prompt+' ('+image.by+')':'');
}catch{}}
let tickOk=false;async function tick(){try{const response=await fetch(endpoint,{cache:'no-store'});if(!response.ok)throw Error('state '+response.status);const data=await response.json();tickOk=true;const program=data.program||{},feature=program.feature||{},state=data.state||{},host=data.host||{},clock=data.broadcast||{};text('eyebrow',(program.priority||'normal').replace('-',' ')+' · '+(feature.kind||program.slot?.kind||'community'));text('headline',program.headline||state.headline||'SpaceMountainLive Lounge');text('detail',feature.detail||feature.title||host.currentTopic||'Stella is watching community systems and hanging out with chat.');text('mode',(state.mode||'lounge').toUpperCase());pill('audience',state.physicalAudienceHolder?'PILE HERE: '+state.physicalAudienceHolder:'');pill('target',state.announcedTarget?'NEXT: '+state.announcedTarget:'');const restart=document.getElementById('restart');restart.textContent=clock.due?'RESTART DUE':'Maintenance in '+fmt(clock.secondsRemaining||0);restart.classList.toggle('maintenance',!!clock.warning);applyStrip(data);applyRail(data);applyMarquee(data);applyMedia(data.media);applyMoney(data.money);applyGames(data.games,data.media);applyStella(data.stella);applyAvatar(data);if(host.speechAudioUrl&&host.speechAudioUrl!==lastAudio){lastAudio=host.speechAudioUrl;audio.src=lastAudio;audio.play().catch(()=>{})}}catch{ if(!tickOk)text('detail','Community systems are reconnecting. Stella will be right back.');}finally{setTimeout(tick,2000)}}tick();

let lastRail='';
function esc(s){return String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))}
function applyRail(data){try{
 const media=data.media||{},presence=data.presence||{},games=data.games||{},state=data.state||{};
 const spot=media.spotlight?.current,movie=media.movie?.queue?.[0],song=media.music?.nowPlaying;
 const nowLabel=document.getElementById('nowLabel'),nowWho=document.getElementById('nowWho'),nowAvatar=document.getElementById('nowAvatar');
 if(spot){nowLabel.textContent='NOW STREAMING';nowWho.textContent='@'+spot.login;nowAvatar.textContent=spot.login[0].toUpperCase()}
 else if(movie){nowLabel.textContent='NOW WATCHING';nowWho.textContent=movie.query;nowAvatar.textContent='▶'}
 else if(games.activeGame){nowLabel.textContent='NOW PLAYING';nowWho.textContent=games.activeGame.name;nowAvatar.textContent='✦'}
 else{const d=new Date();nowLabel.textContent='STATION TIME';nowWho.textContent=d.toLocaleTimeString([],{hour:'numeric',minute:'2-digit'})+' · UTC '+d.toISOString().slice(11,16);nowAvatar.textContent='◷'}
 const creators=presence.creators||presence.liveCreators||[];
 for(let i=0;i<2;i++){const el=document.getElementById('creatorCard'+i),c=creators[i];
  if(c){el.innerHTML='<div class="avatar-dot">'+(c.avatarUrl&&/^https:\/\//.test(c.avatarUrl)?'<img src="'+esc(c.avatarUrl)+'" alt="">':esc((c.displayName||c.twitchLogin||'?')[0].toUpperCase()))+'</div><div class="who"><span class="live-badge"><i></i>LIVE '+(c.viewerCount??'')+'</span><b>'+esc(c.displayName||c.twitchLogin)+'</b><span class="game">'+esc(c.gameName||c.title||'Live now')+'</span></div>'}
  else{const f=(state.features||[])[i];el.innerHTML='<div class="avatar-dot">✦</div><div class="who"><span class="live-badge"><i></i>LOUNGE</span><b>'+esc(f?f.title:'Community')+'</b><span class="game">'+esc(f?(f.detail||''):((presence.discordOnlineCount||0)+' Mountaineers online'))+'</span></div>'}}
 const tag=presence.tagStats||{};
 document.getElementById('tagName').textContent=tag.itName?tag.itName+' is IT':'ChatTag';
 document.getElementById('tagLive').textContent=tag.live??creators.length;
 document.getElementById('tagIt').textContent=(tag.itMinutes??null)!==null?tag.itMinutes+'m':'—';
 document.getElementById('tagPlayers').textContent=tag.players??presence.discordOnlineCount??0;
 const bits=data.money?.bitsLeaderboard||[];
 const msgs=[];
 for(const m of (presence.chatFeed||[]).slice(-6))msgs.push({who:m.displayName,tag:(m.source||'chat').toUpperCase(),text:m.text});
 if(data.stella?.current?.text)msgs.push({who:'stellabot87',tag:'STELLA',text:data.stella.current.text});
 for(const a of (games.recentActions||[]).slice(-3))msgs.push({who:a.displayName,tag:'GAME',text:a.command+(a.args?.length?' '+a.args.join(' '):'')});
 if(!(presence.chatFeed||[]).length){for(const f of (state.features||[]).slice(0,4))msgs.push({who:f.title,tag:'',text:f.detail||''});
 for(const c of (presence.checkins||[]).slice(-2))msgs.push({who:c.displayName,tag:'CHECK-IN',text:'checked in · '+c.group});}
 const topLive=presence.top5||[];const rotate=Math.floor(Date.now()/20000)%2;
 const key=JSON.stringify([bits,msgs,topLive,rotate]);
 if(key===lastRail)return;lastRail=key;
 const title=document.getElementById('railTitle'),feed=document.getElementById('chatFeed');
 const showTop=topLive.length&&(!msgs.length||rotate===1);
 if(bits.length&&rotate===0){title.textContent='SPACE MOUNTAIN TOP 5';
  feed.innerHTML=bits.slice(0,5).map((r,i)=>'<div class="top5-row"><span class="rank">'+(i+1)+'</span><b>'+esc(r.actor)+'</b><span class="pts">'+esc(r.bits)+'<small>BITS</small></span></div>').join('')}
 else if(showTop){const xp=topLive[0]?.source==='spmt-xp';title.textContent=xp?'SPACE MOUNTAIN TOP 5':'TOP LIVE CREATORS';
  feed.innerHTML=topLive.slice(0,5).map((r,i)=>'<div class="top5-row"><span class="rank">'+(r.rank||i+1)+'</span><b>'+esc(r.displayName||r.twitchLogin)+'</b><span class="pts">'+esc(xp?(r.points??0):(r.viewerCount??0))+'<small>'+(xp?'XP':'VIEWERS')+'</small></span></div>').join('')}
 else if(msgs.length){title.textContent='SPACE MOUNTAIN CHAT';
  feed.innerHTML=msgs.slice(-6).map(m=>'<div class="chat-msg"><b>'+esc(m.who)+'</b>'+(m.tag?'<span class="tag">'+esc(m.tag)+'</span>':'')+'<br>'+esc(m.text)+'</div>').join('')}
 else{title.textContent='SPACE MOUNTAIN CHAT';
  feed.innerHTML='<div class="chat-empty"><div class="spark">✦</div>Waiting for the next<br>community message…</div>'}
}catch{}}

</script></body></html>`;
}
function tenant(url: URL) { const value = String(url.searchParams.get("tenant") ?? "").trim(); if (!/^[A-Za-z0-9._:@/-]{1,200}$/.test(value)) throw new Error("A valid tenant query parameter is required"); return value; }
function sendJson(response: ServerResponse, status: number, body: unknown) { const bytes = Buffer.from(JSON.stringify(body)); response.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": bytes.length, "cache-control": "no-store", "x-content-type-options": "nosniff" }); response.end(bytes); }
function safe(value: unknown) { return (value instanceof Error ? value.message : String(value)).replace(/(?:authorization|token|secret|password)\s*[:=]?\s*\S+/gi, "$1=[redacted]").slice(0, 300); }