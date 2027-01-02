export const OVERLAY_SOURCE_KINDS = ["widget","web","image","video","frame","text","camera","screen","xbox","alert","links","ticker","weather","nebula"] as const;
export type OverlaySourceKindV1 = (typeof OVERLAY_SOURCE_KINDS)[number];
export interface OverlaySceneSourceV1 { schemaVersion:1; id:string; name:string; kind:OverlaySourceKindV1; x:number; y:number; width:number; height:number; zIndex:number; visible:boolean; locked:boolean; opacity:number; interactive:boolean; parallax:number; config:Record<string,unknown>; }
export interface OverlaySceneV1 { schemaVersion:1; id:string; name:string; canvasWidth:number; canvasHeight:number; sources:OverlaySceneSourceV1[]; createdAt:string; updatedAt:string; legacyImport?:OverlaySceneLegacyImportV1; }
export const OVERLAY_BROADCAST_SLOTS = Object.freeze({
  main: Object.freeze({label:"Main stage",x:2.5,y:4.5,width:69.5,height:67}),
  alerts: Object.freeze({label:"Alerts",x:75.5,y:4.5,width:22,height:7.5}),
  media: Object.freeze({label:"Media / lives",x:75.5,y:16,width:22,height:24}),
  activity: Object.freeze({label:"Games / chat / events",x:75.5,y:44,width:22,height:49}),
  stats: Object.freeze({label:"Stats",x:2.5,y:76,width:21,height:17}),
  shoutouts: Object.freeze({label:"Live shoutouts",x:26.75,y:76,width:21,height:17}),
  games: Object.freeze({label:"Active games",x:51,y:76,width:21,height:17}),
} as const);
export type OverlayBroadcastSlotV1=keyof typeof OVERLAY_BROADCAST_SLOTS;
const KINDS=new Set<string>(OVERLAY_SOURCE_KINDS),MAX_SOURCES=128,MAX_SCENES=32;
export function overlaySceneWidgetId(sceneId:string){return`scene:${id(sceneId,"sceneId")}`;}
export function createOverlayScene(name="Stream Overlay",now=new Date().toISOString()):OverlaySceneV1{return{schemaVersion:1,id:`scene-${crypto.randomUUID()}`,name:text(name,"scene name",100),canvasWidth:1920,canvasHeight:1080,sources:[],createdAt:iso(now),updatedAt:iso(now)};}
export function createOverlaySource(kind:OverlaySourceKindV1,name=sourceLabel(kind)):OverlaySceneSourceV1{if(!KINDS.has(kind))throw new Error("Overlay source kind is invalid");return{schemaVersion:1,id:`source-${crypto.randomUUID()}`,name:text(name,"source name",100),kind,x:10,y:10,width:40,height:30,zIndex:0,visible:true,locked:false,opacity:1,interactive:false,parallax:0,config:{}};}
export const LOUNGE_PANEL_WIDGETS = [
  {panel:"main",name:"Lounge main stage",slot:"main"},
  {panel:"now",name:"Lounge now streaming",slot:"alerts"},
  {panel:"music",name:"Lounge music lane",slot:"media"},
  {panel:"chat",name:"Space Mountain chat / Top 5",slot:"activity"},
  {panel:"tag",name:"ChatTag stats",slot:"stats"},
  {panel:"creator0",name:"Live creator card 1",slot:"shoutouts"},
  {panel:"creator1",name:"Live creator card 2",slot:"games"},
] as const;
export function loungePanelRendererUrl(origin:string,tenantId:string,panel:string){const base=new URL(origin);if(!["https:","http:"].includes(base.protocol)||base.username||base.password)throw new Error("Lounge overlay origin is invalid");return new URL(`/apps/discord-stream-hub/overlay/lounge?tenant=${encodeURIComponent(id(tenantId,"tenantId"))}&panel=${encodeURIComponent(id(panel,"panel"))}`,base).toString();}
/**
 * 24/7 Channel = MT's canonical OverlayBay frontend, populated: starfield +
 * neon frame + Lounge panel widgets fitted to the broadcast slots + Athena
 * avatar overlapping the main stage. One frontend — the panels are the same
 * Lounge page regions the direct overlay URL composes, so what MT (or a
 * future user) edits in OverlayBay is what's live. Without an origin it
 * stays the bare starfield+frame template.
 */
