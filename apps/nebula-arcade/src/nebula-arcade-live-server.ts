import { loadNebulaArcadeProviderConfig } from "./provider-runtime.js";
import { SqliteNebulaNetwork } from "./arcade-network.js";
import { createServer,request as httpRequest,type IncomingMessage } from 'node:http';
import { resolve,isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { SpmtClient } from '@spmt/sdk';
import { createNebulaArcadeSandboxHost } from './nebula-arcade-sandbox-server.js';
import { NebulaMosaicRuntime } from './mosaic-runtime.js';
import { createMosaicGenerator } from './mosaic-generation.js';
import { timingSafeEqual } from 'node:crypto';
import { renderNebulaMosaicOverlay, NEBULA_MOSAIC_OVERLAY_JS } from './mosaic-overlay.js';
import type { NebulaBrowserAuth } from './control-surface.js';

/** Production front door: actor and roles come exclusively from the canonical SPMT session. */
export function createNebulaArcadeLiveHost(options:{databasePath:string;tenantId:string;channelId:string;channels?:string[];spmtOrigin:string;publicOrigin:string;credential:string;gameMixTursoDatabaseUrl?:string;gameMixTursoAuthToken?:string;mosaicStoreMode?:"sqlite"|"turso"|"dev-store";mosaicTursoDatabaseUrl?:string;mosaicTursoAuthToken?:string;port?:number;host?:string;fetchImpl?:typeof fetch;buildSha?:string}){
 const fetchImpl=options.fetchImpl??fetch;
 const origin=new URL(options.spmtOrigin);if(!['http:','https:'].includes(origin.protocol)||origin.username||origin.password)throw new Error('Invalid SPMT origin');
 let token:string|undefined,tokenUntil=0;
 const client=new SpmtClient({baseUrl:origin.origin,appId:'nebula-arcade',fetchImpl,getAccessToken:async()=>{if(token&&Date.now()<tokenUntil)return token;const response=await fetchImpl(`${origin.origin}/v1/auth/service-token`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({serviceId:'nebula-arcade',credential:options.credential}),signal:AbortSignal.timeout(10000)});if(!response.ok)throw new Error('Nebula service authorization unavailable');const body=await response.json() as {accessToken?:string;token?:string;accessExpiresAt?:string};token=body.accessToken??body.token;if(!token)throw new Error('Nebula service token missing');tokenUntil=body.accessExpiresAt?Date.parse(body.accessExpiresAt)-30000:Date.now()+60000;return token;}});
 // Any authenticated SPMT principal is a player in MT's community pool
 // (fresh friends hold only their own tenant_usr_* tenant). Moderator/admin
 // still derives solely from a role in the arcade tenant itself, so owning
 // a personal tenant never grants arcade administration. Player writes land
 // in the same fixed arcade tenant as Discord/Twitch chat players.
 const authenticate:NebulaBrowserAuth=async(request)=>{if(!request.headers.cookie&&!request.headers.authorization)throw new Error('Sign in to Nebula Arcade');const response=await fetchImpl(`${origin.origin}/v1/session`,{headers:{accept:'application/json','x-spmt-app':'nebula-arcade',...(request.headers.cookie?{cookie:request.headers.cookie}:{}),...(request.headers.authorization?{authorization:request.headers.authorization}:{})},redirect:'error',signal:AbortSignal.timeout(5000)});if(!response.ok)throw new Error('Sign in to Nebula Arcade');const principal=await response.json() as {actorId:string;username?:string;displayName?:string;tenantIds:string[];tenantRoles?:Record<string,string>};if(!principal.actorId)throw new Error('Sign in to Nebula Arcade');return{userId:principal.actorId,username:principal.username||principal.displayName||principal.actorId,moderator:['owner','admin','moderator'].includes(principal.tenantRoles?.[options.tenantId]||'')};};
 const policy=new SqliteNebulaNetwork(options.databasePath);
 const mosaicStoreMode=options.mosaicStoreMode??(process.env.NEBULA_ARCADE_MOSAIC_STORE==="turso"||process.env.NEBULA_ARCADE_MOSAIC_STORE==="dev-store"?process.env.NEBULA_ARCADE_MOSAIC_STORE:"sqlite");
 const mosaicTursoDatabaseUrl=options.mosaicTursoDatabaseUrl??process.env.TURSO_DATABASE_URL;
 const mosaicTursoAuthToken=options.mosaicTursoAuthToken??process.env.TURSO_AUTH_TOKEN;
 const mosaic=new NebulaMosaicRuntime(options.databasePath,createMosaicGenerator(),{storeMode:mosaicStoreMode,...(mosaicTursoDatabaseUrl?{tursoUrl:mosaicTursoDatabaseUrl}:{}),...(mosaicTursoAuthToken?{tursoAuthToken:mosaicTursoAuthToken}:{})});
 const mosaicChannels=new Set([options.channelId,...(options.channels??[])].map(value=>String(value||'').trim()).filter(Boolean));
 const base=createNebulaArcadeSandboxHost({...options,port:0,host:'127.0.0.1',authenticate,client});let basePort=0;
 const server=createServer(async(request,response)=>{try{
  const url=new URL(request.url||'/','http://nebula.local');
  if(request.method==='GET'&&(url.pathname==='/mosaic'||url.pathname==='/mosaic-overlay')){
    let channel=String(url.searchParams.get('channel')||options.channelId).trim();
    if(!mosaicChannels.has(channel))channel=[...mosaicChannels][0]||channel;
    response.writeHead(200,{'content-type':'text/html; charset=utf-8','cache-control':'no-store','access-control-allow-origin':'*'});
    response.end(renderNebulaMosaicOverlay(channel));return;
  }
  if(request.method==='GET'&&url.pathname==='/assets/nebula-arcade/mosaic-overlay.js'){
    response.writeHead(200,{'content-type':'text/javascript; charset=utf-8','cache-control':'public, max-age=300'});
    response.end(NEBULA_MOSAIC_OVERLAY_JS);return;
  }
  if(request.method==='GET'&&url.pathname==='/v1/nebula/mosaic/snapshot'){
    const channel=String(url.searchParams.get('channel')||options.channelId).trim();
    if(!mosaicChannels.has(channel)){response.writeHead(404,{'content-type':'application/json','cache-control':'no-store'});response.end(JSON.stringify({error:'not_found'}));return;}
    response.writeHead(200,{'content-type':'application/json; charset=utf-8','cache-control':'no-store','access-control-allow-origin':'*'});
    response.end(JSON.stringify(await mosaic.snapshot(options.tenantId,channel)));return;
  }
  // Lounge command forwarding (Wave 2A): Node 1's lounge-games lane posts
  // !mosaic / paint commands here with a shared service credential so the
  // artwork queue + generation live with Nebula on Node 2. No browser
  // session, no chat transport needed; Twitch/Discord adapters plug into
  // the Node 1 ingress unchanged once bot OAuth lands.
  if(request.method==='POST'&&url.pathname==='/v1/nebula/mosaic/command'){
    const presented=String(request.headers.authorization||'').replace(/^Bearer\s+/i,'');
    const accepted=[options.credential,process.env.LOUNGE_COMMAND_CREDENTIAL||'',process.env.DSH_SERVICE_SECRET||''].filter((value)=>value.length>=16);
    const authorized=accepted.some((expected)=>{const a=Buffer.from(presented),b=Buffer.from(expected);return a.length===b.length&&timingSafeEqual(a,b);});
    if(!authorized){response.writeHead(401,{'content-type':'application/json','cache-control':'no-store'});response.end(JSON.stringify({error:'unauthorized'}));return;}
    const chunks:Buffer[]=[];let size=0;
    for await(const chunk of request){const part=Buffer.from(chunk as Buffer);size+=part.length;if(size>16384)throw new Error('Request body is too large');chunks.push(part);}
    const body=JSON.parse(Buffer.concat(chunks).toString('utf8')||'{}') as Record<string,unknown>;
    const channel=String(body.channel||options.channelId).trim();
    if(!mosaicChannels.has(channel)){response.writeHead(404,{'content-type':'application/json','cache-control':'no-store'});response.end(JSON.stringify({error:'not_found'}));return;}
    const playerId=String(body.playerId||body.userId||'').trim().slice(0,120);
    const text=String(body.text||'').trim().slice(0,500);
    if(!playerId||!text){response.writeHead(400,{'content-type':'application/json','cache-control':'no-store'});response.end(JSON.stringify({error:'invalid_command_payload'}));return;}
    const result=await mosaic.handle({tenantId:options.tenantId,channel,playerId,username:String(body.username||playerId).slice(0,80),displayName:String(body.displayName||body.username||playerId).slice(0,80),text,moderator:body.moderator===true||body.isMod===true||body.isOwner===true,...(typeof body.requestId==='string'&&body.requestId?{requestId:body.requestId.slice(0,120)}:{})});
    response.writeHead(200,{'content-type':'application/json; charset=utf-8','cache-control':'no-store'});
    response.end(JSON.stringify({handled:result.handled,reply:result.reply??null,generated:result.generated===true,snapshot:result.state??await mosaic.snapshot(options.tenantId,channel)}));return;
  }
  let rewritten:Buffer|undefined;
  if(request.method!=="GET"&&request.method!=="HEAD"&&!(url.pathname==='/apps/nebula-arcade'&&url.searchParams.get('action')==='control')&&!(url.pathname==='/api/quackverse/art'||(url.pathname.startsWith('/api/quackverse/art/')&&url.pathname!=='/api/quackverse/art/canon'))){
    const actor=await authenticate(request),overlay=url.pathname.includes('overlay-scenes')||url.pathname.includes('game-mixes')||url.searchParams.get('action')==='game-mixes'||url.searchParams.get('action')==='overlay-scenes';
    if(!overlay&&!['/v1/nebula/game-actions','/v1/nebula-arcade/tag/message','/v1/nebula-arcade/tag/rotation'].includes(url.pathname))throw new Error('Unknown arcade mutation');
    if((overlay||url.pathname.endsWith('/rotation'))&&!actor.moderator)throw new Error('Moderator permission required');
    if(policy.blocked(options.tenantId,actor.userId,actor.username,options.channelId))throw new Error('This player or channel is excluded');
    if(!overlay){let size=0;const chunks:Buffer[]=[];for await(const chunk of request){const part=Buffer.from(chunk);size+=part.length;if(size>65536)throw new Error('Request is too large');chunks.push(part);}const body=JSON.parse(Buffer.concat(chunks).toString('utf8'));Object.assign(body,{liveUserIds:policy.presence(options.tenantId)?.liveUserIds??[],userId:actor.userId,username:actor.username,displayName:actor.username,channel:options.channelId,isBroadcaster:false,isAdmin:false,isModerator:actor.moderator,roles:actor.moderator?['moderator']:['member'],occurredAt:new Date().toISOString()});rewritten=Buffer.from(JSON.stringify(body));}
  }
  if(url.pathname==='/health/ready'){
    if(!basePort||!base.server.listening)throw new Error('Nebula Arcade core runtime is unavailable');
    const [ready,mosaicHealth]=await Promise.all([probeReady(basePort),mosaic.health()]);
    const requireTurso=process.env.NEBULA_ARCADE_REQUIRE_TURSO==='1';
    let body:Record<string,unknown>={};try{body=JSON.parse(ready.body) as Record<string,unknown>;}catch{}
    const gameMixStoreMode=body.gameMixStoreMode==='turso'?'turso':'sqlite';
    const gameMixStoreReady=body.gameMixStoreReady===true;
    const mosaicControlStoreMode=body.mosaicControlStoreMode==='turso'||body.mosaicControlStoreMode==='dev-store'?body.mosaicControlStoreMode:'sqlite';
    const mosaicControlStoreReady=body.mosaicControlStoreReady===true;
    const tagStoreMode=body.tagStoreMode==='turso'||body.tagStoreMode==='dev-store'?body.tagStoreMode:'sqlite';
    const tagStoreReady=body.tagStoreReady===true;
    const storeModeReady=!requireTurso||(mosaicHealth.mode==='turso'&&mosaicControlStoreMode==='turso'&&gameMixStoreMode==='turso'&&tagStoreMode==='turso');
    const status=ready.status===200&&mosaicHealth.ready&&tagStoreReady&&storeModeReady?200:503;
    response.writeHead(status,{'content-type':'application/json','cache-control':'no-store'});
    response.end(JSON.stringify({...body,ready:status===200,tagStoreReady,tagStoreMode,mosaicStoreReady:mosaicHealth.ready,mosaicStoreMode:mosaicHealth.mode,mosaicControlStoreReady,mosaicControlStoreMode,gameMixStoreMode,gameMixStoreReady,storesRequiredByTursoGate:requireTurso,tagStoreRequired:requireTurso,mosaicStoreRequired:requireTurso,mosaicControlStoreRequired:requireTurso,gameMixStoreRequired:requireTurso}));return;
  }
  if(url.pathname.startsWith('/v1/nebula-arcade/support')){const principal=await authenticate(request);if(!principal.moderator)throw new Error('Moderator permission required');}
  const proxyHeaders={...request.headers};if(rewritten)delete proxyHeaders["transfer-encoding"];
  const upstream=httpRequest({hostname:'127.0.0.1',port:basePort,path:request.url,method:request.method,headers:{...proxyHeaders,...(rewritten?{"content-length":String(rewritten.length)}:{})}},incoming=>{response.writeHead(incoming.statusCode||502,incoming.headers);incoming.pipe(response)});upstream.on('error',()=>{if(!response.headersSent)response.writeHead(502);response.end();});if(rewritten)upstream.end(rewritten);else request.pipe(upstream);
 }catch(error){const denied=error instanceof Error&&/sign in|permission|outside your workspace|excluded/i.test(error.message);response.writeHead(denied?403:503,{'content-type':'application/json','cache-control':'no-store'});response.end(JSON.stringify({error:denied?'forbidden':'unavailable',message:error instanceof Error?error.message:'Nebula Arcade unavailable'}));}});
 return{server,async listen(){await mosaic.initialize();await base.listen();const address=base.server.address();if(!address||typeof address==='string')throw new Error('Nebula host failed');basePort=address.port;await new Promise<void>(resolve=>server.listen(options.port??3100,options.host??'127.0.0.1',resolve));},async close(){if(server.listening)await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));await base.close();policy.close();await mosaic.close();}};
}
function probeReady(port:number){return new Promise<{status:number;body:string}>((resolve)=>{const request=httpRequest({hostname:'127.0.0.1',port,path:'/health/ready',method:'GET',timeout:3000},response=>{const chunks:Buffer[]=[];response.on('data',chunk=>chunks.push(Buffer.from(chunk)));response.on('end',()=>{const status=response.statusCode===200?200:503,raw=Buffer.concat(chunks).toString('utf8');if(status===200)return resolve({status,body:raw});let parsed:Record<string,unknown>={};try{parsed=JSON.parse(raw);}catch{}resolve({status,body:JSON.stringify({...parsed,ready:false,app:'nebula-arcade'})});});});request.on('timeout',()=>request.destroy(new Error('Nebula readiness timed out')));request.on('error',error=>resolve({status:503,body:JSON.stringify({ready:false,app:'nebula-arcade',message:error.message})}));request.end();});}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){const env=process.env,databasePath=env.NEBULA_ARCADE_DATABASE_PATH||'',credential=env.NEBULA_ARCADE_WORKER_CREDENTIAL||'';if(!isAbsolute(databasePath)||credential.length<32||!env.NEBULA_ARCADE_TENANT_ID||!env.NEBULA_ARCADE_CHANNEL_ID||!env.SPMT_ORIGIN||!env.NEBULA_ARCADE_PUBLIC_ORIGIN)throw new Error('Production Nebula requires database, tenant, channel, SPMT/public origins and service credential');const host=createNebulaArcadeLiveHost({databasePath,credential,...(env.NEBULA_ARCADE_RUNTIME_CONFIG_PATH?{channels:loadNebulaArcadeProviderConfig(env.NEBULA_ARCADE_RUNTIME_CONFIG_PATH).tenants.find(tenant=>tenant.tenantId===env.NEBULA_ARCADE_TENANT_ID)?.channels.map(channel=>channel.stateChannelId)??[]}:{}),tenantId:env.NEBULA_ARCADE_TENANT_ID,channelId:env.NEBULA_ARCADE_CHANNEL_ID,spmtOrigin:env.SPMT_ORIGIN,publicOrigin:env.NEBULA_ARCADE_PUBLIC_ORIGIN,...(env.NEBULA_ARCADE_TURSO_DATABASE_URL?{gameMixTursoDatabaseUrl:env.NEBULA_ARCADE_TURSO_DATABASE_URL}:{}),...(env.NEBULA_ARCADE_TURSO_AUTH_TOKEN?{gameMixTursoAuthToken:env.NEBULA_ARCADE_TURSO_AUTH_TOKEN}:{}),mosaicStoreMode:env.NEBULA_ARCADE_MOSAIC_STORE==="turso"||env.NEBULA_ARCADE_MOSAIC_STORE==="dev-store"?env.NEBULA_ARCADE_MOSAIC_STORE:"sqlite",...(env.TURSO_DATABASE_URL?{mosaicTursoDatabaseUrl:env.TURSO_DATABASE_URL}:{}),...(env.TURSO_AUTH_TOKEN?{mosaicTursoAuthToken:env.TURSO_AUTH_TOKEN}:{}),port:Number(env.PORT||3100),host:env.HOST||'0.0.0.0',buildSha:env.BUILD_SHA||'dev'});await host.listen();let stopping=false;for(const signal of ['SIGINT','SIGTERM'] as const)process.once(signal,()=>{if(stopping)return;stopping=true;void host.close();});}
