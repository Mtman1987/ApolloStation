import type {StellarSpeechPresence} from "@spmt/stellar-core";
import { AuthDeniedError } from "@spmt/auth-core";
import { isStreamWeaverWidget, streamWeaverWidgetSnapshot, renderStreamWeaverWidget, STREAMWEAVER_WIDGET_EVENT_TYPES } from "@spmt/streamweaver/dist/overlay-widgets.js";
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { ControlService } from "@spmt/control-core";

const MAX_RENDER_BYTES=8*1024*1024,MAX_BODY_BYTES=256*1024;
const ROOT_OUTPUT=/^\/o\/([A-Za-z0-9_-]{16,512})$/,CHILD_OUTPUT=/^\/o\/([A-Za-z0-9_-]{16,512})\/source\/([A-Za-z0-9._:@/-]{1,200})$/;
const TENANT_OUTPUT=/^\/t\/([A-Za-z0-9._:@-]{1,200})\/(public|personal)$/,TENANT_OUTPUT_CHILD=/^\/t\/([A-Za-z0-9._:@-]{1,200})\/(public|personal)\/source\/([A-Za-z0-9._:@/-]{1,200})$/;
const OVERLAY_BAY_APP="overlay-bay";
export interface SpmtOutputGatewayServiceV1{speechPresence?:StellarSpeechPresence;server:Server;listen?(port?:number,host?:string):Promise<void>;control:ControlService;authority:{getWorkspace(tenantId:string):unknown;listEvents?(tenantId:string,options:{type?:string;sourceAppId?:string;limit?:number}):Array<{id:string;sourceAppId:string;type:string;occurredAt?:string;createdAt?:string;payload:unknown}>};auth:{authorize(token:string,scope:string,tenantId?:string):{actorId:string}};close():Promise<void>;}
export interface SpmtOutputGatewayOptionsV1{port:number;host?:string;publicBaseUrl?:string;fetchImpl?:typeof fetch;}

