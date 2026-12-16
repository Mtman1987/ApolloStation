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
import { DshLoungeMoneyEvents } from "./lounge-money-events.js";
import type { LoungeMoneyEventCardV1 } from "./lounge-money-events.js";

export class DshLoungeOverlayWeb {
  private readonly db: DatabaseSync;
  private readonly lounge: DshLoungeStateStore;
  private readonly host: DshLoungeHostStore;
  private readonly avatars: SqliteDshLoungeAvatarStore;
  private readonly lanes: DshLoungeMediaLanes;
  private readonly games: DshLoungeGames;
  private readonly money: DshLoungeMoneyEvents;
  private readonly scheduler = new DshLoungeProgramScheduler();
  constructor(path: string, private readonly now: () => string = () => new Date().toISOString()) {
    this.db = new DatabaseSync(path, { timeout: 5_000 });
    this.db.exec("PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS dsh_lounge_broadcast(tenant_id TEXT PRIMARY KEY,started_at TEXT NOT NULL,target_hours REAL NOT NULL) STRICT;");
    this.lounge = new DshLoungeStateStore(path, now); this.host = new DshLoungeHostStore(path, now); this.avatars = new SqliteDshLoungeAvatarStore(path); this.lanes = new DshLoungeMediaLanes({ databasePath: path, now }); this.games = new DshLoungeGames({ databasePath: path, now }); this.money = new DshLoungeMoneyEvents({ databasePath: path, now, onEvent: (tenantId, card) => this.stellaReact(tenantId, card) }); this.lanes.setCommandDelegate((command) => this.games.handleCommand(command));
  }
  close() { this.money.close(); this.games.close(); this.lanes.close(); this.avatars.close(); this.host.close(); this.lounge.close(); this.db.close(); }

  async handle(request: IncomingMessage, response: ServerResponse, url: URL): Promise<boolean> {
    if (request.method === "GET" && url.pathname === "/apps/discord-stream-hub/overlay/lounge") { this.overlay(response, url); return true; }
    if (request.method === "GET" && (url.pathname === "/apps/discord-stream-hub/api/lounge/state" || url.pathname === "/api/discord-stream-hub/lounge/state")) { this.state(response, url); return true; }
    if (await this.money.handleHttp(request, response, url)) return true;
    if (await this.lanes.handleHttp(request, response, url)) return true;
    return this.games.handleHttp(request, response, url);
  }

  /** Stella reaction hook: money cards make Stella gesture + name the event. */
  private stellaReact(tenantId: string, card: LoungeMoneyEventCardV1) {
    try { this.host.gesture(tenantId, card.kind === "ad-break" ? "wave" : "jump", card.title); } catch { /* host state is best-effort */ }
  }

