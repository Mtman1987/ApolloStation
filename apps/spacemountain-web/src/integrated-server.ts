import { attachHearMeOutRtcProxy } from "./rtc-upgrade-proxy.js";
import { timingSafeEqual } from "node:crypto";
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { request as httpsRequest } from "node:https";
import { resolve } from "node:path";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { createIntegratedSpaceMountainWebHost as createBaseIntegratedHost, type IntegratedSpaceMountainWebHostOptions as BaseIntegratedSpaceMountainWebHostOptions } from "./integrated-server-base.js";
import { validateIntegratedWebEnvironment } from "./server.js";
import { handleDiscordInteractionsRouter } from "./discord-interactions-router.js";

const SPMT_OVERLAY=/^\/v1\/overlay(?:\/|$)/;
const SPMT_API=/^\/v1(?:\/|$)/;
const NEBULA_RUNTIME=/^(?:\/apps\/nebula-arcade(?:\/|$)|\/api\/nebula-arcade(?:\/|$)|\/v1\/nebula\/(?:game-actions|game-mixes|game-mix-state)(?:\/|$)|\/assets\/nebula(?:-[^/]+|\/|$)|\/overlay\/game-mix\/)/;
const GREEN_APP_IDS=["discord-stream-hub","streamweaver","hearmeout","mountainview","companion"] as const;
type GreenAppId=typeof GREEN_APP_IDS[number];

export interface IntegratedSpaceMountainWebHostOptions extends BaseIntegratedSpaceMountainWebHostOptions {
  greenAppOrigins?:Partial<Record<GreenAppId,string>>;
  hearMeOutActivityClientId?:string;
  discordPublicKeyHex?:string;
}