export function createBroadcastOverlayScene(name="24/7 Channel",now=new Date().toISOString(),options:{origin?:string;tenantId?:string}={}):OverlaySceneV1{const scene=createOverlayScene(name,now),stars=createOverlaySource("video","Starfield"),frame=createOverlaySource("frame","Neon broadcast frame");Object.assign(stars,{x:0,y:0,width:100,height:100,zIndex:0,locked:true,config:{url:"/assets/overlay-bay/starfield-pingpong.mp4",fit:"cover",loop:true,muted:true}});Object.assign(frame,{x:0,y:0,width:100,height:100,zIndex:20,locked:true,config:{preset:"broadcast-v1",accent:"#21e6ff",secondary:"#7557ff"}});const sources=[stars];
 if(options.origin){const tenantId=options.tenantId||"spacemountainlive";
  for(const widget of LOUNGE_PANEL_WIDGETS){const source=fitOverlaySourceToBroadcastSlot(createOverlaySource("widget",widget.name),widget.slot);Object.assign(source,{locked:false,interactive:widget.panel==="main",config:{...source.config,appId:LOUNGE_OVERLAY_APP_ID,widgetId:`lounge-${widget.panel}`,rendererUrl:loungePanelRendererUrl(options.origin,tenantId,widget.panel),tenantId,panel:widget.panel}});sources.push(source);}
  const athena=createOverlaySource("widget","Athena host");Object.assign(athena,{x:1,y:36,width:16,height:42,zIndex:15,locked:false,interactive:false,config:{appId:LOUNGE_OVERLAY_APP_ID,widgetId:"lounge-athena",rendererUrl:loungePanelRendererUrl(options.origin,tenantId,"athena"),tenantId,panel:"athena"}});sources.push(athena);}
 sources.push(frame);scene.sources=sources;return normalizeOverlayScene(scene);}
/**
 * Lounge single-URL composition preset (gap #22): the whole 24/7 Lounge
 * overlay as ONE fullscreen widget source, so an OverlayBay scene (and
 * its public tenant-output / grant browser-source URL) can carry the
 * Lounge plus any extra community sources layered on top. The widget
 * renderer is the existing Node 1 DSH lounge overlay; the output
 * gateway proxies it same-origin, so its state polling, YouTube music
 * embed and Twitch Spotlight embed keep working inside the scene.
 * Issuing the grant / pointing Restream at the composed URL stays a
 * signed-in owner step (see docs/LOUNGE_OVERLAYBAY_SINGLE_URL.md).
 */