  private state(response: ServerResponse, url: URL) {
    try {
      const tenantId = tenant(url), state = this.lounge.view(tenantId), host = this.host.view(tenantId), avatar = this.avatars.get(tenantId), broadcast = this.broadcast(tenantId), clock = dshLoungeBroadcastClock(broadcast.startedAt, this.now(), broadcast.targetHours), program = this.scheduler.select(state, this.now(), clock);
      sendJson(response, 200, { schemaVersion: 1, twitchLogin: "spacemountainlive", state, host, avatar: avatar ?? null, broadcast: clock, program, media: mediaView(this.lanes, tenantId), games: gamesView(this.games, tenantId), money: moneyView(this.money, tenantId) });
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
    const gamesDb=options.databasePath??process.env.LOUNGE_MEDIA_LANES_DB??"/tmp/apollo-lounge-media-lanes.db";this.lanes=new DshLoungeMediaLanes({databasePath:gamesDb,now:this.now});this.games=new DshLoungeGames({databasePath:gamesDb,now:this.now});this.money=new DshLoungeMoneyEvents({databasePath:gamesDb,now:this.now,onEvent:(tenantId,card)=>{void this.stellaReact(tenantId,card).catch(()=>undefined);}});this.lanes.setCommandDelegate((command)=>this.games.handleCommand(command));
  }
  private readonly lanes:DshLoungeMediaLanes;
  private readonly games:DshLoungeGames;
  private readonly money:DshLoungeMoneyEvents;
  private readonly now:()=>string;
  initialize(){return this.records.initialize();}
  health(){return this.records.health();}
  close(){this.money.close();this.games.close();this.lanes.close();return this.records.close();}
  async handle(request:IncomingMessage,response:ServerResponse,url:URL):Promise<boolean>{
    if(request.method==="GET"&&url.pathname==="/apps/discord-stream-hub/overlay/lounge"){this.overlay(response,url);return true;}
    if(request.method==="GET"&&(url.pathname==="/apps/discord-stream-hub/api/lounge/state"||url.pathname==="/api/discord-stream-hub/lounge/state")){await this.state(response,url);return true;}
    if(await this.money.handleHttp(request,response,url))return true;
    if(await this.lanes.handleHttp(request,response,url))return true;
    return this.games.handleHttp(request,response,url);
  }
  private async stellaReact(tenantId:string,card:LoungeMoneyEventCardV1){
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
      sendJson(response,200,{schemaVersion:1,twitchLogin:"spacemountainlive",state,host,avatar:avatar??null,broadcast:clock,program,media:mediaView(this.lanes,tenantId),games:gamesView(this.games,tenantId),money:moneyView(this.money,tenantId)});
    }catch(error){sendJson(response,400,{error:safe(error)});}
  }
  private readonly scheduler=new DshLoungeProgramScheduler();
}
function defaultLoungeState(tenantId:string,now:string):DshLoungeStateV1{return{schemaVersion:1,tenantId,twitchLogin:"spacemountainlive",mode:"lounge",headline:"SpaceMountainLive Lounge",features:[],pileIds:[],raidReturnPending:false,updatedAt:now};}
function defaultLoungeHost(tenantId:string,now:string):DshLoungeHostStateV1{return{schemaVersion:1,tenantId,host:"stella",persistent:"idle",gestureNonce:0,speaking:false,updatedAt:now};}

/** Media lanes degrade to null: the overlay keeps its placeholder cards. */
function mediaView(lanes: DshLoungeMediaLanes, tenantId: string) {
  try { return lanes.view(tenantId); } catch { return null; }
}

/** Games lane degrades to null the same way (Wave 2A, gap #6). */
function gamesView(games: DshLoungeGames, tenantId: string) {
  try { return games.view(tenantId); } catch { return null; }
}

/** Money events degrade to null: overlay keeps rotating placeholder cards. */
function moneyView(money: DshLoungeMoneyEvents, tenantId: string) {
  try { return money.view(tenantId); } catch { return null; }
}