export function createSpmtOutputGateway(service: SpmtOutputGatewayServiceV1, options: SpmtOutputGatewayOptionsV1) {
  const fetchImpl = options.fetchImpl ?? fetch;
  const publicBaseUrl = new URL(options.publicBaseUrl ?? "https://apollo-node-1.hostless.app");
  let innerPort = 0;
  const outer = createServer(async (request, response) => {
    try {
      const url = new URL(request.url ?? "/", "http://spmt-output.local");
      if (request.method === "POST" && url.pathname === "/v1/overlay/scenes/register") {
        requireSameOriginOrApi(request);
        return await registerScene(service, request, response, publicBaseUrl);
      }
      if (request.method === "GET" && url.pathname === "/v1/overlay/tenant-outputs") {
        return describeTenantOutputs(service, request, response, url, publicBaseUrl);
      }
      if ((request.method === "GET" || request.method === "HEAD") && !url.search && !url.hash) {
        const namedChild = TENANT_OUTPUT_CHILD.exec(url.pathname);
        if (namedChild) return await renderTenantSceneChild(service, request, response, namedChild[1]!, namedChild[2]! as TenantOutputName, decodeURIComponent(namedChild[3]!), fetchImpl, publicBaseUrl);
        const named = TENANT_OUTPUT.exec(url.pathname);
        if (named) return renderTenantScene(service, request, response, named[1]!, named[2]! as TenantOutputName, fetchImpl, publicBaseUrl);
        const child = CHILD_OUTPUT.exec(url.pathname);
        if (child) return await renderSceneChild(service, request, response, child[1]!, decodeURIComponent(child[2]!), fetchImpl);
        const root = ROOT_OUTPUT.exec(url.pathname);
        if (root) return await renderOpaqueOutput(service, request, response, root[1]!, fetchImpl);
      }
      return proxyToInner(request, response, innerPort);
    } catch (error) {
      const status = error instanceof GatewayError ? error.status : error instanceof AuthDeniedError ? 403 : 500;
      if (status === 500) console.error("SPMT output gateway request failed", { errorName: error instanceof Error ? error.name : "UnknownError" });
      if (!response.headersSent && request.headers.accept?.includes("text/html") && /^\/(?:t|o)\//.test(request.url ?? "")) return outputUnavailable(response, status);
      if (!response.headersSent) return json(response, status, {
        error: error instanceof GatewayError ? "invalid_request" : error instanceof AuthDeniedError ? "forbidden" : "output_gateway_failure",
        message: error instanceof AuthDeniedError ? "Overlay access denied" : error instanceof GatewayError ? error.message : "Output gateway failed",
      });
      response.destroy(error instanceof Error ? error : undefined);
    }
  });
  return {
    server: outer,
    async listen() {
      // Use the service lifecycle instead of binding its raw HTTP server.
      // service.listen() performs the idempotent Turso-to-SQLite hydration before
      // the authority accepts traffic. Bind it privately on an ephemeral port.
      if (service.listen) await service.listen(0, "127.0.0.1");
      else await listenServer(service.server, 0, "127.0.0.1");
      const address = service.server.address();
      if (!address || typeof address === "string") throw new Error("SPMT inner service did not bind a TCP port");
      innerPort = address.port;
      await listenServer(outer, options.port, options.host ?? "0.0.0.0");
    },
    async close() {
      if (outer.listening) await closeServer(outer);
      await service.close();
    },
  };
}

type TenantOutputName="public"|"personal";
function outputSceneId(workspaceValue:unknown,output:TenantOutputName){const workspace=record(workspaceValue);if(!workspace)return"";const publicId=String(workspace.activePublicOverlaySceneId??workspace.activeOverlaySceneId??"");return output==="public"?publicId:String(workspace.activePersonalOverlaySceneId??publicId);}
function outputUrl(base:URL,tenantId:string,output:TenantOutputName){return new URL(`/t/${encodeURIComponent(tenantId)}/${output}`,base).toString();}
function describeTenantOutputs(service:SpmtOutputGatewayServiceV1,request:IncomingMessage,response:ServerResponse,url:URL,base:URL){const tenantId=text(request.headers["x-spmt-tenant"]??url.searchParams.get("tenantId"),"tenantId",200),token=accessToken(request);if(!token)throw new GatewayError(401,"Authentication is required");service.auth.authorize(token,"workspace:read",tenantId);const workspace=service.authority.getWorkspace(tenantId),publicSceneId=outputSceneId(workspace,"public"),personalSceneId=outputSceneId(workspace,"personal");return json(response,200,{schemaVersion:1,tenantId,editorUrl:new URL("/?view=workspace",base).toString(),public:{name:"public",sceneId:publicSceneId||null,url:outputUrl(base,tenantId,"public")},personal:{name:"personal",sceneId:personalSceneId||null,enabled:record(workspace)?.personalOverlayEnabled!==false,url:outputUrl(base,tenantId,"personal")},revision:record(workspace)?.revision});}
function authorizeTenantOutput(service:SpmtOutputGatewayServiceV1,request:IncomingMessage,tenantId:string,output:TenantOutputName){if(output==="public")return undefined;const token=accessToken(request);if(!token)throw new GatewayError(401,"Sign in to view the Personal overlay");return service.auth.authorize(token,"workspace:read",tenantId).actorId;}
function namedScene(service:SpmtOutputGatewayServiceV1,tenantId:string,output:TenantOutputName,request?:IncomingMessage,publicBaseUrl?:URL){
  // Saved/active scene always wins. Only the public 24/7 Lounge tenant gets a
  // synthesized populated scene when nothing is saved/active (or the active
  // id dangles): an empty transparent public output blacked out the live
  // Restream browser source even though the 24/7 preset exists in OverlayBay.
  const origin=requestOrigin(request,publicBaseUrl);
  const fallback=()=>{if(output!=="public"||tenantId!=="spacemountainlive")return undefined;ensureLoungeWidgets(service,tenantId,registrationOrigin(origin,publicBaseUrl));return synthesizedLoungeScene(tenantId,registrationOrigin(origin,publicBaseUrl));};
  let workspace:unknown;try{workspace=service.authority.getWorkspace(tenantId);}catch{return fallback();}
  const sceneId=outputSceneId(workspace,output);
  if(output==="personal"&&record(workspace)?.personalOverlayEnabled===false)return undefined;
  if(!sceneId)return fallback();
  let scene:Record<string,unknown>;try{scene=findScene(workspace,sceneId);}catch{return fallback();}
  // MT's saved 24/7 scene is the bare template (Starfield + Neon frame only,
  // editor: "Installed apps have not registered widgets yet"). A bare saved
  // scene must not blank the live picture: keep its starfield/frame and merge
  // in the synthesized Lounge panels + Athena. Any saved widget/web source
  // means MT customized it — saved scene then wins untouched.
  if(output==="public"&&tenantId==="spacemountainlive"){
    const sources=(Array.isArray(scene.sources)?scene.sources:[]).map(record).filter(Boolean) as Record<string,unknown>[];
    if(sources.length>0&&sources.every((source)=>["video","frame"].includes(String(source.kind??"")))){
      ensureLoungeWidgets(service,tenantId,registrationOrigin(origin,publicBaseUrl));
      const synth=synthesizedLoungeScene(tenantId,registrationOrigin(origin,publicBaseUrl)),synthSources=(synth.sources as Record<string,unknown>[]).filter((source)=>source.kind==="widget");
      const ids=new Set(sources.map((source)=>String(source.id)));
      return{...scene,sources:[...sources,...synthSources.filter((source)=>!ids.has(String(source.id)))]};
    }
  }
  return scene;
}
function requestOrigin(request:IncomingMessage|undefined,publicBaseUrl:URL|undefined){
  const host=String(request?.headers.host??"").trim();
  if(host&&/^[A-Za-z0-9.-]+(?::\d+)?$/.test(host)){
    const forwarded=String(request?.headers["x-forwarded-proto"]??"").split(",")[0]!.trim();
    const proto=forwarded==="http"||forwarded==="https"?forwarded:(/^(?:127\.0\.0\.1|localhost)(?::\d+)?$/.test(host)?"http":"https");
    return `${proto}://${host}`;
  }
  return (publicBaseUrl??new URL("https://apollo-node-1.hostless.app")).origin;
}
// Deterministic mirror of createBroadcastOverlayScene (apps/spacemountain/src/
// overlay-scenes.ts): starfield + Lounge panel widgets in the broadcast slots
// + Athena overlapping the main stage + neon frame. Source ids are stable so
// child routes resolve across restarts/deploys.
const LOUNGE_247_PANELS=[["main","Lounge main stage",2.5,4.5,69.5,67],["now","Lounge now streaming",75.5,4.5,22,7.5],["music","Lounge music lane",75.5,16,22,24],["chat","Space Mountain chat / Top 5",75.5,44,22,49],["tag","ChatTag stats",2.5,76,21,17],["creator0","Live creator card 1",26.75,76,21,17],["creator1","Live creator card 2",51,76,21,17]] as const;
function synthesizedLoungeScene(tenantId:string,origin:string):Record<string,unknown>{
  const panel=(name:string)=>`${origin}/apps/discord-stream-hub/overlay/lounge?tenant=${encodeURIComponent(tenantId)}&panel=${name}`;
  const widget=(id:string,name:string,x:number,y:number,width:number,height:number,zIndex:number,panelName:string)=>({schemaVersion:1,id,name,kind:"widget",x,y,width,height,zIndex,visible:true,locked:false,opacity:1,interactive:panelName==="main",parallax:0,config:{appId:"discord-stream-hub",widgetId:`lounge-${panelName}`,rendererUrl:panel(panelName),tenantId,panel:panelName,synthesized247:true}});
  return{schemaVersion:1,id:"lounge-247-synthesized",name:"24/7 Channel",canvasWidth:1920,canvasHeight:1080,sources:[
    {schemaVersion:1,id:"lounge-247-starfield",name:"Starfield",kind:"video",x:0,y:0,width:100,height:100,zIndex:0,visible:true,locked:true,opacity:1,interactive:false,parallax:0,config:{url:"/assets/overlay-bay/starfield-pingpong.mp4",fit:"cover",loop:true,muted:true}},
    ...LOUNGE_247_PANELS.map(([panelName,name,x,y,width,height])=>widget(`lounge-247-${panelName}`,name,x,y,width,height,10,panelName)),
    widget("lounge-247-athena","Athena host",1,36,16,42,15,"athena"),
    {schemaVersion:1,id:"lounge-247-frame",name:"Neon broadcast frame",kind:"frame",x:0,y:0,width:100,height:100,zIndex:20,visible:true,locked:true,opacity:1,interactive:false,parallax:0,config:{preset:"broadcast-v1",accent:"#21e6ff",secondary:"#7557ff"}},
  ]};
}
function registrationOrigin(origin:string,publicBaseUrl:URL|undefined){try{const host=new URL(origin).hostname;if(["127.0.0.1","localhost","::1"].includes(host)&&publicBaseUrl)return publicBaseUrl.origin;}catch{/* keep origin */}return origin;}
const loungeWidgetsEnsured=new Set<string>();
function ensureLoungeWidgets(service:SpmtOutputGatewayServiceV1,tenantId:string,origin:string){
  // Editor said "Installed apps have not registered widgets yet": register the
  // Lounge panel widgets for this tenant (once per process/origin) so they
  // appear in OverlayBay. Best-effort: public output must never fail on this.
  const key=`${tenantId}|${origin}`;if(loungeWidgetsEnsured.has(key))return;
  try{
    const control=service.control as unknown as Record<string,(...args:never[])=>unknown>;
    if(typeof control.registerOverlayWidget!=="function")return;
    try{(control.getApp as (id:string)=>unknown)("discord-stream-hub");}
    catch{(control.registerApp as (app:Record<string,unknown>)=>unknown)({appId:"discord-stream-hub",name:"Discord Stream Hub",description:"SpaceMountain Lounge overlay panels and Athena host.",version:"1.0.0",launchUrl:`${origin}/apps/discord-stream-hub/overlay/lounge?tenant=${encodeURIComponent(tenantId)}`,allowedScopes:[],surfaces:["overlay"],status:"active"});}
    const installs=(control.listInstalls as (t:string)=>Array<{appId:string;enabled:boolean}>)(tenantId);
    if(!installs.some((item)=>item.appId==="discord-stream-hub"&&item.enabled))(control.installApp as (t:string,a:string,s:string[])=>unknown)(tenantId,"discord-stream-hub",[]);
    // Skip panels already registered (e.g. by the lazy first-party ensure
    // on widget list): re-registering here with the render request's origin
    // would churn renderer URLs between origins on every process restart.
    let registered=new Set<string>();
    try{registered=new Set((control.listOverlayWidgets as (t:string,a:string)=>Array<{manifest:{widgetId:string}}>)(tenantId,"discord-stream-hub").map((widget)=>widget.manifest.widgetId));}catch{/* fall through and register */}
    for(const [panelName,name] of [...LOUNGE_247_PANELS.map(([panelName,name])=>[panelName,name] as const),["athena","Athena host"] as const]){
      if(registered.has(`lounge-${panelName}`))continue;
      (control.registerOverlayWidget as (input:Record<string,unknown>)=>unknown)({tenantId,manifest:{schemaVersion:1,appId:"discord-stream-hub",widgetId:`lounge-${panelName}`,title:name,kind:"native",rendererUrl:`${origin}/apps/discord-stream-hub/overlay/lounge?tenant=${encodeURIComponent(tenantId)}&panel=${panelName}`,requiredScopes:[],supportsAudio:panelName==="main"||panelName==="music",supportsInteraction:panelName==="main"}});
    }
    loungeWidgetsEnsured.add(key);
  }catch{/* registration is best-effort; synthesized scene still renders */}
}
function renderTenantScene(service:SpmtOutputGatewayServiceV1,request:IncomingMessage,response:ServerResponse,tenantId:string,output:TenantOutputName,_fetchImpl:typeof fetch,publicBaseUrl?:URL){authorizeTenantOutput(service,request,tenantId,output);const scene=namedScene(service,tenantId,output,request,publicBaseUrl);if(!scene)return emptyScene(response,output);return sceneHtml(response,scene,`/t/${encodeURIComponent(tenantId)}/${output}/source`);}
async function renderTenantSceneChild(service:SpmtOutputGatewayServiceV1,request:IncomingMessage,response:ServerResponse,tenantId:string,output:TenantOutputName,sourceId:string,fetchImpl:typeof fetch,publicBaseUrl?:URL){const viewerUserId=authorizeTenantOutput(service,request,tenantId,output),scene=namedScene(service,tenantId,output,request,publicBaseUrl);if(!scene)return outputUnavailable(response);return renderNamedSource(service,request,response,tenantId,output,scene,sourceId,fetchImpl,viewerUserId);}

async function registerScene(service:SpmtOutputGatewayServiceV1,request:IncomingMessage,response:ServerResponse,publicBaseUrl:URL){const body=await readJson(request),tenantId=text(body.tenantId,"tenantId",200),sceneId=text(body.sceneId,"sceneId",200),token=accessToken(request);if(!token)throw new GatewayError(401,"Authentication is required");service.auth.authorize(token,"overlay:outputs:write",tenantId);const scene=findScene(service.authority.getWorkspace(tenantId),sceneId);ensureOverlayBayApp(service.control,tenantId,publicBaseUrl);const widget=service.control.registerOverlayWidget({tenantId,manifest:{schemaVersion:1,appId:OVERLAY_BAY_APP,widgetId:`scene:${sceneId}`,title:String(scene.name||"Overlay Bay Scene").slice(0,160),kind:"native",rendererUrl:new URL(`/_internal/overlay-scene/${encodeURIComponent(sceneId)}`,publicBaseUrl).toString(),requiredScopes:[],supportsAudio:true,supportsInteraction:true}});return json(response,200,{widget});}
function ensureOverlayBayApp(control:ControlService,tenantId:string,publicBaseUrl:URL){control.registerApp({appId:OVERLAY_BAY_APP,name:"Overlay Bay",description:"SpaceMountain canonical overlay composition and browser-source runtime.",version:"1.0.1",launchUrl:new URL("/?view=workspace",publicBaseUrl).toString(),allowedScopes:[],surfaces:["overlay"],status:"active"});const installed=control.listInstalls(tenantId).find((item)=>item.appId===OVERLAY_BAY_APP&&item.enabled);if(!installed)control.installApp(tenantId,OVERLAY_BAY_APP,[]);}
async function renderOpaqueOutput(service:SpmtOutputGatewayServiceV1,request:IncomingMessage,response:ServerResponse,token:string,fetchImpl:typeof fetch){let resolution;try{resolution=service.control.resolveOverlayOutputToken(token);}catch{return outputUnavailable(response);}if(resolution.principal.appId===OVERLAY_BAY_APP&&resolution.principal.widgetId.startsWith("scene:")){let scene:Record<string,unknown>;try{scene=findScene(service.authority.getWorkspace(resolution.principal.tenantId),resolution.principal.widgetId.slice(6));}catch{return outputUnavailable(response);}return sceneHtml(response,scene,`/o/${encodeURIComponent(token)}/source`);}return fetchRenderer(service,request,response,resolution.rendererUrl,resolution.principal,fetchImpl);}
async function renderSceneChild(service:SpmtOutputGatewayServiceV1,request:IncomingMessage,response:ServerResponse,token:string,sourceId:string,fetchImpl:typeof fetch){let resolution;try{resolution=service.control.resolveOverlayOutputToken(token);}catch{return outputUnavailable(response);}if(resolution.principal.appId!==OVERLAY_BAY_APP||!resolution.principal.widgetId.startsWith("scene:"))return outputUnavailable(response);let scene:Record<string,unknown>;try{scene=findScene(service.authority.getWorkspace(resolution.principal.tenantId),resolution.principal.widgetId.slice(6));}catch{return outputUnavailable(response);}const source=(Array.isArray(scene.sources)?scene.sources:[]).map(record).find((candidate)=>candidate?.id===sourceId),item=record(source);if(!item||item.visible===false)return outputUnavailable(response);const config=record(item.config)??{},kind=String(item.kind??"");let rendererUrl="",appId="",widgetId="";
  if(kind==="nebula"&&typeof config.mixId==="string"){try{const app=service.control.getApp("nebula-arcade"),target=new URL("/apps/nebula-arcade",new URL(app.launchUrl).origin);target.searchParams.set("surface","overlay");target.searchParams.set("mix",config.mixId);rendererUrl=target.toString();appId="nebula-arcade";widgetId=`game-mix:${config.mixId}`;}catch{return outputUnavailable(response);}}
  else{appId=typeof config.appId==="string"?config.appId:"";widgetId=typeof config.widgetId==="string"?config.widgetId:"";rendererUrl=registeredRendererUrl(service,resolution.principal.tenantId,appId,widgetId)||configRendererUrl(config.rendererUrl);}
  if(!rendererUrl)return outputUnavailable(response);return fetchRenderer(service,request,response,rendererUrl,{...resolution.principal,appId:appId||resolution.principal.appId,widgetId:widgetId||sourceId},fetchImpl);}
async function renderNamedSource(service:SpmtOutputGatewayServiceV1,request:IncomingMessage,response:ServerResponse,tenantId:string,output:TenantOutputName,scene:Record<string,unknown>,sourceId:string,fetchImpl:typeof fetch,viewerUserId?:string){const source=(Array.isArray(scene.sources)?scene.sources:[]).map(record).find((candidate)=>candidate?.id===sourceId),item=record(source);if(!item||item.visible===false)return outputUnavailable(response);const config=record(item.config)??{},kind=String(item.kind??"");let rendererUrl="",appId="",widgetId="";
  if(kind==="nebula"&&typeof config.mixId==="string"){try{const app=service.control.getApp("nebula-arcade"),target=new URL("/apps/nebula-arcade",new URL(app.launchUrl).origin);target.searchParams.set("surface","overlay");target.searchParams.set("mix",config.mixId);rendererUrl=target.toString();appId="nebula-arcade";widgetId=`game-mix:${config.mixId}`;}catch{return outputUnavailable(response);}}
  else{appId=typeof config.appId==="string"?config.appId:"";widgetId=typeof config.widgetId==="string"?config.widgetId:"";rendererUrl=registeredRendererUrl(service,tenantId,appId,widgetId)||configRendererUrl(config.rendererUrl);}
  if(!rendererUrl)return outputUnavailable(response);
  if(config.synthesized247===true){if(!/^(?:https?:\/\/[^\/]+)?\/apps\/discord-stream-hub\/overlay\/lounge\?tenant=[A-Za-z0-9._:@-]+&panel=[a-z0-9]+$/.test(rendererUrl))return outputUnavailable(response);const panelPath=rendererUrl.replace(/^https?:\/\/[^\/]+/,"");const body=Buffer.from(`<!doctype html><html><head><meta charset="utf-8"><title>Lounge panel</title><style>html,body{margin:0;width:100%;height:100%;overflow:hidden;background:transparent;color-scheme:only light}iframe{width:100%;height:100%;border:0;background:transparent}</style></head><body><iframe src="${escapeHtml(panelPath)}" allow="autoplay; microphone; camera" referrerpolicy="no-referrer"></iframe></body></html>`);response.writeHead(200,{"content-type":"text/html; charset=utf-8","content-length":String(body.byteLength),"cache-control":"no-store","x-content-type-options":"nosniff","referrer-policy":"no-referrer"});response.end(request.method==="HEAD"?undefined:body);return;}
  return fetchRenderer(service,request,response,rendererUrl,{grantId:`tenant-output:${output}`,tenantId,appId:appId||OVERLAY_BAY_APP,widgetId:widgetId||sourceId,...(viewerUserId?{viewerUserId}:{})},fetchImpl);}
async function fetchRenderer(service:SpmtOutputGatewayServiceV1,request:IncomingMessage,response:ServerResponse,rendererValue:string,principal:{grantId:string;tenantId:string;appId:string;widgetId:string;viewerUserId?:string},fetchImpl:typeof fetch){if(principal.appId==="streamweaver"&&isStreamWeaverWidget(principal.widgetId)){
  if(!service.authority.listEvents||!service.control.listInstalls(principal.tenantId).some(item=>item.appId==="streamweaver"&&item.enabled))return outputUnavailable(response);
  const wantsJson=(request.headers.accept??"").includes("application/json");
  if(wantsJson){if(principal.widgetId==="tts-player")service.speechPresence?.touch(principal.tenantId,request.headers["x-spmt-listener-id"],principal.widgetId,request.headers["x-spmt-listener-state"],request.headers["x-spmt-listener-event"]);const events=STREAMWEAVER_WIDGET_EVENT_TYPES.flatMap(type=>service.authority.listEvents!(principal.tenantId,{type,sourceAppId:type.startsWith("commlink.")?"commlink":type.startsWith("stellar.")?"stellar-core":"streamweaver",limit:50}));return json(response,200,streamWeaverWidgetSnapshot(events,undefined,principal.widgetId));}
  const body=Buffer.from(renderStreamWeaverWidget(principal.widgetId));response.writeHead(200,{"content-type":"text/html; charset=utf-8","cache-control":"no-store","x-content-type-options":"nosniff","referrer-policy":"no-referrer"});response.end(request.method==="HEAD"?undefined:body);return;
}let renderer:URL;try{renderer=new URL(rendererValue);}catch{return outputUnavailable(response);}if(!["https:","http:"].includes(renderer.protocol)||renderer.username||renderer.password||renderer.hash)return outputUnavailable(response);const headers=new Headers({accept:request.headers.accept??"text/html,application/xhtml+xml,*/*;q=0.8","x-spmt-overlay-grant":principal.grantId,"x-spmt-overlay-tenant":principal.tenantId,"x-spmt-overlay-app":principal.appId,"x-spmt-overlay-widget":principal.widgetId});if(principal.viewerUserId)headers.set("x-spmt-overlay-viewer",principal.viewerUserId);let upstream:Response;try{upstream=await fetchImpl(renderer,{method:request.method==="HEAD"?"HEAD":"GET",headers,redirect:"manual",signal:AbortSignal.timeout(10000)});}catch{return outputUnavailable(response);}if(!upstream.ok)return outputUnavailable(response,upstream.status>=400?upstream.status:502);const contentType=upstream.headers.get("content-type")??"text/html; charset=utf-8";if(!/^(?:text\/html|application\/xhtml\+xml)(?:;|$)/i.test(contentType))return outputUnavailable(response,502);const original=request.method==="HEAD"?Buffer.alloc(0):await limitedBody(upstream,MAX_RENDER_BYTES),body=request.method==="HEAD"?original:transparentRendererCanvas(original),outgoing:Record<string,string>={"content-type":upstream.headers.get("content-type")??"text/html; charset=utf-8","content-length":String(body.byteLength),"cache-control":"no-store","x-content-type-options":"nosniff","referrer-policy":"no-referrer"};for(const name of["cross-origin-resource-policy","permissions-policy"]){const value=upstream.headers.get(name);if(value)outgoing[name]=value;}response.writeHead(upstream.ok?upstream.status:502,outgoing);response.end(body);}

// The renderer owns its artwork; the browser-source canvas stays transparent.
// Explicit schemes on BOTH iframe and document avoid Chrome's opaque mismatch canvas.
const OVERLAY_CANVAS_CSS="html:root,html:root>body{background:transparent!important;color-scheme:only light!important}";
function transparentRendererCanvas(body:Buffer){const html=body.toString("utf8"),style=`<style data-spmt-overlay-canvas="">${OVERLAY_CANVAS_CSS}</style>`;return Buffer.from(/<\/head\s*>/i.test(html)?html.replace(/<\/head\s*>/i,style+"</head>"):style+html);}

function sceneHtml(response:ServerResponse,scene:Record<string,unknown>,childPrefix:string){const sources=(Array.isArray(scene.sources)?scene.sources:[]).map(record).filter((item):item is Record<string,unknown>=>Boolean(item)).filter((item)=>item.visible!==false).sort((a,b)=>Number(a.zIndex??0)-Number(b.zIndex??0)),body=sources.map((source)=>renderSource(source,childPrefix)).join(""),html=`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(String(scene.name??"Overlay Bay"))}</title><style>*{box-sizing:border-box}html,body{width:100%;height:100%;margin:0;overflow:hidden;background:transparent;color-scheme:only light}.source{position:absolute;overflow:hidden;transform:translateZ(0)}.source iframe{background:transparent;color-scheme:only light}.source iframe,.source img,.source video{width:100%;height:100%;border:0;object-fit:contain}.source-frame{pointer-events:none;overflow:visible}.broadcast-frame{position:absolute;inset:0}.broadcast-frame i{position:absolute;border:clamp(2px,.16vw,4px) solid var(--frame-accent);border-radius:clamp(8px,.8vw,18px);background:linear-gradient(165deg,#7557ff2e,#2a10604d);box-shadow:0 0 4px #fff,0 0 12px var(--frame-accent),0 0 28px var(--frame-secondary),inset 0 0 14px var(--frame-accent)}.source-text{white-space:pre-wrap;color:white;font:700 clamp(14px,2vw,42px)/1.2 system-ui;text-shadow:0 2px 8px #000}.source-inert{background:transparent}</style></head><body>${body}</body></html>`,encoded=Buffer.from(html);response.writeHead(200,{"content-type":"text/html; charset=utf-8","content-length":String(encoded.byteLength),"cache-control":"no-store","x-content-type-options":"nosniff","referrer-policy":"no-referrer","content-security-policy":"frame-src 'self' https:; img-src 'self' https: data:; media-src 'self' https:; object-src 'none'; base-uri 'none'"});response.end(encoded);}
function renderSource(source:Record<string,unknown>,childPrefix:string){const kind=String(source.kind??"widget"),config=record(source.config)??{},interactive=source.interactive===true&&kind!=="frame",style=`left:${percent(source.x)}%;top:${percent(source.y)}%;width:${percent(source.width)}%;height:${percent(source.height)}%;opacity:${bounded(source.opacity,0,1,1)};z-index:${Math.max(0,Math.floor(Number(source.zIndex??0)))};pointer-events:${interactive?"auto":"none"}`;if(kind==="text"||kind==="alert"||kind==="ticker"||kind==="links"||kind==="weather")return`<div class="source source-text" style="${style}">${escapeHtml(String(config.text??source.name??""))}</div>`;if(kind==="image"&&safeSourceUrl(config.url,true))return`<div class="source" style="${style}"><img src="${escapeHtml(safeSourceUrl(config.url,true)!)}" alt="" referrerpolicy="no-referrer" draggable="false"></div>`;if(kind==="video"&&safeSourceUrl(config.url)){const fit=config.fit==="contain"?"contain":"cover";const videoUrl=config.url==="/assets/overlay-bay/starfield-clean.mp4"?"/assets/overlay-bay/starfield-pingpong.mp4":safeSourceUrl(config.url)!;return`<div class="source" style="${style}"><video src="${escapeHtml(videoUrl)}" style="object-fit:${fit}" autoplay muted loop playsinline preload="auto" referrerpolicy="no-referrer"></video></div>`;}if(kind==="frame")return renderBroadcastFrame(style,config);if(kind==="web"&&safeSourceUrl(config.url))return`<div class="source" style="${style}"><iframe src="${escapeHtml(safeSourceUrl(config.url)!)}" title="${escapeHtml(String(source.name??"Web source"))}" sandbox="${interactive?"allow-scripts allow-forms allow-popups":"allow-scripts"}" referrerpolicy="no-referrer"></iframe></div>`;if((kind==="widget"||kind==="nebula"||kind==="xbox")&&(kind==="nebula"||typeof config.rendererUrl==="string"||(typeof config.appId==="string"&&typeof config.widgetId==="string"))){const src=`${childPrefix}/${encodeURIComponent(String(source.id))}`;const allow=["autoplay",...(config.allowMicrophone===true?["microphone"]:[]),...(config.allowCamera===true?["camera"]:[])].join("; ");return`<div class="source" data-source-id="${escapeHtml(String(source.id))}" style="${style}"><iframe src="${escapeHtml(src)}" title="${escapeHtml(String(source.name??kind))}" allow="${allow}" referrerpolicy="no-referrer"></iframe></div>`;}return inertSource(kind,style);}
function inertSource(kind:string,style:string){return`<div class="source source-inert" data-source-kind="${escapeHtml(kind)}" aria-hidden="true" style="${style}"></div>`;}
function renderBroadcastFrame(style:string,config:Record<string,unknown>){const accent=hexColor(config.accent,"#21e6ff"),secondary=hexColor(config.secondary,"#7557ff"),slots=[["main",2.5,4.5,69.5,67],["alerts",75.5,4.5,22,7.5],["media",75.5,16,22,24],["activity",75.5,44,22,49],["stats",2.5,76,21,17],["shoutouts",26.75,76,21,17],["games",51,76,21,17]] as const;return`<div class="source source-frame" style="${style};--frame-accent:${accent};--frame-secondary:${secondary}"><div class="broadcast-frame">${slots.map(([name,x,y,width,height])=>`<i data-slot="${name}" style="left:${x}%;top:${y}%;width:${width}%;height:${height}%"></i>`).join("")}</div></div>`;}

// Scene config is tenant-authored JSON, so output roads never trust it raw:
// a registered widget manifest (validated HTTPS at registration) wins over a
// config rendererUrl, and an unregistered config renderer may only be fetched
// server-side over HTTPS to a public host (or http://localhost for local
// development, mirroring the manifest rule). Private, loopback, link-local,
// and reserved literal hosts are refused; DNS names are not resolved here.
function registeredRendererUrl(service:SpmtOutputGatewayServiceV1,tenantId:string,appId:string,widgetId:string){if(!appId||!widgetId)return"";try{return service.control.listOverlayWidgets(tenantId,appId).find((candidate)=>candidate.manifest.widgetId===widgetId)?.manifest.rendererUrl??"";}catch{return"";}}
function configRendererUrl(value:unknown){if(typeof value!=="string")return"";let url:URL;try{url=new URL(value);}catch{return"";}if(url.username||url.password||url.hash)return"";if(url.protocol==="http:"&&url.hostname==="localhost")return url.toString();if(url.protocol!=="https:"||privateHost(url.hostname))return"";return url.toString();}
function privateHost(hostname:string){const host=hostname.toLowerCase().replace(/^\[|\]$/g,"");if(host==="localhost"||host.endsWith(".localhost")||host.endsWith(".local")||host.endsWith(".internal")||host==="::1"||host==="::"||host.startsWith("fe80:")||host.startsWith("fc")&&host.includes(":")||host.startsWith("fd")&&host.includes(":"))return true;const parts=host.split(".");if(parts.length!==4||parts.some((part)=>!/^\d{1,3}$/.test(part)))return false;const a=Number(parts[0]),b=Number(parts[1]);return a===0||a===10||a===127||a>=240||(a===100&&b>=64&&b<=127)||(a===169&&b===254)||(a===172&&b>=16&&b<=31)||(a===192&&b===168)||(a===192&&b===0)||(a===198&&(b===18||b===19));}
// Browser-source document embeds only HTTPS or same-origin relative source
// URLs (plus data:image for image sources), with no credentials and no
// private, loopback, link-local, or reserved literal hosts, so a scene
// cannot make OBS reach the streamer's private network. Anything else
// renders as the transparent inert source instead. DNS names are not
// resolved here, matching the config-renderer rule above.
function safeSourceUrl(value:unknown,allowDataImage=false){if(typeof value!=="string")return undefined;const url=value.trim();if(!url||/[\s\0]/.test(url))return undefined;if(allowDataImage&&/^data:image\/(?:png|jpeg|gif|webp|svg\+xml)[;,]/i.test(url))return url;if(/^\/(?!\/)/.test(url)||/^\.\.?\//.test(url))return url;let parsed:URL;try{parsed=new URL(url);}catch{return undefined;}if(parsed.protocol!=="https:"||parsed.username||parsed.password||privateHost(parsed.hostname))return undefined;return parsed.toString();}
function findScene(workspaceValue:unknown,sceneId:string){const workspace=record(workspaceValue);if(!workspace)throw new GatewayError(404,"Workspace not found");const scene=(Array.isArray(workspace.overlayScenes)?workspace.overlayScenes:[]).map(record).find((item)=>item?.id===sceneId);if(!scene)throw new GatewayError(404,"Overlay scene not found");return scene;}
function proxyToInner(request:IncomingMessage,response:ServerResponse,port:number){if(!port)throw new Error("SPMT inner service is not ready");const headers={...request.headers};delete headers.connection;const upstream=httpRequest({hostname:"127.0.0.1",port,path:request.url??"/",method:request.method,headers},(incoming)=>{response.writeHead(incoming.statusCode??502,incoming.headers);incoming.pipe(response);});upstream.on("error",(error)=>response.headersSent?response.destroy(error):json(response,502,{error:"spmt_inner_unavailable",message:error.message}));request.pipe(upstream);}
async function readJson(request:IncomingMessage){const chunks:Buffer[]=[];let total=0;for await(const chunk of request){const part=Buffer.isBuffer(chunk)?chunk:Buffer.from(chunk);total+=part.byteLength;if(total>MAX_BODY_BYTES)throw new GatewayError(413,"Request body is too large");chunks.push(part);}let value:unknown;try{value=JSON.parse(Buffer.concat(chunks).toString("utf8"));}catch{throw new GatewayError(400,"A JSON object is required");}if(!record(value))throw new GatewayError(400,"A JSON object is required");return value as Record<string,unknown>;}
async function limitedBody(response:Response,maximum:number){const declared=Number(response.headers.get("content-length")??0);if(declared>maximum)throw new Error("Overlay renderer response is too large");if(!response.body)return Buffer.alloc(0);const reader=response.body.getReader(),chunks:Buffer[]=[];let total=0;while(true){const{done,value}=await reader.read();if(done)break;total+=value.byteLength;if(total>maximum){await reader.cancel();throw new Error("Overlay renderer response is too large");}chunks.push(Buffer.from(value));}return Buffer.concat(chunks,total);}
function emptyScene(response:ServerResponse,output:TenantOutputName){return transparentOutput(response,200,`${output} overlay`);}
function outputUnavailable(response:ServerResponse,status=404){return transparentOutput(response,status,"Overlay unavailable");}
function transparentOutput(response:ServerResponse,status:number,title:string){const body=Buffer.from(`<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title><style>html,body{margin:0;width:100%;height:100%;overflow:hidden;background:transparent;color-scheme:only light}</style></head><body></body></html>`);response.writeHead(status,{"content-type":"text/html; charset=utf-8","content-length":String(body.byteLength),"cache-control":"no-store",});response.end(body);}
function accessToken(request:IncomingMessage){const auth=request.headers.authorization;if(auth?.startsWith("Bearer ")&&auth.length>7)return auth.slice(7);for(const item of(request.headers.cookie??"").split(";")){const[index,...rest]=item.trim().split("=");if(index==="spmt_token")return decodeURIComponent(rest.join("="));}return undefined;}function requireSameOriginOrApi(request:IncomingMessage){if(request.headers.authorization?.startsWith("Bearer "))return;const origin=request.headers.origin,host=request.headers.host;if(!origin||!host)throw new GatewayError(403,"A same-origin request is required");let parsed:URL;try{parsed=new URL(origin);}catch{throw new GatewayError(403,"Origin is invalid");}if(parsed.host!==host)throw new GatewayError(403,"Cross-origin mutation is blocked");}
function record(value:unknown){return value&&typeof value==="object"&&!Array.isArray(value)?value as Record<string,unknown>:undefined;}function text(value:unknown,name:string,max:number){if(typeof value!=="string"||!value.trim()||value.length>max||/[\r\n\0]/.test(value))throw new GatewayError(400,`${name} is invalid`);return value.trim();}function percent(value:unknown){return bounded(value,0,100,0);}function bounded(value:unknown,min:number,max:number,fallback:number){const number=Number(value);return Number.isFinite(number)?Math.max(min,Math.min(max,number)):fallback;}function hexColor(value:unknown,fallback:string){const candidate=String(value??"");return /^#[0-9a-f]{6}$/i.test(candidate)?candidate:fallback;}function escapeHtml(value:string){return value.replace(/[&<>"']/g,(char)=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"})[char]??char);}function json(response:ServerResponse,status:number,value:unknown){const body=Buffer.from(JSON.stringify(value));response.writeHead(status,{"content-type":"application/json; charset=utf-8","content-length":String(body.byteLength),"cache-control":"no-store"});response.end(body);}function listenServer(server:Server,port:number,host:string){return new Promise<void>((done,reject)=>{server.once("error",reject);server.listen(port,host,()=>{server.off("error",reject);done();});});}function closeServer(server:Server){return new Promise<void>((done,reject)=>server.close((error)=>error?reject(error):done()));}class GatewayError extends Error{constructor(readonly status:number,message:string){super(message);}}