export const LOUNGE_OVERLAY_APP_ID="discord-stream-hub";
export const LOUNGE_OVERLAY_WIDGET_ID="lounge";
export function loungeOverlayRendererUrl(origin:string,tenantId="spacemountainlive"){const base=new URL(origin);if(!["https:","http:"].includes(base.protocol)||base.username||base.password)throw new Error("Lounge overlay origin is invalid");return new URL(`/apps/discord-stream-hub/overlay/lounge?tenant=${encodeURIComponent(id(tenantId,"tenantId"))}`,base).toString();}
export function createLoungeOverlayScene(origin:string,tenantId="spacemountainlive",name="SpaceMountainLive Lounge",now=new Date().toISOString()):OverlaySceneV1{return createBroadcastOverlayScene(name,now,{origin,tenantId});}
export function fitOverlaySourceToBroadcastSlot(source:OverlaySceneSourceV1,slot:OverlayBroadcastSlotV1):OverlaySceneSourceV1{const target=OVERLAY_BROADCAST_SLOTS[slot];return{...source,x:target.x,y:target.y,width:target.width,height:target.height,config:{...source.config,layoutSlot:slot}};}
export function normalizeOverlayScenes(value:unknown):OverlaySceneV1[]{if(value==null)return[];if(!Array.isArray(value)||value.length>MAX_SCENES)throw new Error("Overlay scenes are invalid");const seen=new Set<string>();return value.map((scene)=>{const result=normalizeOverlayScene(scene);if(seen.has(result.id))throw new Error("Overlay scene IDs must be unique");seen.add(result.id);return result;});}
export function normalizeOverlayScene(value:unknown):OverlaySceneV1{const item=object(value,"Overlay scene");if(item.schemaVersion!==1)throw new Error("Overlay scene schemaVersion must be 1");const raw=Array.isArray(item.sources)?item.sources:[];if(raw.length>MAX_SOURCES)throw new Error("Overlay scene has too many sources");const ids=new Set<string>();const sources=raw.map(normalizeSource).sort((a,b)=>a.zIndex-b.zIndex).map((source,zIndex)=>({...source,zIndex}));for(const source of sources){if(ids.has(source.id))throw new Error("Overlay source IDs must be unique");ids.add(source.id);}const scene:OverlaySceneV1={schemaVersion:1,id:id(item.id,"sceneId"),name:text(item.name,"scene name",100),canvasWidth:int(item.canvasWidth,320,7680,"canvasWidth"),canvasHeight:int(item.canvasHeight,180,4320,"canvasHeight"),sources,createdAt:iso(item.createdAt),updatedAt:iso(item.updatedAt)};if(item.legacyImport!==undefined)scene.legacyImport=normalizeLegacyImport(item.legacyImport);return scene;}
export function saveOverlayScene(scene:OverlaySceneV1,patch:Partial<Pick<OverlaySceneV1,"name"|"canvasWidth"|"canvasHeight"|"sources">>,now=new Date().toISOString()){return normalizeOverlayScene({...scene,...patch,schemaVersion:1,id:scene.id,createdAt:scene.createdAt,updatedAt:iso(now)});}
export function sourceLabel(kind:OverlaySourceKindV1){return({widget:"App Widget",web:"Web / Overlay URL",image:"Image",video:"Looping Video",frame:"Panel Frame",text:"Text",camera:"Camera",screen:"Screen / Window",xbox:"Xbox Bridge",alert:"Alert",links:"Links",ticker:"Ticker",weather:"Weather",nebula:"Nebula Arcade"} as Record<OverlaySourceKindV1,string>)[kind];}
function normalizeSource(value:unknown):OverlaySceneSourceV1{const item=object(value,"Overlay source"),kind=String(item.kind??"") as OverlaySourceKindV1;if(!KINDS.has(kind))throw new Error("Overlay source kind is invalid");const config=object(item.config??{},"source config"),encoded=JSON.stringify(config);if(encoded.length>32768)throw new Error("Overlay source config is too large");return{schemaVersion:1,id:id(item.id,"sourceId"),name:text(item.name,"source name",100),kind,x:num(item.x,0,100,"x"),y:num(item.y,0,100,"y"),width:num(item.width,1,100,"width"),height:num(item.height,1,100,"height"),zIndex:int(item.zIndex,0,MAX_SOURCES-1,"zIndex"),visible:bool(item.visible,"visible"),locked:bool(item.locked,"locked"),opacity:num(item.opacity,0,1,"opacity"),interactive:bool(item.interactive,"interactive"),parallax:num(item.parallax,0,100,"parallax"),config:JSON.parse(encoded) as Record<string,unknown>};}
function object(value:unknown,name:string){if(!value||typeof value!=="object"||Array.isArray(value))throw new Error(`${name} must be an object`);return value as Record<string,unknown>;}
function id(value:unknown,name:string){const v=String(value??"").trim();if(!v||v.length>200||!/^[A-Za-z0-9._:@/-]+$/.test(v))throw new Error(`${name} is invalid`);return v;}
function text(value:unknown,name:string,max:number){const v=String(value??"").trim();if(!v||v.length>max||v.includes("\0"))throw new Error(`${name} is invalid`);return v;}
function num(value:unknown,min:number,max:number,name:string){if(typeof value!=="number"||!Number.isFinite(value)||value<min||value>max)throw new Error(`Overlay ${name} is invalid`);return value;}
function int(value:unknown,min:number,max:number,name:string){if(typeof value!=="number"||!Number.isSafeInteger(value)||value<min||value>max)throw new Error(`Overlay ${name} is invalid`);return value;}
function bool(value:unknown,name:string){if(typeof value!=="boolean")throw new Error(`Overlay ${name} is invalid`);return value;}
function iso(value:unknown){if(typeof value!=="string"||!Number.isFinite(Date.parse(value)))throw new Error("Overlay timestamp is invalid");return value;}