function renderOverlay(endpoint: string) {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>SpaceMountainLive Lounge</title><style>
html,body{margin:0;width:100%;height:100%;overflow:hidden;background:#030713;color:white;font-family:system-ui,-apple-system,Segoe UI,sans-serif}*{box-sizing:border-box}.stage{position:relative;width:100vw;height:100vh;background:radial-gradient(circle at 65% 35%,#17305d66,transparent 40%),linear-gradient(145deg,#040715,#09152d 55%,#050918)}.stars{position:absolute;inset:0;opacity:.25;background-image:radial-gradient(#fff 1px,transparent 1px);background-size:52px 52px}.brand{position:absolute;left:4vw;top:4vh;font-weight:900;letter-spacing:.14em;font-size:clamp(18px,2vw,34px)}.brand small{display:block;font-size:.42em;letter-spacing:.3em;opacity:.7;margin-top:.5em}.card{position:absolute;left:5vw;top:17vh;width:min(64vw,1100px);height:min(58vh,720px);min-height:45vh;padding:0;overflow:hidden;border:1px solid #8fdcff44;border-radius:32px;background:#000;box-shadow:0 25px 80px #0009,0 0 55px #39b8ff18}.spotlight-media{position:absolute;inset:0;width:100%;height:100%;border:0;background:#000}.hmo-card{position:absolute;right:3vw;top:5vh;width:min(24vw,440px);height:min(24vh,270px);min-width:260px;min-height:150px;overflow:hidden;border:1px solid #8fdcff44;border-radius:20px;background:#000;box-shadow:0 18px 50px #0008,0 0 35px #39b8ff14}.hmo-media{display:block;width:100%;height:100%;border:0;background:#000}.card-info{position:absolute;z-index:2;left:0;right:0;bottom:0;padding:clamp(18px,2.6vw,38px);background:linear-gradient(transparent,#030713e8 35%,#030713f7);pointer-events:none}.eyebrow{text-transform:uppercase;letter-spacing:.2em;color:#8fdcff;font-size:clamp(13px,1.3vw,22px)}h1{font-size:clamp(38px,5.8vw,92px);line-height:.98;margin:.18em 0}.detail{font-size:clamp(18px,2vw,34px);line-height:1.35;opacity:.86;max-width:92%}.meta{display:flex;gap:14px;flex-wrap:wrap;margin-top:28px}.pill{padding:9px 14px;border:1px solid #8fdcff44;border-radius:999px;background:#0e2449aa;font-size:clamp(12px,1vw,17px)}.stella{position:absolute;right:3vw;bottom:4vh;width:min(27vw,430px);height:min(58vh,630px);display:grid;place-items:end center}.stella img{max-width:100%;max-height:100%;image-rendering:auto;filter:drop-shadow(0 15px 28px #000b) drop-shadow(0 0 22px #2cc7ff55)}.stella .name{position:absolute;right:0;bottom:0;padding:8px 16px;border-radius:999px;background:#071126dd;border:1px solid #8fdcff55;font-weight:800}.ticker{position:absolute;left:0;right:0;bottom:0;height:42px;display:flex;align-items:center;padding:0 4vw;background:#06142ae8;border-top:1px solid #8fdcff33;font-size:clamp(13px,1.15vw,20px);white-space:nowrap;overflow:hidden}.lane-placeholder{position:absolute;inset:0;display:grid;place-items:center;text-align:center;padding:24px;color:#bfe9ff;font-size:clamp(15px,1.5vw,24px);line-height:1.45;background:radial-gradient(circle at 50% 40%,#12325e55,transparent 65%)}.lane-placeholder b{display:block;font-size:1.35em;letter-spacing:.12em;color:white;margin-bottom:.4em}.music-frame{position:absolute;inset:0;width:100%;height:100%;border:0;background:#000}.maintenance{color:#ffd56a}.money-banner{position:absolute;left:50%;top:6vh;transform:translateX(-50%);z-index:5;max-width:72vw;padding:18px 34px;border:1px solid #ffd56a88;border-radius:24px;background:#1a1206e6;box-shadow:0 18px 60px #000c,0 0 45px #ffd56a33;text-align:center}.money-banner b{display:block;font-size:clamp(26px,3.4vw,54px);color:#ffd56a}.money-banner span{font-size:clamp(15px,1.6vw,26px);opacity:.9}.break-card{position:absolute;inset:0;z-index:4;display:grid;place-items:center;text-align:center;background:#030713d9}.break-card b{display:block;font-size:clamp(40px,6vw,96px);letter-spacing:.06em}.break-card span{font-size:clamp(18px,2.2vw,34px);opacity:.88}.hidden{display:none!important}@media(max-aspect-ratio:4/3){.card{width:68vw}.hmo-card{right:2vw;width:27vw;min-width:220px}.stella{width:29vw;bottom:2vh}}
</style></head><body><main class="stage"><div class="stars"></div><div class="brand">SPACEMOUNTAIN.LIVE<small>COMMUNITY LOUNGE</small></div><section class="card"><div id="spotlightPlaceholder" class="lane-placeholder"><div><b>COMMUNITY SPOTLIGHT</b>!votebump &lt;twitch login&gt; puts a creator here · spmt &lt;game&gt; join · !mosaic &lt;theme&gt;</div></div><iframe id="spotlightFrame" class="spotlight-media hidden" title="Spotlight Media" allow="autoplay; fullscreen; picture-in-picture" allowfullscreen></iframe><iframe id="gameFrame" class="spotlight-media hidden" title="Nebula Arcade game" allow="autoplay; fullscreen; picture-in-picture" allowfullscreen></iframe><div class="card-info"><div id="eyebrow" class="eyebrow">Community online</div><h1 id="headline">SpaceMountainLive Lounge</h1><div id="detail" class="detail">Loading community systems…</div><div class="meta"><span id="mode" class="pill">LOUNGE</span><span id="audience" class="pill hidden"></span><span id="target" class="pill hidden"></span><span id="spotlightPill" class="pill hidden"></span><span id="moviePill" class="pill hidden"></span><span id="gamePill" class="pill hidden"></span><span id="bitsPill" class="pill hidden"></span><span id="restart" class="pill"></span></div></div></section><div id="moneyBanner" class="money-banner hidden"><b id="moneyTitle"></b><span id="moneyDetail"></span></div><div id="breakCard" class="break-card hidden"><div><b>COMMERCIAL BREAK</b><span id="breakDetail">Back soon — ads keep the Lounge free.</span></div></div><section class="hmo-card" aria-label="Lounge music lane"><div id="musicPlaceholder" class="lane-placeholder"><div><b>MUSIC LANE</b>!sr &lt;YouTube link&gt;</div></div><div id="musicPlayer"></div></section><aside class="stella"><img id="stella" alt="Stella"><div class="name">STELLA · HOST</div></aside><div id="ticker" class="ticker">Welcome to the SpaceMountain community.</div><audio id="speech" preload="auto"></audio></main><script>
const endpoint=${JSON.stringify(endpoint)};let lastAudio='',lastGesture=-1,lastAvatar='';const img=document.getElementById('stella'),audio=document.getElementById('speech');
function text(id,value){document.getElementById(id).textContent=value||''}function pill(id,value){const el=document.getElementById(id);el.textContent=value||'';el.classList.toggle('hidden',!value)}function fmt(sec){sec=Math.max(0,sec|0);const h=Math.floor(sec/3600),m=Math.floor((sec%3600)/60);return h+'h '+String(m).padStart(2,'0')+'m'}
function pickAnimation(data){const manifest=data.avatar?.animations||{},host=data.host||{};const desired=host.gesture||host.persistent||'idle';return manifest[desired]||manifest[host.persistent]||manifest.idle||null}
let lastSpotlight='',lastMusicId='',ytPlayer=null,ytReady=false,currentMusicItem=null,lastGameUrl='';
function applyGames(games,media){try{const active=games?.activeGame||null;const spot=media?.spotlight?.current||null;const frame=document.getElementById('gameFrame'),ph=document.getElementById('spotlightPlaceholder');
 pill('gamePill',active?'GAME: '+active.name+' · spmt '+active.id+' join':'');
 const url=active&&!spot&&/^https:\/\//.test(active.embedUrl||'')?active.embedUrl:'';
 if(url!==lastGameUrl){lastGameUrl=url;if(url){frame.src=url;frame.classList.remove('hidden');ph.classList.add('hidden')}else{frame.removeAttribute('src');frame.classList.add('hidden');if(!spot)ph.classList.remove('hidden')}}
}catch{}}
function applyMedia(media){try{
 const spot=media?.spotlight?.current||null,frame=document.getElementById('spotlightFrame'),ph=document.getElementById('spotlightPlaceholder');
 const login=spot&&/^[a-z0-9_]{1,25}$/.test(spot.login)?spot.login:'';
 if(login!==lastSpotlight){lastSpotlight=login;
  if(login){frame.src='https://player.twitch.tv/?channel='+encodeURIComponent(login)+'&parent='+encodeURIComponent(location.hostname)+'&autoplay=true&muted=false';frame.classList.remove('hidden');ph.classList.add('hidden')}
  else{frame.removeAttribute('src');frame.classList.add('hidden');ph.classList.remove('hidden')}}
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
window.onYouTubeIframeAPIReady=function(){try{ytPlayer=new YT.Player('musicPlayer',{width:'100%',height:'100%',playerVars:{autoplay:1,rel:0},events:{onReady:function(){ytReady=true;const holder=document.getElementById('musicPlayer');if(holder)holder.classList.add('music-frame');if(currentMusicItem){lastMusicId='';applyMedia({music:{nowPlaying:currentMusicItem}})}},onStateChange:function(event){if(event.data===0&&currentMusicItem){fetch(endpoint.replace('/state','/media/advance'),{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({tenant:new URLSearchParams(location.search).get('tenant')||'spacemountainlive',itemId:currentMusicItem.id})}).catch(()=>{})}}}})}catch{}};
(function(){const tag=document.createElement('script');tag.src='https://www.youtube.com/iframe_api';document.head.appendChild(tag)})();
function applyMoney(money){try{
 const card=money?.current||null,banner=document.getElementById('moneyBanner'),brk=document.getElementById('breakCard');
 const onBreak=!!money?.break?.active;
 brk.classList.toggle('hidden',!onBreak);
 if(onBreak)text('breakDetail',(money.break.test?'Test break card — no live ad. ':'')+'Back at '+new Date(money.break.endsAt).toLocaleTimeString([],{hour:'numeric',minute:'2-digit'})+' — ads keep the Lounge free.');
 if(card&&card.kind!=='ad-break'){text('moneyTitle',card.title);text('moneyDetail',card.detail||'');banner.classList.remove('hidden')}else banner.classList.add('hidden');
 const top=money?.bitsLeaderboard?.[0];pill('bitsPill',top?'TOP CHEER: '+top.actor+' '+top.bits+' bits':'');
}catch{}}
async function tick(){try{const response=await fetch(endpoint,{cache:'no-store'});if(!response.ok)throw Error('state '+response.status);const data=await response.json(),program=data.program||{},feature=program.feature||{},state=data.state||{},host=data.host||{},clock=data.broadcast||{};text('eyebrow',(program.priority||'normal').replace('-',' ')+' · '+(feature.kind||program.slot?.kind||'community'));text('headline',program.headline||state.headline||'SpaceMountainLive Lounge');text('detail',feature.detail||feature.title||host.currentTopic||'Stella is watching community systems and hanging out with chat.');text('mode',(state.mode||'lounge').toUpperCase());pill('audience',state.physicalAudienceHolder?'PILE HERE: '+state.physicalAudienceHolder:'');pill('target',state.announcedTarget?'NEXT: '+state.announcedTarget:'');const restart=document.getElementById('restart');restart.textContent=clock.due?'RESTART DUE':'Maintenance in '+fmt(clock.secondsRemaining||0);restart.classList.toggle('maintenance',!!clock.warning);text('ticker',host.currentSpeech||feature.title||state.headline||'SpaceMountainLive Community Lounge');applyMedia(data.media);applyMoney(data.money);applyGames(data.games,data.media);const animation=pickAnimation(data);if(animation&&animation.url&&animation.url!==lastAvatar){lastAvatar=animation.url;img.src=animation.url}if(host.speechAudioUrl&&host.speechAudioUrl!==lastAudio){lastAudio=host.speechAudioUrl;audio.src=lastAudio;audio.play().catch(()=>{})}lastGesture=host.gestureNonce??lastGesture;}catch{ text('detail','Community systems are reconnecting. Stella will be right back.');}finally{setTimeout(tick,2000)}}tick();
</script></body></html>`;
}
function tenant(url: URL) { const value = String(url.searchParams.get("tenant") ?? "").trim(); if (!/^[A-Za-z0-9._:@/-]{1,200}$/.test(value)) throw new Error("A valid tenant query parameter is required"); return value; }
function sendJson(response: ServerResponse, status: number, body: unknown) { const bytes = Buffer.from(JSON.stringify(body)); response.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": bytes.length, "cache-control": "no-store", "x-content-type-options": "nosniff" }); response.end(bytes); }
function safe(value: unknown) { return (value instanceof Error ? value.message : String(value)).replace(/(?:authorization|token|secret|password)\s*[:=]?\s*\S+/gi, "$1=[redacted]").slice(0, 300); }