export async function authorizeBulletinRequest(
  request: Pick<IncomingMessage, "headers"> & Partial<Pick<IncomingMessage, "method">>,
  pathname: string,
  spmtOrigin: string,
  fetchImpl: typeof fetch = fetch,
  environment: NodeJS.ProcessEnv = process.env,
): Promise<{ authorized: boolean; status: number; reason: string }> {
  if (pathname === "/bulletin/health/ready" && (request.method ?? "GET") === "GET") return { authorized: true, status: 200, reason: "public-readiness" };
  if (pathname === "/bulletin/api/cron/tick") {
    const expected = environment.APOLLO_BULLETIN_CRON_TOKEN || environment.APOLLO_BROWSER_CONTROL_PASSWORD || environment.APOLLO_PREVIEW_PASSWORD;
    if (!expected) return { authorized: false, status: 503, reason: "Bulletin cron authentication is not configured" };
    const authorization = request.headers.authorization || "";
    const supplied = Buffer.from(authorization.startsWith("Bearer ") ? authorization.slice(7) : "");
    const expectedBytes = Buffer.from(expected);
    return supplied.length === expectedBytes.length && timingSafeEqual(supplied, expectedBytes)
      ? { authorized: true, status: 200, reason: "cron-token" }
      : { authorized: false, status: 401, reason: "Cron authentication required" };
  }
  const cookie = request.headers.cookie;
  if (!cookie) return { authorized: false, status: 401, reason: "Apollo sign-in required" };
  try {
    const response = await fetchImpl(new URL("/v1/auth/session/check", spmtOrigin), {
      headers: { cookie, accept: "application/json" },
      redirect: "manual",
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) return { authorized: false, status: response.status === 401 || response.status === 403 ? 401 : 503, reason: "Apollo session could not be verified" };
    const identity = await response.json().catch(() => ({})) as Record<string, unknown>;
    const allowedActor = environment.APOLLO_BULLETIN_OWNER_ACTOR_ID?.trim();
    if (identity.authenticated !== true || (allowedActor && identity.actorId !== allowedActor)) {
      return { authorized: false, status: 403, reason: "An authorized Apollo owner session is required" };
    }
    return { authorized: true, status: 200, reason: "apollo-session" };
  } catch {
    return { authorized: false, status: 503, reason: "Apollo identity service is unavailable" };
  }
}

export function createIntegratedSpaceMountainWebHost(options:IntegratedSpaceMountainWebHostOptions){
  const privatePreview = process.env.APOLLO_PRIVATE_PREVIEW === "1";
  const previewPassword = privatePreview ? process.env.APOLLO_PREVIEW_PASSWORD : undefined;
  if (privatePreview && (!previewPassword || previewPassword.length < 8)) throw new Error("APOLLO_PREVIEW_PASSWORD (at least 8 characters) is required for the private sandbox preview");
  if(options.hearMeOutActivityClientId&&!/^\d{5,30}$/.test(options.hearMeOutActivityClientId))throw new Error("Invalid HearMeOut Activity client ID");
  const activityOrigin=options.hearMeOutActivityClientId?`https://${options.hearMeOutActivityClientId}.discordsays.com`:undefined;
  for(const origin of [options.spmtOrigin,options.nebulaArcadeOrigin,...Object.values(options.greenAppOrigins??{})])if(origin)validateProxyOrigin(origin);
  const base=createBaseIntegratedHost({...options,port:0,host:"127.0.0.1"});let basePort=0;
  const outer=createServer(async(request,response)=>{try{const url=new URL(request.url??"/","http://spacemountain.parity");
    if (previewPassword && !["/health/ready", "/health/live", "/health/process-rss", "/sandbox/health", "/bulletin/health/ready", "/bulletin/api/cron/tick", "/cave/health/ready"].includes(url.pathname) && !isPreviewAuthorized(request.headers.authorization, previewPassword)) {
      response.writeHead(401, { "www-authenticate": 'Basic realm="ApolloStation private preview", charset="UTF-8"', "cache-control": "no-store" });
      response.end("Private preview — sign in to continue.");
      return;
    }
    if (url.pathname === "/health/process-rss") {
      try {
        const parsed = JSON.parse(readFileSync(process.env.APOLLO_PROCESS_RSS_PATH || "/tmp/apollo-process-rss.json", "utf8"));
        if (!parsed || !Array.isArray(parsed.processes)) throw new Error("bad snapshot");
        const snapshot = { role: parsed.role ?? null, checkedAt: parsed.checkedAt ?? null, totalRssBytes: parsed.totalRssBytes ?? null, unknownRssCount: parsed.unknownRssCount ?? null,
          processes: parsed.processes.map((p:any) => ({ file: p?.file ?? null, pid: p?.pid ?? null, rssBytes: p?.rssBytes ?? null, heapCapMb: p?.heapCapMb ?? null })) };
        response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
        response.end(JSON.stringify({ service: "apollo-node-1", ...snapshot }));
      } catch {
        response.writeHead(503, { "content-type": "application/json", "cache-control": "no-store" });
        response.end(JSON.stringify({ error: "rss_snapshot_unavailable", service: "apollo-node-1", role: "node1" }));
      }
      return;
    }
    // Validate the browser origin before rewriting it for a loopback app.
    if (!["GET", "HEAD", "OPTIONS"].includes(request.method ?? "GET") && request.headers.origin) {
      let sameOrigin = false;
      try { const origin = new URL(request.headers.origin); sameOrigin = ["http:", "https:"].includes(origin.protocol) && origin.host === request.headers.host; } catch {}
      // Discord changes Host to the mapped Sprite while retaining its iframe
      // Origin. This public request route uses the configured Activity identity.
      const activityRequest=request.method==='POST'&&/^\/api\/watch\/broadcast\/(?:requests|rooms|control|youtube\/[A-Za-z0-9_-]{11}\/(?:audio|video))$/.test(url.pathname)&&activityOrigin!==undefined&&request.headers.origin===activityOrigin;
      // The public entrances at spacemountain.live and spmt.live are static
      // GitHub Pages pages; their sign-in forms post straight to the SPMT service, as
      // does the Apollo account page's own sign-in form on apollo-node-1.hostless.app. Allow
      // exactly that one cross-origin post through the guard — the service
      // enforces the same origin allowlist before setting any session cookie.
      // HTTP entrance variants stay allowed so a lapsed Pages certificate
      // cannot lock sign-in out; the form itself still posts to HTTPS Node 1.
      const entranceAuthRequest=request.method==='POST'&&url.pathname==='/v1/auth/browser-login'&&['https://spacemountain.live','http://spacemountain.live','https://www.spacemountain.live','http://www.spacemountain.live','https://spmt.live','http://spmt.live','https://www.spmt.live','http://www.spmt.live','https://apollo-node-1.hostless.app'].includes(request.headers.origin??'');
      // The development entrance (MT's order, main chat 2026-12-28 ~21:11 CST)
      // is a second form on those same entrance pages and on the shell's own
      // gate, posting to its own route. It gets the same entrance lane as the
      // browser sign-in above, scoped to its route only. The door's actual
      // check is the server-side name-and-password pair on the authority, so
      // this lane also admits the opaque/absent Origin an in-app browser can
      // send for a form post ("null"), for this route only — every other
      // route keeps the guard exactly as it was. (Walked failure this fixes:
      // the audit's door post from the entrance was refused by this guard
      // with cross_origin_request, 2026-12-28 ~22:18 CST.)
      const devDoorRequest=request.method==='POST'&&url.pathname==='/v1/auth/dev-door'&&(['https://spacemountain.live','http://spacemountain.live','https://www.spacemountain.live','http://www.spacemountain.live','https://spmt.live','http://spmt.live','https://www.spmt.live','http://www.spmt.live','https://apollo-node-1.hostless.app'].includes(request.headers.origin??'')||request.headers.origin===undefined||request.headers.origin==='null');
      // The static Lounge scene shell (spacemountain.live/lounge-scene/) is
      // decoupled from Node deploys; its panels report music/Stella advance
      // cross-origin. Those two lanes are unauthenticated by design (they can
      // only retire the exact head item after its min-age) and DSH enforces
      // the same static-origin allowlist before answering CORS.
      const loungeAdvanceRequest=request.method==='POST'&&LOUNGE_CORS_PATHS.has(url.pathname)&&LOUNGE_STATIC_ORIGINS.includes(request.headers.origin??'');
      // The Man Cave's face is a Hostless static site on its own origin
      // (MT ruling, 2026-12-28) and posts to the Cave back end under
      // /cave cross-origin. The Cave server enforces its own entrance
      // (the shared secret plus the identity token it issues) and sends
      // CORS headers for exactly that origin, so let its posts through
      // the guard — the same allowlist shape as the entrance lane above,
      // scoped to the Cave's own paths and that one origin.
      const caveSiteRequest=request.method==='POST'&&/^\/cave\/(enter|actions|session|leave)$/.test(url.pathname)&&request.headers.origin==='https://mt-man-cave.hostless.site';
      if (!sameOrigin&&!activityRequest&&!entranceAuthRequest&&!devDoorRequest&&!loungeAdvanceRequest&&!caveSiteRequest) return json(response, 403, { error: "cross_origin_request", message: "Open this action from the signed-in app." });
    }

    if(url.pathname === "/bulletin" || url.pathname.startsWith("/bulletin/")) {
      const access = await authorizeBulletinRequest(request, url.pathname, options.spmtOrigin, options.fetchImpl ?? fetch);
      if (!access.authorized) return json(response, access.status, { error: "bulletin_access_denied", message: access.reason });
      const path = url.pathname === "/bulletin" ? "/" : url.pathname.slice("/bulletin".length);
      return proxyDirect(request,response,"http://127.0.0.1:3210",path+url.search,false);
    }

    // MT Man Cave (MT ruling, 2026-12-28): proxied to the man-cave service
    // on loopback port 3211, mirroring the bulletin route — except no
    // Apollo session is required: the Cave has its own entrance (a shared
    // secret plus who you are entering as), because on Hostless nobody's
    // posting may depend on a Muse share or a signed-in account. The
    // private-preview password gate above still applies globally.
    if(url.pathname === "/cave" || url.pathname.startsWith("/cave/")) {
      const path = url.pathname === "/cave" ? "/" : url.pathname.slice("/cave".length);
      return proxyDirect(request,response,"http://127.0.0.1:3211",path+url.search,false);
    }

    if(request.method === "GET" && url.pathname === "/sandbox/health") {
      const fetchHealth = async (origin: string, path: string) => {
        try {
          const result = await (options.fetchImpl ?? fetch)(`${origin}${path}`, {signal: AbortSignal.timeout(5000), redirect: "manual"});
          return {ready: result.ok, detail: await result.json()};
        } catch { return {ready: false, detail: {error: "Health endpoint unavailable"}}; }
      };
      const [core, ...apps] = await Promise.all([
        fetchHealth(`http://127.0.0.1:${basePort}`, "/sandbox/health"),
        ...Object.entries(options.greenAppOrigins ?? {}).map(async ([appId, origin]) => ({appId, ...await fetchHealth(origin, "/health/ready")})),
      ]);
      const ready = core.ready && apps.every(app => app.ready);
      return json(response, ready ? 200 : 503, {...core.detail, ready, apps: Object.fromEntries(apps.map(({appId, ...health}) => [appId, health]))});
    }

    const shellAppId=(request.method==="GET"||request.method==="HEAD")?shellRedirectAppId(url.pathname,url.searchParams,request.headers.accept):undefined;
    if(shellAppId){const target=new URLSearchParams();target.set("app",shellAppId);for(const[key,value]of url.searchParams)target.append(key,value);response.writeHead(302,{location:`/?${target}`,"cache-control":"no-store"});response.end();return;}
    if(request.method==="GET"&&(url.pathname==="/apps/companion"||url.pathname==="/apps/mountainview")) { response.writeHead(302,{location:url.pathname==="/apps/companion"?"/downloads/companion":"/downloads/mountainview","cache-control":"no-store"}); response.end(); return; }
    if(SPMT_OVERLAY.test(url.pathname))return proxyDirect(request,response,options.spmtOrigin,url.pathname+url.search,true);
    if(NEBULA_RUNTIME.test(url.pathname)&&options.nebulaArcadeOrigin)return proxyDirect(request,response,options.nebulaArcadeOrigin,url.pathname+url.search,true);
    // Node 2 reaches the private SPMT authority through Node 1 public ingress.
    // Forward the complete versioned API, not just overlay endpoints.
    // The entrance sign-in and the development entrance are the SPMT API
    // calls whose Origin must reach the service unrewritten: the service
    // allowlists the public entrance origin itself before it issues the
    // browser session cookie. (The generic SPMT API proxy below rewrites
    // Origin to the loopback service origin, which the service's allowlist
    // refuses — that rewrite is what the door's post died on after passing
    // the guard, until the door joined this lane.)
    if(request.method==="POST"&&(url.pathname==="/v1/auth/browser-login"||url.pathname==="/v1/auth/dev-door"))return proxyDirect(request,response,options.spmtOrigin,url.pathname+url.search,false);
    if(SPMT_API.test(url.pathname))return proxyDirect(request,response,options.spmtOrigin,url.pathname+url.search,true);
    // One Discord Interactions Endpoint URL per app: verify once here and
    // dispatch HearMeOut (Node 2) vs DiscordStreamHub (Node 1) by command /
    // custom_id. Unconfigured (no valid DISCORD_PUBLIC_KEY) falls through to
    // the legacy HearMeOut forwarding below.
    if(url.pathname==='/api/discord/interactions'&&await handleDiscordInteractionsRouter(request,response,url,{publicKeyHex:options.discordPublicKeyHex,hearMeOutOrigin:options.greenAppOrigins?.hearmeout,discordStreamHubOrigin:options.greenAppOrigins?.['discord-stream-hub'],...(options.fetchImpl?{fetchImpl:options.fetchImpl}:{})}))return;
    // Donor lounge song-unavailable notice: exact donor path proxies to the
    // Chat Gateway loopback receiver on Node 2 (Bearer worker credential
    // enforced there). No Origin header on the worker fetch, so the
    // cross-origin guard above does not apply.
    // Donor card-pack render receiver: exact donor path proxies to DSH on
    // Node 1 (Bearer service credential enforced there, fail-closed).
    if((request.method==='POST'||request.method==='GET')&&url.pathname==='/api/internal/card-pack/render'&&options.greenAppOrigins?.['discord-stream-hub'])return proxyDirect(request,response,options.greenAppOrigins['discord-stream-hub'],url.pathname+url.search,false);
    if(request.method==='POST'&&url.pathname==='/api/internal/quackverse/enhance-animate'&&options.greenAppOrigins?.['discord-stream-hub'])return proxyDirect(request,response,options.greenAppOrigins['discord-stream-hub'],url.pathname+url.search,false);
    if(request.method==='POST'&&url.pathname==='/api/internal/hearmeout/lounge-song-unavailable')return proxyDirect(request,response,`http://127.0.0.1:${Number(process.env.LOUNGE_SONG_UNAVAILABLE_PORT??3217)}`,url.pathname,false);
    const activityPath = url.pathname === '/activity' || url.pathname === '/activity-lite' || url.pathname === '/watch' || url.pathname === '/lounge-media/player' || url.pathname === '/spotlight-media' || url.pathname.startsWith('/spotlight-media/') || url.pathname.startsWith('/api/spotlight-media/') || url.pathname === '/api/watch' || url.pathname.startsWith('/api/watch/') || url.pathname === '/api/internal/watch' || url.pathname.startsWith('/api/internal/watch/') || (url.pathname === '/' && url.searchParams.has('frame_id')) || /^\/api\/watch\/sessions\/[^/]+\/(?:state|broadcast\/[^/]+|screen\/[a-f0-9-]{36}\/[^/]+)$/.test(url.pathname) || url.pathname === '/api/discord/interactions';
    const app=activityPath?'hearmeout':greenAppForPath(url.pathname);if(app&&options.greenAppOrigins?.[app]){
      const path=url.pathname===`/health/${app}`?"/health/ready":url.pathname+url.search;
      // Lounge CORS lanes: the real browser Origin must reach DSH unrewritten
      // so its static-origin allowlist can echo it; every other green-app
      // request keeps the loopback rewrite.
      return proxyDirect(request,response,options.greenAppOrigins[app]!,path,!LOUNGE_CORS_PATHS.has(url.pathname),activityPath);
    }
    return proxyInner(request,response,basePort);
  }catch(error){if(!response.headersSent)json(response,500,{error:"parity_gateway_failure",message:error instanceof Error?error.message:"unknown error"});else response.destroy(error instanceof Error?error:undefined);}});
  const closeRtc=attachHearMeOutRtcProxy(outer,options.greenAppOrigins?.hearmeout);
  return{server:outer,async listen(){await base.listen();const address=base.server.address();if(!address||typeof address==="string")throw new Error("SpaceMountain parity base host did not bind a TCP port");basePort=address.port;await listen(outer,options.port??8080,options.host??"0.0.0.0");},async close(){closeRtc();if(outer.listening)await close(outer);await base.close();}};
}

function isPreviewAuthorized(header:string|undefined,password:string):boolean{
  if(!header?.startsWith("Basic "))return false;
  let decoded:string;
  try{decoded=Buffer.from(header.slice(6),"base64").toString("utf8");}catch{return false;}
  const separator=decoded.indexOf(":");
  if(separator<0||decoded.slice(0,separator)!=="owner")return false;
  const supplied=Buffer.from(decoded.slice(separator+1),"utf8"),expected=Buffer.from(password,"utf8");
  return supplied.byteLength===expected.byteLength&&timingSafeEqual(supplied,expected);
}
// Static Lounge scene shell origins + the read/advance lanes it may call
// cross-origin (mirrors LOUNGE_CORS_* in discord-stream-hub lounge-overlay).
const LOUNGE_STATIC_ORIGINS=['https://spacemountain.live','http://spacemountain.live','https://www.spacemountain.live','http://www.spacemountain.live','https://mtman1987.github.io'];
const LOUNGE_CORS_PATHS=new Set(['/apps/discord-stream-hub/api/lounge/state','/api/discord-stream-hub/lounge/state','/apps/discord-stream-hub/api/lounge/media','/api/discord-stream-hub/lounge/media','/apps/discord-stream-hub/api/lounge/media/advance','/api/discord-stream-hub/lounge/media/advance','/apps/discord-stream-hub/api/lounge/stella/advance','/api/discord-stream-hub/lounge/stella/advance']);
function greenAppForPath(pathname:string):GreenAppId|undefined{for(const appId of GREEN_APP_IDS)if(pathname===`/apps/${appId}`||pathname.startsWith(`/apps/${appId}/`)||pathname===`/api/${appId}`||pathname.startsWith(`/api/${appId}/`)||pathname===`/health/${appId}`)return appId;return undefined;}
// Apps live inside the Apollo shell (universal header, rocket dock, universal
// settings, workspace tray). A bare browser navigation to an app page must
// land in the shell with that app open instead of the raw standalone page
// the green-app proxy would otherwise serve. The shell iframe
// (surface=shell), explicit standalone popouts, APIs, overlays (e.g. the
// Lounge) and non-browser tooling keep routing to the app itself.
const SHELL_REDIRECT_APP_IDS=new Set(["streamweaver","nebula-arcade","hearmeout","discord-stream-hub"]);
export function shellRedirectAppId(pathname:string,searchParams:URLSearchParams,accept:string|undefined):string|undefined{
  const match=/^\/apps\/([^/]+)\/?$/.exec(pathname);
  if(!match||!SHELL_REDIRECT_APP_IDS.has(match[1]!))return undefined;
  if(searchParams.has("surface"))return undefined;
  if(!String(accept??"").includes("text/html"))return undefined;
  return match[1];
}
function proxyDirect(request:IncomingMessage,response:ServerResponse,originValue:string,path:string,rewriteOrigin:boolean,activity=false){
  const target=validateProxyOrigin(originValue);
  const headers={...request.headers};
  stripHopByHopHeaders(headers);
  headers.host=target.host;
  if(rewriteOrigin&&headers.origin)headers.origin=target.origin;
  const requestOptions={hostname:target.hostname.replace(/^\[|\]$/g,""),port:Number(target.port||(target.protocol==="https:"?443:80)),path,method:request.method,headers};
  const handleResponse=(incoming:import("node:http").IncomingMessage)=>{
    const responseHeaders={...incoming.headers};
    stripHopByHopHeaders(responseHeaders);
    if(activity)applyDiscordActivityHeaders(responseHeaders);
    response.writeHead(incoming.statusCode??502,responseHeaders);
    incoming.pipe(response);
  };
  const upstream=target.protocol==="https:"?httpsRequest(requestOptions,handleResponse):httpRequest(requestOptions,handleResponse);
  upstream.on("error",(error)=>response.headersSent?response.destroy(error):json(response,502,{error:"internal_proxy_unavailable",message:error.message}));
  request.pipe(upstream);
}
function validateProxyOrigin(originValue:string){
  const target=new URL(originValue);
  const loopback=["127.0.0.1","localhost","[::1]"].includes(target.hostname);
  if(target.username||target.password||target.search||target.hash||target.pathname!=="/")throw new Error("Parity proxy origins must be plain origins without credentials, paths, queries, or fragments");
  if(target.protocol!=="https:"&&!(target.protocol==="http:"&&loopback))throw new Error("Parity proxy targets must use HTTPS, or loopback HTTP for local development");
  return target;
}
// Discord Activities load in an iframe under *.discordsays.com. A
// same-origin CORP/COOP or X-Frame-Options on the proxied page makes
// Chromium refuse the frame outright (net::ERR_BLOCKED_BY_RESPONSE,
// MT 2026-12-22). Activity responses explicitly allow Discord framing.
export function applyDiscordActivityHeaders(headers:Record<string,string|string[]|number|undefined>){
  delete headers["x-frame-options"];
  delete headers["cross-origin-opener-policy"];
  delete headers["cross-origin-embedder-policy"];
  headers["cross-origin-resource-policy"]="cross-origin";
  headers["content-security-policy"]="frame-ancestors https://discord.com https://*.discord.com https://*.discordsays.com";
  headers["permissions-policy"]="camera=(self), microphone=(self), autoplay=(self), display-capture=(self), geolocation=(), payment=(), usb=(), serial=(), bluetooth=()";
}
export function stripHopByHopHeaders(headers:Record<string,string|string[]|number|undefined>){
  const connection=headers.connection;
  const connectionTokens=Array.isArray(connection)?connection.join(","):typeof connection==="string"?connection:"";
  for(const token of connectionTokens.split(",")){
    const name=token.trim().toLowerCase();
    if(name)delete headers[name];
  }
  for(const name of ["connection","keep-alive","proxy-authenticate","proxy-authorization","te","trailer","transfer-encoding","upgrade","proxy-connection"])delete headers[name];
}
function proxyInner(request:IncomingMessage,response:ServerResponse,port:number){
  if(!port)throw new Error("SpaceMountain parity base host is not ready");
  const headers={...request.headers};
  // The in-process hop is still an HTTP proxy boundary. Strip every hop-by-hop
  // header (including headers nominated by Connection), not just Connection.
  stripHopByHopHeaders(headers);
  const upstream=httpRequest({hostname:"127.0.0.1",port,path:request.url??"/",method:request.method,headers},(incoming)=>{
    const responseHeaders={...incoming.headers};
    stripHopByHopHeaders(responseHeaders);
    if(/[?&](?:frame_id|instance_id)=/.test(request.url??""))applyDiscordActivityHeaders(responseHeaders);
    response.writeHead(incoming.statusCode??502,responseHeaders);
    incoming.pipe(response);
  });
  upstream.on("error",(error)=>response.headersSent?response.destroy(error):json(response,502,{error:"base_host_unavailable",message:error.message}));
  request.pipe(upstream);
}
function listen(server:ReturnType<typeof createServer>,port:number,host:string){return new Promise<void>((done,reject)=>{server.once("error",reject);server.listen(port,host,()=>{server.off("error",reject);done();});});}function close(server:ReturnType<typeof createServer>){return new Promise<void>((done,reject)=>server.close((error)=>error?reject(error):done()));}function json(response:ServerResponse,status:number,value:unknown){const body=Buffer.from(JSON.stringify(value));response.writeHead(status,{"content-type":"application/json; charset=utf-8","content-length":String(body.byteLength),"cache-control":"no-store"});response.end(body);}

if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){const checked=validateIntegratedWebEnvironment(process.env);const host=createIntegratedSpaceMountainWebHost({spmtOrigin:checked.spmtOrigin,port:Number(process.env.PORT??8080),host:process.env.HOST??"0.0.0.0",buildSha:process.env.BUILD_SHA??"dev",...(process.env.HEARMEOUT_ACTIVITY_CLIENT_ID?{hearMeOutActivityClientId:process.env.HEARMEOUT_ACTIVITY_CLIENT_ID}:{}),...((process.env.DISCORD_PUBLIC_KEY??process.env.DSH_DISCORD_PUBLIC_KEY)?{discordPublicKeyHex:(process.env.DISCORD_PUBLIC_KEY??process.env.DSH_DISCORD_PUBLIC_KEY)!}:{}),...(checked.nebulaArcadeOrigin?{nebulaArcadeOrigin:checked.nebulaArcadeOrigin}:{}),...(checked.greenAppOrigins?{greenAppOrigins:checked.greenAppOrigins}:{}),...(checked.candidateManifest?{candidateManifest:checked.candidateManifest}:{})});await host.listen();}