/** Rebase this editor's field changes onto the latest workspace without moving other sources. */
export function mergeOverlaySceneEdits(base:OverlaySceneV1[],local:OverlaySceneV1[],remote:OverlaySceneV1[]):OverlaySceneV1[]{
  const same=(a:unknown,b:unknown)=>JSON.stringify(a)===JSON.stringify(b);
  function fields<T extends Record<string,unknown>>(before:T,edited:T,current:T):T{
    const result={...current};
    for(const key of new Set([...Object.keys(before),...Object.keys(edited)])){
      if(same(before[key],edited[key]))continue;
      const a=before[key],b=edited[key],c=current[key];
      if(key==='config'&&a&&b&&c&&typeof a==='object'&&typeof b==='object'&&typeof c==='object')result[key as keyof T]=fields(a as T,b as T,c as T) as T[keyof T];
      else if(key!=='sources')result[key as keyof T]=edited[key] as T[keyof T];
    }
    return result;
  }
  function collection<T extends {id:string}>(before:T[],edited:T[],current:T[],merge:(a:T,b:T,c:T)=>T):T[]{
    const result=new Map(current.map(item=>[item.id,item])),original=new Map(before.map(item=>[item.id,item])),changed=new Map(edited.map(item=>[item.id,item]));
    for(const item of before)if(!changed.has(item.id))result.delete(item.id);
    for(const item of edited){const previous=original.get(item.id);if(same(previous,item))continue;const latest=result.get(item.id);if(previous&&!latest)throw new Error('An edited overlay source or scene was removed in another window. Reload to review it.');result.set(item.id,previous&&latest?merge(previous,item,latest):structuredClone(item));}
    return [...result.values()];
  }
  return normalizeOverlayScenes(collection(base,local,remote,(before,edited,current)=>({...fields(before as unknown as Record<string,unknown>,edited as unknown as Record<string,unknown>,current as unknown as Record<string,unknown>),sources:collection(before.sources,edited.sources,current.sources,(a,b,c)=>fields(a as unknown as Record<string,unknown>,b as unknown as Record<string,unknown>,c as unknown as Record<string,unknown>) as unknown as OverlaySceneSourceV1)} as unknown as OverlaySceneV1)));
}

/**
 * Legacy overlay workspace blob import (parity ledger REPLACE row:
 * "Legacy overlay workspace blobs" -> versioned scene contracts, import as
 * disabled/validated scene records, import/rollback test).
 *
 * Donor shape (spmt-live `overlay_workspaces.layout`, capped at 100,000
 * serialized characters on write; SDK `WorkspaceOverlayLayoutV1`):
 *   { enabled: boolean,
 *     widgets: [{ id, title, kind, url, visible, locked, interactive,
 *                 x, y, width, height, opacity, ... }],
 *     workflows: [{ id, trigger, condition, action, destination, enabled }] }
 * Donor geometry is mixed-unit: x/y are percentages of the scene, while
 * width/height are pixels on the donor scene canvas (960x540 unless the
 * blob carries its own `scene: { width, height }`). Apollo sources are
 * percentage geometry on every axis, so width/height convert through the
 * donor canvas. Legacy widget kinds chat/media/avatar/audio/custom/embed
 * are URL surfaces and become Apollo `widget` sources; the tenant-overlay
 * kinds (xbox/camera/screen/image/video/frame/text/alert) map to the
 * same-named Apollo kinds.
 *
 * Disabled means both halves: the imported scene is never selected as an
 * active public or personal output by the import patch, and every source
 * imports with visible:false. The donor visibility of each widget is kept
 * in config.legacyVisible and the donor enabled flag and workflows are
 * kept in scene.legacyImport, so nothing is silently dropped and the
 * owner re-enables deliberately in Overlay Bay.
 */
