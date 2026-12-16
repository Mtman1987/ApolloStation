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
    this.presence = new DshLoungePresenceService({ databasePath: path, now, ...(process.env.DISCORD_BOT_TOKEN ? { discordBotToken: process.env.DISCORD_BOT_TOKEN } : {}), ...(process.env.DISCORD_GUILD_ID ? { discordGuildId: process.env.DISCORD_GUILD_ID } : {}), ...(process.env.DSH_SERVICE_SECRET ? { serviceCredential: process.env.DSH_SERVICE_SECRET } : {}) });
    this.presence.start();
    this.lanes.setCommandDelegate(async (command) => { const presence = await this.presence.handleIngress(command); if (presence.handled) return presence; const hosted = this.stella.handleCommand(command); return hosted.handled ? hosted : this.games.handleCommand(command); });
  }
  close() { this.presence.close(); this.stella.close(); this.money.close(); this.games.close(); this.lanes.close(); this.avatars.close(); this.host.close(); this.lounge.close(); this.db.close(); }

  async handle(request: IncomingMessage, response: ServerResponse, url: URL): Promise<boolean> {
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
    const endpoint = `/apps/discord-stream-hub/api/lounge/state?tenant=${encodeURIComponent(tenantId)}`;
    response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", });
    response.end(renderOverlay(endpoint));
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
    const gamesDb=options.databasePath??process.env.LOUNGE_MEDIA_LANES_DB??"/tmp/apollo-lounge-media-lanes.db";this.lanes=new DshLoungeMediaLanes({databasePath:gamesDb,now:this.now});this.games=new DshLoungeGames({databasePath:gamesDb,now:this.now});this.money=new DshLoungeMoneyEvents({databasePath:gamesDb,now:this.now,onEvent:(tenantId,card)=>{void this.stellaReact(tenantId,card).catch(()=>undefined);}});this.stella=new DshLoungeStella({databasePath:gamesDb,now:this.now});wireStellaDelegate(this.lanes,this.games,this.stella);this.presence=new DshLoungePresenceService({databasePath:gamesDb,now:this.now,writerEnabled:options.mode!=="turso",...(process.env.DISCORD_BOT_TOKEN?{discordBotToken:process.env.DISCORD_BOT_TOKEN}:{}),...(process.env.DISCORD_GUILD_ID?{discordGuildId:process.env.DISCORD_GUILD_ID}:{}),...(process.env.DSH_SERVICE_SECRET?{serviceCredential:process.env.DSH_SERVICE_SECRET}:{})});this.presence.start();this.lanes.setCommandDelegate(async(command)=>{const presence=await this.presence.handleIngress(command);if(presence.handled)return presence;const hosted=this.stella.handleCommand(command);return hosted.handled?hosted:this.games.handleCommand(command);});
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
    const endpoint=`/apps/discord-stream-hub/api/lounge/state?tenant=${encodeURIComponent(tenantId)}`;
    response.writeHead(200,{"content-type":"text/html; charset=utf-8","cache-control":"no-store",});
    response.end(renderOverlay(endpoint));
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

/** Presence degrades to null: the overlay keeps its placeholder cards. */
function presenceView(presence: DshLoungePresenceService) {
  try { const s = presence.summary(); return { gatewayReady: s.gatewayReady, reducedIntents: s.reducedIntents, lastSyncAt: s.lastSyncAt, discordOnline: s.discordOnline, discordOnlineCount: s.discordOnlineCount, liveCreators: s.liveCreators, checkins: s.checkins }; } catch { return null; }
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
    return games.handleCommand(command);
  });
  lanes.setCommandObserver((command: LoungeChatCommandV1, result: LoungeCommandResultV1) => {
    if (!result.handled || !result.ok) return;
    const name = /^!([a-z]+)/i.exec(String(command.text ?? "").trim())?.[1]?.toLowerCase();
    const who = String(command.displayName ?? command.userId ?? "");
    try {
      if (name === "sr" || name === "songrequest") stella.react(command.tenantId ?? "spacemountainlive", "song", who, who);
      else if (name === "votebump") stella.react(command.tenantId ?? "spacemountainlive", "votebump", who, result.state.spotlight.current?.login ?? "");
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

function renderOverlay(endpoint: string) {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>SpaceMountainLive Lounge</title><style>
html,body{margin:0;width:100%;height:100%;overflow:hidden;background:#030713;color:white;font-family:system-ui,-apple-system,Segoe UI,sans-serif}*{box-sizing:border-box}.stage{position:relative;width:100vw;height:100vh;background:radial-gradient(circle at 65% 35%,#17305d66,transparent 40%),linear-gradient(145deg,#040715,#09152d 55%,#050918)}.stars{position:absolute;inset:0;opacity:.25;background-image:radial-gradient(#fff 1px,transparent 1px);background-size:52px 52px}.brand{position:absolute;left:4vw;top:3.2vh;font-weight:900;letter-spacing:.14em;font-size:clamp(18px,2vw,34px);z-index:5}.brand small{display:block;font-size:.42em;letter-spacing:.3em;opacity:.7;margin-top:.5em}.strip{position:absolute;top:3.2vh;right:3vw;z-index:6;display:flex;gap:10px;flex-wrap:wrap;justify-content:flex-end;max-width:62vw}.strip .pill{display:inline-flex;align-items:center;gap:8px}.dot{width:.62em;height:.62em;border-radius:50%;background:#ff3b57;box-shadow:0 0 12px #ff3b57;animation:pulse 1.6s infinite}.dot.brb{background:#ffd56a;box-shadow:0 0 12px #ffd56a}@keyframes pulse{50%{opacity:.35}}.card{position:absolute;left:5vw;top:16vh;width:min(64vw,1100px);height:min(58vh,720px);min-height:45vh;padding:0;overflow:hidden;border:1px solid #8fdcff44;border-radius:32px;background:#000;box-shadow:0 25px 80px #0009,0 0 55px #39b8ff18}.spotlight-media{position:absolute;inset:0;width:100%;height:100%;border:0;background:#000}.hmo-card{position:absolute;right:3vw;top:12vh;width:min(24vw,440px);height:min(24vh,270px);min-width:260px;min-height:150px;overflow:hidden;border:1px solid #8fdcff44;border-radius:20px;background:#000;box-shadow:0 18px 50px #0008,0 0 35px #39b8ff14}.hmo-media{display:block;width:100%;height:100%;border:0;background:#000}.card-info{position:absolute;z-index:2;left:0;right:0;bottom:0;padding:clamp(18px,2.6vw,38px);background:linear-gradient(transparent,#030713e8 35%,#030713f7);pointer-events:none}.eyebrow{text-transform:uppercase;letter-spacing:.2em;color:#8fdcff;font-size:clamp(13px,1.3vw,22px)}h1{font-size:clamp(38px,5.8vw,92px);line-height:.98;margin:.18em 0}.detail{font-size:clamp(18px,2vw,34px);line-height:1.35;opacity:.86;max-width:92%}.meta{display:flex;gap:14px;flex-wrap:wrap;margin-top:28px}.pill{padding:9px 14px;border:1px solid #8fdcff44;border-radius:999px;background:#0e2449aa;font-size:clamp(12px,1vw,17px);white-space:nowrap}.stella{position:absolute;right:3vw;bottom:7vh;width:min(27vw,430px);height:min(52vh,590px);display:grid;place-items:end center;z-index:4}.stella .frame{position:relative;width:100%;height:100%;display:grid;place-items:end center;transform-origin:50% 100%}.stella img,.stella video{max-width:100%;max-height:100%;border-radius:24px;filter:drop-shadow(0 15px 28px #000b) drop-shadow(0 0 22px #2cc7ff55)}.stella .name{position:absolute;right:0;bottom:0;padding:8px 16px;border-radius:999px;background:#071126dd;border:1px solid #8fdcff55;font-weight:800;z-index:2}.gesture-wave{animation:gw 1.4s ease-in-out 2}.gesture-jump{animation:gj .7s ease-in-out 3}.gesture-waiting{animation:gwait 2.2s ease-in-out infinite}.gesture-working{animation:gwork .5s ease-in-out 6}.gesture-look-a{animation:gla 1.6s ease-in-out 2}.gesture-look-b{animation:glb 1.6s ease-in-out 2}.gesture-running-right{animation:grr 1.2s ease-in-out 2}.gesture-running-left{animation:grl 1.2s ease-in-out 2}.gesture-failed{animation:gfail .45s ease-in-out 4}.gesture-review{animation:gla 1.2s ease-in-out 2}@keyframes gw{25%{transform:rotate(-4deg) translateY(-2%)}75%{transform:rotate(4deg)}}@keyframes gj{40%{transform:translateY(-9%)}}@keyframes gwait{50%{transform:translateY(1.5%) scale(.995)}}@keyframes gwork{50%{transform:translateY(-1.2%)}}@keyframes gla{50%{transform:rotate(-3deg) translateX(-2%)}}@keyframes glb{50%{transform:rotate(3deg) translateX(2%)}}@keyframes grr{50%{transform:translateX(6%) rotate(2deg)}}@keyframes grl{50%{transform:translateX(-6%) rotate(-2deg)}}@keyframes gfail{25%{transform:translateX(-2%)}75%{transform:translateX(2%)}}.brb-card{position:absolute;inset:0;z-index:3;display:grid;place-items:center;text-align:center;padding:32px;background:radial-gradient(circle at 50% 38%,#17305d88,transparent 62%),linear-gradient(160deg,#040715f2,#09152df2)}.brb-card b{display:block;font-size:clamp(44px,6.5vw,104px);letter-spacing:.06em;line-height:1}.brb-card .sub{font-size:clamp(18px,2vw,32px);opacity:.88;margin-top:.6em;max-width:80%}.brb-card .since{margin-top:1em;color:#8fdcff;letter-spacing:.18em;text-transform:uppercase;font-size:clamp(12px,1.1vw,18px)}.marquee{position:absolute;left:0;right:0;bottom:0;height:46px;display:flex;align-items:center;background:#06142ae8;border-top:1px solid #8fdcff33;font-size:clamp(13px,1.15vw,20px);overflow:hidden;z-index:6}.marquee .track{display:inline-flex;white-space:nowrap;will-change:transform;animation:scroll 60s linear infinite}.marquee .track span{padding-right:4em}.marquee.static .track{animation:none;padding-left:4vw}@keyframes scroll{to{transform:translateX(-50%)}}.money-banner{position:absolute;left:50%;top:9vh;transform:translateX(-50%);z-index:7;max-width:72vw;padding:18px 34px;border:1px solid #ffd56a88;border-radius:24px;background:#1a1206e6;box-shadow:0 18px 60px #000c,0 0 45px #ffd56a33;text-align:center}.money-banner b{display:block;font-size:clamp(26px,3.4vw,54px);color:#ffd56a}.money-banner span{font-size:clamp(15px,1.6vw,26px);opacity:.9}.break-card{position:absolute;inset:0;z-index:4;display:grid;place-items:center;text-align:center;background:#030713d9}.break-card b{display:block;font-size:clamp(40px,6vw,96px);letter-spacing:.06em}.break-card span{font-size:clamp(18px,2.2vw,34px);opacity:.88}.lane-placeholder{position:absolute;inset:0;display:grid;place-items:center;text-align:center;padding:24px;color:#bfe9ff;font-size:clamp(15px,1.5vw,24px);line-height:1.45;background:radial-gradient(circle at 50% 40%,#12325e55,transparent 65%)}.lane-placeholder b{display:block;font-size:1.35em;letter-spacing:.12em;color:white;margin-bottom:.4em}.music-frame{position:absolute;inset:0;width:100%;height:100%;border:0;background:#000}.maintenance{color:#ffd56a}.img-lane{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;background:#000}.stella.speaking img,.stella.speaking video{filter:drop-shadow(0 15px 28px #000b) drop-shadow(0 0 34px #2cc7ffaa)}.stella.speaking .name{border-color:#2cc7ff;color:#bfe9ff}.hidden{display:none!important}@media(max-aspect-ratio:4/3){.card{width:68vw}.hmo-card{right:2vw;width:27vw;min-width:220px}.stella{width:29vw;bottom:6vh}.strip{max-width:52vw}}
</style></head><body><main class="stage"><div class="stars"></div><div class="brand">SPACEMOUNTAIN.LIVE<small>COMMUNITY LOUNGE</small></div><div class="strip" aria-label="Lounge status"><span class="pill"><span id="liveDot" class="dot"></span><span id="liveLabel">LIVE</span></span><span id="stripHost" class="pill">STELLA · IDLE</span><span id="stripMusic" class="pill hidden"></span><span id="stripSpot" class="pill hidden"></span><span id="stripMovie" class="pill hidden"></span><span id="stripGame" class="pill hidden"></span><span id="stripMode" class="pill">LOUNGE</span></div><section class="card"><div id="spotlightPlaceholder" class="lane-placeholder"><div><b>COMMUNITY SPOTLIGHT</b>!votebump &lt;twitch login&gt; puts a creator here · spmt &lt;game&gt; join · !say &lt;text&gt; Stella reads it · !img &lt;prompt&gt; art on screen</div></div><iframe id="spotlightFrame" class="spotlight-media hidden" title="Spotlight Media" allow="autoplay; fullscreen; picture-in-picture" allowfullscreen></iframe><iframe id="gameFrame" class="spotlight-media hidden" title="Nebula Arcade game" allow="autoplay; fullscreen; picture-in-picture" allowfullscreen></iframe><img id="imgLane" class="img-lane hidden" alt="Lounge generated art"><div id="brbCard" class="brb-card hidden"><div><b>BE RIGHT BACK</b><div id="brbMessage" class="sub">The Lounge is on a quick break — Stella is holding the room.</div><div id="brbSince" class="since"></div></div></div><div class="card-info"><div id="eyebrow" class="eyebrow">Community online</div><h1 id="headline">SpaceMountainLive Lounge</h1><div id="detail" class="detail">Loading community systems…</div><div class="meta"><span id="mode" class="pill">LOUNGE</span><span id="audience" class="pill hidden"></span><span id="target" class="pill hidden"></span><span id="spotlightPill" class="pill hidden"></span><span id="moviePill" class="pill hidden"></span><span id="gamePill" class="pill hidden"></span><span id="imgPill" class="pill hidden"></span><span id="bitsPill" class="pill hidden"></span><span id="restart" class="pill"></span></div></div></section><div id="moneyBanner" class="money-banner hidden"><b id="moneyTitle"></b><span id="moneyDetail"></span></div><div id="breakCard" class="break-card hidden"><div><b>COMMERCIAL BREAK</b><span id="breakDetail">Back soon — ads keep the Lounge free.</span></div></div><section class="hmo-card" aria-label="Lounge music lane"><div id="musicPlaceholder" class="lane-placeholder"><div><b>MUSIC LANE</b>!sr &lt;YouTube link&gt;</div></div><div id="musicPlayer"></div></section><aside class="stella" id="stellaAside"><div id="stellaFrame" class="frame"><video id="stellaVideo" autoplay muted loop playsinline preload="auto" aria-label="Stella"></video><img id="stella" class="hidden" alt="Stella"></div><div class="name">STELLA · HOST</div></aside><div id="marquee" class="marquee"><div id="marqueeTrack" class="track"><span>Welcome to the SpaceMountain community.</span></div></div><audio id="speech" preload="auto"></audio></main><script>
const endpoint=${JSON.stringify(endpoint)},avatarBase=${JSON.stringify(STELLA_DONOR_AVATAR_BASE)};let lastAudio='',lastGesture=-1,lastAvatar='',lastMarquee='',avatarState='';const img=document.getElementById('stella'),video=document.getElementById('stellaVideo'),frame=document.getElementById('stellaFrame'),audio=document.getElementById('speech');
function text(id,value){document.getElementById(id).textContent=value||''}function pill(id,value){const el=document.getElementById(id);el.textContent=value||'';el.classList.toggle('hidden',!value)}function fmt(sec){sec=Math.max(0,sec|0);const h=Math.floor(sec/3600),m=Math.floor((sec%3600)/60);return h+'h '+String(m).padStart(2,'0')+'m'}
function pickAnimation(data){const manifest=data.avatar?.animations||{},host=data.host||{};const desired=host.gesture||host.persistent||'idle';return manifest[desired]||manifest[host.persistent]||manifest.idle||null}
function applyAvatar(data){const host=data.host||{},animation=pickAnimation(data);
 if(animation&&animation.url){if(animation.url!==lastAvatar){lastAvatar=animation.url;img.src=animation.url}img.classList.remove('hidden');video.classList.add('hidden');if(!video.paused)video.pause()}
 else{img.classList.add('hidden');video.classList.remove('hidden');const wanted=host.speaking||host.persistent==='talking'||data.stella?.speaking?'talking':'idle';if(wanted!==avatarState){avatarState=wanted;video.src=avatarBase+'/'+wanted+'.mp4';video.play().catch(()=>{})}else if(video.paused&&video.readyState>2){video.play().catch(()=>{})}}
 const nonce=host.gestureNonce??0;
 if(host.gesture&&nonce!==lastGesture){frame.className='frame';void frame.offsetWidth;frame.classList.add('gesture-'+host.gesture)}
 lastGesture=nonce;}
function applyStrip(data){const state=data.state||{},host=data.host||{},media=data.media||{},brb=media.presentation?.brb||{};
 text('liveLabel',brb.active?'BRB':'LIVE');document.getElementById('liveDot').classList.toggle('brb',!!brb.active);
 const hostState=brb.active?'WAITING':(data.stella?.speaking?'TALKING':host.gesture||(host.speaking?'TALKING':host.persistent||'idle')).toString().toUpperCase().replace(/-/g,' ');
 text('stripHost','STELLA · '+hostState);
 const queue=media.music?.queue?.length||0,now=media.music?.nowPlaying;
 pill('stripMusic',now?'MUSIC · '+(queue?queue+' QUEUED':'PLAYING'):'');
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
let lastSpotlight='',lastGameUrl='',lastMusicId='',ytPlayer=null,ytReady=false,currentMusicItem=null;
function applyMedia(media){try{
 const spot=media?.spotlight?.current||null,frameEl=document.getElementById('spotlightFrame'),ph=document.getElementById('spotlightPlaceholder');
 const login=spot&&/^[a-z0-9_]{1,25}$/.test(spot.login)?spot.login:'';
 if(login!==lastSpotlight){lastSpotlight=login;
  if(login){frameEl.src='https://player.twitch.tv/?channel='+encodeURIComponent(login)+'&parent='+encodeURIComponent(location.hostname)+'&autoplay=true&muted=false';frameEl.classList.remove('hidden');ph.classList.add('hidden')}
  else{frameEl.removeAttribute('src');frameEl.classList.add('hidden');ph.classList.remove('hidden')}}
 pill('spotlightPill',login?'SPOTLIGHT: '+login:'');
 const movie=media?.movie?.queue?.[0]||null;
 pill('moviePill',movie?'MOVIE QUEUE: '+movie.query+(media.movie.playbackEnabled?'':' (gated)'):'');
 const song=media?.music?.nowPlaying||null;currentMusicItem=song;
 const mph=document.getElementById('musicPlaceholder');
 if(!song){if(lastMusicId){lastMusicId='';if(ytPlayer&&ytPlayer.stopVideo)ytPlayer.stopVideo()}mph.classList.remove('hidden');return}
 mph.classList.add('hidden');
 if(song.id!==lastMusicId){lastMusicId=song.id;
  if(ytReady&&ytPlayer&&ytPlayer.loadVideoById){ytPlayer.loadVideoById(song.videoId)}
  else{const wanted=song;setTimeout(function(){if(!ytReady&&currentMusicItem&&currentMusicItem.id===wanted.id){const holder=document.getElementById('musicPlayer');if(holder)holder.innerHTML='<iframe class="music-frame" title="Lounge music" allow="autoplay; fullscreen; picture-in-picture" allowfullscreen src="https://www.youtube-nocookie.com/embed/'+encodeURIComponent(wanted.videoId)+'?autoplay=1&rel=0"></iframe>'}},4000)}}
}catch{}}
function applyGames(games,media){try{const active=games?.activeGame||null;const spot=media?.spotlight?.current||null;const frameEl=document.getElementById('gameFrame'),ph=document.getElementById('spotlightPlaceholder');
 pill('gamePill',active?'GAME: '+active.name+' · spmt '+active.id+' join':'');
 const url=active&&!spot&&/^https:\/\//.test(active.embedUrl||'')?active.embedUrl:'';
 if(url!==lastGameUrl){lastGameUrl=url;if(url){frameEl.src=url;frameEl.classList.remove('hidden');ph.classList.add('hidden')}else{frameEl.removeAttribute('src');frameEl.classList.add('hidden');if(!spot)ph.classList.remove('hidden')}}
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
 document.querySelector('.stella .name').textContent=current?'STELLA · SPEAKING':'STELLA · HOST';
 if(current&&current.id!==lastSpeechId){lastSpeechId=current.id;
  const est=Math.min(30000,Math.max(2500,current.estMs||4000));
  clearTimeout(speechAckTimer);
  speechAckTimer=setTimeout(function(){ackSpeech(current.id)},est+5000);
  try{
   if('speechSynthesis' in window){window.speechSynthesis.cancel();
    const utter=new SpeechSynthesisUtterance(current.text);
    utter.volume=(stella.tts&&stella.tts.volume)||0.55;utter.rate=(stella.tts&&stella.tts.rate)||1.02;utter.pitch=1.05;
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
 const image=stella&&stella.image&&/^https:\/\/image\.pollinations\.ai\//.test(stella.image.url||'')?stella.image:null;
 const showImg=image&&!lastSpotlight&&!lastGameUrl?image.url:'';
 const imgEl=document.getElementById('imgLane'),ph=document.getElementById('spotlightPlaceholder');
 if(showImg!==lastImgUrl){lastImgUrl=showImg;
  if(showImg){imgEl.src=showImg;imgEl.classList.remove('hidden');ph.classList.add('hidden')}
  else{imgEl.removeAttribute('src');imgEl.classList.add('hidden');if(!lastSpotlight&&!lastGameUrl)ph.classList.remove('hidden')}}
 pill('imgPill',image?'ART: '+image.prompt+' ('+image.by+')':'');
}catch{}}
async function tick(){try{const response=await fetch(endpoint,{cache:'no-store'});if(!response.ok)throw Error('state '+response.status);const data=await response.json(),program=data.program||{},feature=program.feature||{},state=data.state||{},host=data.host||{},clock=data.broadcast||{};text('eyebrow',(program.priority||'normal').replace('-',' ')+' · '+(feature.kind||program.slot?.kind||'community'));text('headline',program.headline||state.headline||'SpaceMountainLive Lounge');text('detail',feature.detail||feature.title||host.currentTopic||'Stella is watching community systems and hanging out with chat.');text('mode',(state.mode||'lounge').toUpperCase());pill('audience',state.physicalAudienceHolder?'PILE HERE: '+state.physicalAudienceHolder:'');pill('target',state.announcedTarget?'NEXT: '+state.announcedTarget:'');const restart=document.getElementById('restart');restart.textContent=clock.due?'RESTART DUE':'Maintenance in '+fmt(clock.secondsRemaining||0);restart.classList.toggle('maintenance',!!clock.warning);applyStrip(data);applyMarquee(data);applyMedia(data.media);applyMoney(data.money);applyGames(data.games,data.media);applyStella(data.stella);applyAvatar(data);if(host.speechAudioUrl&&host.speechAudioUrl!==lastAudio){lastAudio=host.speechAudioUrl;audio.src=lastAudio;audio.play().catch(()=>{})}}catch{ text('detail','Community systems are reconnecting. Stella will be right back.');}finally{setTimeout(tick,2000)}}tick();
</script></body></html>`;
}
function tenant(url: URL) { const value = String(url.searchParams.get("tenant") ?? "").trim(); if (!/^[A-Za-z0-9._:@/-]{1,200}$/.test(value)) throw new Error("A valid tenant query parameter is required"); return value; }
function sendJson(response: ServerResponse, status: number, body: unknown) { const bytes = Buffer.from(JSON.stringify(body)); response.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": bytes.length, "cache-control": "no-store", "x-content-type-options": "nosniff" }); response.end(bytes); }
function safe(value: unknown) { return (value instanceof Error ? value.message : String(value)).replace(/(?:authorization|token|secret|password)\s*[:=]?\s*\S+/gi, "$1=[redacted]").slice(0, 300); }