export interface LegacyOverlayWorkflowV1 { id:string; trigger:string; condition:string; action:string; destination:string; enabled:boolean; }
export interface OverlaySceneLegacyImportV1 { source:"overlay-workspaces"; blobHash:string; legacyEnabled:boolean; workflows:LegacyOverlayWorkflowV1[]; importedAt:string; }
const LEGACY_KIND_MAP:Record<string,OverlaySourceKindV1>={chat:"widget",media:"widget",avatar:"widget",audio:"widget",custom:"widget",embed:"widget",xbox:"xbox",camera:"camera",screen:"screen",image:"image",video:"video",frame:"frame",text:"text",alert:"alert"};
const LEGACY_WIDGET_FIELDS=new Set(["id","title","kind","url","visible","locked","interactive","interactionMode","hoverReveal","x","y","width","height","opacity","rotation","zIndex","parallaxEnabled","parallaxDepth","groupId"]);
function legacyBool(value:unknown,fallback:boolean,name:string){if(value===undefined)return fallback;if(typeof value!=="boolean")throw new Error(`Legacy overlay ${name} is invalid`);return value;}
function legacyText(value:unknown,fallback:string,max:number,name:string){if(value===undefined)return fallback;const v=String(value??"").trim();if(!v||v.length>max||v.includes("\0"))throw new Error(`Legacy overlay ${name} is invalid`);return v;}
function legacyNum(value:unknown,min:number,max:number,name:string){if(typeof value!=="number"||!Number.isFinite(value)||value<min||value>max)throw new Error(`Legacy overlay ${name} is invalid`);return value;}
function legacyUrl(value:unknown){if(value===undefined||value==="")return undefined;if(typeof value!=="string"||value.length>2048||value.includes("\0"))throw new Error("Legacy overlay widget url is invalid");if(value.startsWith("/")&&!value.startsWith("//"))return value;let url:URL;try{url=new URL(value);}catch{throw new Error("Legacy overlay widget url is invalid");}if(url.protocol!=="https:"&&url.protocol!=="http:")throw new Error("Legacy overlay widget url is invalid");return value;}
function legacyWorkflow(value:unknown):LegacyOverlayWorkflowV1{const item=object(value,"Legacy overlay workflow");return{id:id(item.id,"workflowId"),trigger:legacyText(item.trigger,"",200,"workflow trigger"),condition:legacyText(item.condition,"",200,"workflow condition"),action:legacyText(item.action,"",200,"workflow action"),destination:legacyText(item.destination,"",200,"workflow destination"),enabled:legacyBool(item.enabled,true,"workflow enabled")};}
function normalizeLegacyImport(value:unknown):OverlaySceneLegacyImportV1{const item=object(value,"Overlay scene legacyImport");if(item.source!=="overlay-workspaces")throw new Error("Overlay scene legacyImport source is invalid");const blobHash=String(item.blobHash??"");if(!/^[0-9a-f]{8}$/.test(blobHash))throw new Error("Overlay scene legacyImport blobHash is invalid");if(typeof item.legacyEnabled!=="boolean")throw new Error("Overlay scene legacyImport legacyEnabled is invalid");if(!Array.isArray(item.workflows)||item.workflows.length>MAX_SOURCES)throw new Error("Overlay scene legacyImport workflows are invalid");return{source:"overlay-workspaces",blobHash,legacyEnabled:item.legacyEnabled,workflows:item.workflows.map(legacyWorkflow),importedAt:iso(item.importedAt)};}
function legacyBlobHash(serialized:string){let hash=0x811c9dc5;for(let i=0;i<serialized.length;i++){hash^=serialized.charCodeAt(i);hash=Math.imul(hash,0x01000193)>>>0;}return hash.toString(16).padStart(8,"0");}
export function importLegacyOverlayWorkspaceBlob(blob:unknown,options:{sceneId?:string;name?:string;now?:string}={}):OverlaySceneV1{
  let parsed:unknown=blob;
  if(typeof blob==="string"){if(blob.length>100000)throw new Error("Legacy overlay workspace blob is too large");try{parsed=JSON.parse(blob);}catch{throw new Error("Legacy overlay workspace blob is not valid JSON");}}
  const layout=object(parsed,"Legacy overlay workspace blob");
  const serialized=JSON.stringify(layout);
  if(serialized.length>100000)throw new Error("Legacy overlay workspace blob is too large");
  const legacyEnabled=legacyBool(layout.enabled,true,"enabled");
  if(!Array.isArray(layout.widgets)||layout.widgets.length>MAX_SOURCES)throw new Error("Legacy overlay widgets are invalid");
  const rawWorkflows=layout.workflows===undefined?[]:layout.workflows;
  if(!Array.isArray(rawWorkflows)||rawWorkflows.length>MAX_SOURCES)throw new Error("Legacy overlay workflows are invalid");
  const workflows=rawWorkflows.map(legacyWorkflow);
  let canvasWidth=960,canvasHeight=540;
  if(layout.scene!==undefined){const scene=object(layout.scene,"Legacy overlay scene");canvasWidth=int(scene.width,320,7680,"canvasWidth");canvasHeight=int(scene.height,180,4320,"canvasHeight");}
  const now=iso(options.now??new Date().toISOString());
  const blobHash=legacyBlobHash(serialized);
  const seen=new Set<string>();
  const ordered=layout.widgets.map((value,index)=>{
    const widget=object(value,"Legacy overlay widget");
    const widgetId=id(widget.id,"sourceId");
    if(seen.has(widgetId))throw new Error("Legacy overlay widget IDs must be unique");
    seen.add(widgetId);
    const legacyKind=String(widget.kind??"");
    const kind=LEGACY_KIND_MAP[legacyKind];
    if(!kind)throw new Error("Legacy overlay widget kind is invalid");
    const legacyVisible=legacyBool(widget.visible,true,"widget visible");
    const interactionMode=widget.interactionMode===undefined?undefined:String(widget.interactionMode);
    if(interactionMode!==undefined&&!["click-through","interactive","hybrid"].includes(interactionMode))throw new Error("Legacy overlay widget interactionMode is invalid");
    const legacyFields:Record<string,unknown>={};
    for(const [key,field] of Object.entries(widget))if(!LEGACY_WIDGET_FIELDS.has(key))legacyFields[key]=field;
    const config:Record<string,unknown>={legacyKind,legacyVisible};
    const url=legacyUrl(widget.url);
    if(url!==undefined)config.url=url;
    if(interactionMode!==undefined)config.interactionMode=interactionMode;
    if(widget.hoverReveal!==undefined)config.hoverReveal=legacyBool(widget.hoverReveal,false,"widget hoverReveal");
    if(widget.rotation!==undefined)config.rotation=legacyNum(widget.rotation,-360,360,"widget rotation");
    if(widget.groupId!==undefined&&widget.groupId!==null)config.groupId=id(widget.groupId,"groupId");
    if(Object.keys(legacyFields).length)config.legacyFields=legacyFields;
    const zIndex=widget.zIndex===undefined?index:int(widget.zIndex,-100000,100000,"zIndex");
    return{zIndex,index,source:{schemaVersion:1 as const,id:widgetId,name:legacyText(widget.title,sourceLabel(kind),100,"widget title"),kind,
      x:legacyNum(widget.x,0,100,"widget x"),y:legacyNum(widget.y,0,100,"widget y"),
      width:Math.min(100,Math.max(1,Math.round(legacyNum(widget.width,1,canvasWidth*2,"widget width")/canvasWidth*1000000)/10000)),
      height:Math.min(100,Math.max(1,Math.round(legacyNum(widget.height,1,canvasHeight*2,"widget height")/canvasHeight*1000000)/10000)),
      zIndex:0,visible:false,locked:legacyBool(widget.locked,false,"widget locked"),
      opacity:widget.opacity===undefined?1:legacyNum(widget.opacity,0,1,"widget opacity"),
      interactive:interactionMode!==undefined?interactionMode!=="click-through":legacyBool(widget.interactive,true,"widget interactive"),
      parallax:legacyBool(widget.parallaxEnabled,false,"widget parallaxEnabled")&&widget.parallaxDepth!==undefined?legacyNum(widget.parallaxDepth,0,100,"widget parallaxDepth"):0,
      config}};
  }).sort((a,b)=>a.zIndex-b.zIndex||a.index-b.index).map((entry,zIndex)=>({...entry.source,zIndex}));
  return normalizeOverlayScene({schemaVersion:1,id:options.sceneId??`legacy-overlay-${blobHash}`,
    name:legacyText(options.name,"Imported legacy overlay",100,"scene name"),
    canvasWidth,canvasHeight,sources:ordered,createdAt:now,updatedAt:now,
    legacyImport:{source:"overlay-workspaces",blobHash,legacyEnabled,workflows,importedAt:now}});
}
/** Append an imported scene disabled; the patch touches overlayScenes only, never an active-output pointer. Re-importing the same blob is a no-op. */
export function applyLegacyOverlayImport(scenesValue:unknown,blob:unknown,options:{sceneId?:string;name?:string;now?:string}={}){
  const existing=normalizeOverlayScenes(scenesValue);
  const scene=importLegacyOverlayWorkspaceBlob(blob,options);
  const found=existing.find((item)=>item.id===scene.id);
  if(found){
    if(found.legacyImport?.blobHash===scene.legacyImport?.blobHash)return{scenes:existing,scene:found,imported:false,patch:{overlayScenes:existing}};
    throw new Error("Overlay scene ID already exists with different content; choose another sceneId");
  }
  if(existing.length>=MAX_SCENES)throw new Error("Overlay Bay may contain at most 32 scenes");
  const scenes=normalizeOverlayScenes([...existing,scene]);
  return{scenes,scene,imported:true,patch:{overlayScenes:scenes}};
}
/** Remove an imported scene; active pointers naming it are nulled in the same patch so the workspace never points at a missing scene. */
export function rollbackLegacyOverlayImport(workspace:{overlayScenes?:unknown;activeOverlaySceneId?:string|null;activePublicOverlaySceneId?:string|null;activePersonalOverlaySceneId?:string|null},sceneId:string){
  const existing=normalizeOverlayScenes(workspace.overlayScenes);
  const found=existing.find((item)=>item.id===sceneId);
  if(!found)throw new Error("Overlay scene not found");
  if(!found.legacyImport)throw new Error("Overlay scene was not created by legacy import");
  const patch:{overlayScenes:OverlaySceneV1[];activeOverlaySceneId?:string|null;activePublicOverlaySceneId?:string|null;activePersonalOverlaySceneId?:string|null}={overlayScenes:existing.filter((item)=>item.id!==sceneId)};
  if(workspace.activeOverlaySceneId===sceneId)patch.activeOverlaySceneId=null;
  if(workspace.activePublicOverlaySceneId===sceneId)patch.activePublicOverlaySceneId=null;
  if(workspace.activePersonalOverlaySceneId===sceneId)patch.activePersonalOverlaySceneId=null;
  return{patch};
}
