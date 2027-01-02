import { parseExecutionTargetV1 } from "@spmt/contracts";
import {activeRideLookup} from "./ride-runtime.js";
import {StreamWeaverTwitchCommandAdapter} from "./twitch-command-adapter.js";
import {SpmtStreamWeaverTwitchGrantSource} from "./twitch-grants.js";
import {StreamWeaverFlowTestRoom} from "./flow-test-room.js";
import {OpenAiToolAuthor} from "@spmt/stellar-core";
import {StreamWeaverFlowAuthorWorker,FLOW_AUTHOR_CAPABILITY} from "./flow-author-worker.js";
import {StreamWeaverTikTokStore} from "./tiktok-store.js";
import { SqliteStreamWeaverShoutoutStore, type StreamWeaverShoutoutSettings } from "./shoutout-store.js";
import { TTS_VOICE_OPTIONS } from "@spmt/stellar-core";
import { StreamWeaverGenerationStore, GENERATION_TEMPLATES, type StreamWeaverGenerationSettings } from "./generation-settings.js";
import { AsyncStreamWeaverGenerationStore } from "./async-generation-settings.js";
import { StreamWeaverCommunityRuntime } from "./community-runtime.js";
import { calculateStreamWeaverSupplyRate } from "./economy.js";
import { StreamWeaverCommunityStore, STREAM_EVENT_AWARDS, type StreamEventAward, type StreamPartner, type StreamRedeem, type StreamEventBinding } from "./community-store.js";
import { StreamWeaverPokemonStore, type PokemonAction } from "./pokemon-store.js";
import {streamWeaverResearchIntent} from "./research-mode.js";
import { StreamWeaverAdminEconomy } from "./economy-admin.js";
import { importStreamWeaverLegacy } from "./flow-import.js";
import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { fetchAppPlatformSnapshot, fetchAppSessionContext, readJsonBody, requireSameOrigin, safeError, sendJson } from "@spmt/app-foundation/product-web";
import { SpmtClient } from "@spmt/sdk";
import { routeSpmtSuiteAction, spmtSuiteActionDescriptor, type ChatProviderV1, type ExecutionWorkerProjectionV1, type ExecutionJobV1, type NormalizedChatDeliveryV1, type SpmtOperationModeV1 } from "@spmt/contracts";
import { STREAMWEAVER_BOT_ACTION_CATALOG, detectStreamWeaverBotAction } from "./bot-action-runtime.js";
import { detectStreamWeaverVoiceBuiltin } from "./voice-builtins.js";
import { MemoryStreamWeaverCommandState } from "./command-router.js";
import { StreamWeaverDonorCommandConsumer } from "./donor-command-runtime.js";
import { DefaultStreamWeaverDonorCommandServices } from "./donor-command-services.js";
import { DEFAULT_STREAMWEAVER_GAMBLE_SETTINGS, SqliteStreamWeaverEconomyStore, StreamWeaverEconomy } from "./economy.js";
import { StreamWeaverInstalledFlowConsumer } from "./flow-runtime.js";
import { StreamWeaverPersonaSettingsStore } from "./persona-settings.js";
import { StreamWeaverFlowPackageStore, assertStreamWeaverFlowRunnable, normalizeFlowPackage } from "./flow-packages.js";
import { assertFlowCodeValue } from "./flow-code.js";
import { buildStreamWeaverAiFlowPrompt, buildStreamWeaverAiFlowRepairPrompt, STREAMWEAVER_AI_FLOW_IDEA_LIMIT, STREAMWEAVER_AI_FLOW_REPAIR_LIMIT } from "./flow-ai-builder.js";
import { StreamWeaverRuntimeSettingsStore } from "./runtime-settings.js";
import { KillSwitchDurableStore, resolveKillSwitchDurableOptions } from "./kill-switch-durable.js";
import { SqliteStreamWeaverBotRelayStore } from "./bot-relay.js";
import { STREAMWEAVER_AVATAR_BUILD_CAPABILITY } from "./avatar-worker.js";

export interface StreamWeaverWebConnectionV1 { schemaVersion: 1; tenantId: string; provider: ChatProviderV1; connectionId: string; channelId: string; providerAccountId: string; desired: boolean; }
export interface StreamWeaverWebControlOptionsV1 { openAiKey?:string; privateAiDraftsEnabled?:boolean; avatarBuildEnabled?:boolean; buildSha?:string; spmtOrigin: string; databasePath?: string; credential?: string; connections?: StreamWeaverWebConnectionV1[]; operationMode?: SpmtOperationModeV1; fetchImpl?: typeof fetch; }
type SessionContext = Awaited<ReturnType<typeof fetchAppSessionContext>>;

/** Authenticated app API behind Voice Commander, persona, economy, and integration pages. */
export class StreamWeaverWebControls {
  private readonly tiktok?:StreamWeaverTikTokStore;
  private readonly testRooms?:StreamWeaverFlowTestRoom;
  private readonly authorWorker?:StreamWeaverFlowAuthorWorker;
  private readonly shoutoutStore?:SqliteStreamWeaverShoutoutStore;
  private readonly generation?:StreamWeaverGenerationStore|AsyncStreamWeaverGenerationStore;
  private readonly community?:StreamWeaverCommunityStore;
  private readonly pokemon?: StreamWeaverPokemonStore;
  private readonly persona?: StreamWeaverPersonaSettingsStore;
  private readonly economy?: SqliteStreamWeaverEconomyStore;
  private readonly client?: SpmtClient;
  private readonly flows?: StreamWeaverFlowPackageStore;
  private readonly runtimeSettings?: StreamWeaverRuntimeSettingsStore;
  private readonly relay?: SqliteStreamWeaverBotRelayStore;
  private readonly operationMode: SpmtOperationModeV1;
  private readonly avatarBuildEnabled: boolean;

  constructor(private readonly options: StreamWeaverWebControlOptionsV1) {
    if(options.databasePath)this.tiktok=new StreamWeaverTikTokStore(options.databasePath);
    this.operationMode = options.operationMode ?? "active";
    this.avatarBuildEnabled = options.avatarBuildEnabled ?? this.operationMode === "active";
    if(options.databasePath)this.shoutoutStore=new SqliteStreamWeaverShoutoutStore(options.databasePath);
    if(options.databasePath){const mode=this.operationMode==="active"?(process.env.STREAMWEAVER_GENERATION_STORE??"sqlite"):"sqlite";if(mode!=="sqlite"&&mode!=="turso" && mode !== "dev-store")throw new Error("STREAMWEAVER_GENERATION_STORE must be sqlite, turso or dev-store");if(mode==="turso"&&(!process.env.STREAMWEAVER_TURSO_DATABASE_URL||!process.env.STREAMWEAVER_TURSO_AUTH_TOKEN))throw new Error("STREAMWEAVER_GENERATION_STORE=turso requires STREAMWEAVER_TURSO_DATABASE_URL and STREAMWEAVER_TURSO_AUTH_TOKEN");this.generation=mode!=="sqlite"?new AsyncStreamWeaverGenerationStore({mode:mode as "turso"|"dev-store",url:process.env.STREAMWEAVER_TURSO_DATABASE_URL!,authToken:process.env.STREAMWEAVER_TURSO_AUTH_TOKEN!}):new StreamWeaverGenerationStore(options.databasePath);}
    if (options.databasePath) {
      const rideStoreMode=this.operationMode==="active"?(process.env.STREAMWEAVER_RIDE_STORE??"sqlite"):"sqlite";
      if(rideStoreMode!=="sqlite"&&rideStoreMode!=="turso" && rideStoreMode !== "dev-store")throw new Error("STREAMWEAVER_RIDE_STORE must be sqlite, turso or dev-store");
      if(rideStoreMode==="turso"&&(!process.env.STREAMWEAVER_TURSO_DATABASE_URL||!process.env.STREAMWEAVER_TURSO_AUTH_TOKEN))throw new Error("STREAMWEAVER_RIDE_STORE=turso requires STREAMWEAVER_TURSO_DATABASE_URL and STREAMWEAVER_TURSO_AUTH_TOKEN");
      this.community=new StreamWeaverCommunityStore(options.databasePath,rideStoreMode!=="sqlite"?{mode:rideStoreMode as "turso"|"dev-store",url:process.env.STREAMWEAVER_TURSO_DATABASE_URL!,authToken:process.env.STREAMWEAVER_TURSO_AUTH_TOKEN!}:{});
    }
    if (options.databasePath) this.pokemon=new StreamWeaverPokemonStore(options.databasePath);
    if (options.databasePath) { this.persona = new StreamWeaverPersonaSettingsStore(options.databasePath); this.economy = new SqliteStreamWeaverEconomyStore(options.databasePath); this.flows = new StreamWeaverFlowPackageStore(options.databasePath); }
    if (options.databasePath) { const durable=new KillSwitchDurableStore(resolveKillSwitchDurableOptions(options.databasePath,this.operationMode!=="active")); this.runtimeSettings=new StreamWeaverRuntimeSettingsStore(options.databasePath,{readSelection:async(tenantId)=>{const record=await durable.readTwitchSelection(tenantId);return record?{broadcasterId:record.broadcasterId,updatedAt:record.updatedAt}:undefined;},writeSelection:(record)=>durable.writeTwitchSelection(record)}); this.relay=new SqliteStreamWeaverBotRelayStore(options.databasePath); }
    if (options.credential) {
      const getAccessToken = serviceTokenProvider(options);
      this.client = new SpmtClient({ baseUrl: options.spmtOrigin, appId: "streamweaver", getAccessToken, ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}) });
    }
    if(options.databasePath&&this.client)this.testRooms=new StreamWeaverFlowTestRoom(options.databasePath+".flow-tests",this.client);
    if(options.openAiKey&&this.client&&this.flows&&this.testRooms){this.authorWorker=new StreamWeaverFlowAuthorWorker(this.client,this.flows,new OpenAiToolAuthor({apiKey:options.openAiKey,...(options.fetchImpl?{fetchImpl:options.fetchImpl}:{})}),this.testRooms);this.authorWorker.start();}
  }

  async close() { this.tiktok?.close(); this.shoutoutStore?.close(); await this.generation?.close(); await this.community?.close(); this.pokemon?.close(); this.relay?.close(); this.runtimeSettings?.close(); this.flows?.close(); this.persona?.close(); this.economy?.close(); }

  async handle(request: IncomingMessage, response: ServerResponse, url: URL): Promise<boolean> {
    if (!url.pathname.startsWith("/api/streamweaver/control")) return false;
    try {
      const context = await fetchAppSessionContext({ appId: "streamweaver", spmtOrigin: this.options.spmtOrigin, request });
      if(url.pathname==="/api/streamweaver/control/tiktok"){
        this.requireOwner(context);if(!this.tiktok)throw new Error("TikTok settings storage is unavailable");
        if(request.method==="GET")return sendJson(response,200,{config:this.tiktok.config(context.tenantId),status:this.tiktok.status(context.tenantId),available:this.operationMode==="active"});
        if(request.method!=="POST")return sendJson(response,405,{message:"Use GET or POST"});requireSameOrigin(request);const body=await readJsonBody(request);
        return sendJson(response,200,this.tiktok.configure(context.tenantId,{username:String(body.username??""),enabled:body.enabled as boolean}));
      }
      if(url.pathname==="/api/streamweaver/control/persona/public"){
        this.requireOwner(context);const path="/v1/assistant/public-personas";
        if(request.method==="GET")return sendJson(response,200,await this.deviceApi(request,context,undefined,path+"?own=true"));
        if(request.method!=="POST")return sendJson(response,405,{message:"Use GET or POST"});requireSameOrigin(request);const body=await readJsonBody(request);
        if(body.action==="withdraw")return sendJson(response,200,await this.deviceApi(request,context,{action:"withdraw"},path));
        const persona=this.persona?.get(context.tenantId);if(!persona)throw Error("Save your persona before publishing");
        return sendJson(response,200,await this.deviceApi(request,context,{action:"publish",personaId:persona.personaId,displayName:persona.displayName,aliases:persona.aliases,instructions:persona.instructions,voice:body.voice,...(this.runtimeSettings?.appearance(context.tenantId)?.avatarUrl?{avatarUrl:this.runtimeSettings.appearance(context.tenantId).avatarUrl,idleAvatarUrl:this.runtimeSettings.appearance(context.tenantId).avatarUrl}:{}),...(this.runtimeSettings?.appearance(context.tenantId)?.talkingUrl?{talkingAvatarUrl:this.runtimeSettings.appearance(context.tenantId).talkingUrl}:{})},path));
      }
      if(url.pathname==="/api/streamweaver/control/generation") {
        if(!this.generation)throw new Error("Generation settings are unavailable");
        const scope=`private:${this.actor(context).id}`;
        if(request.method==="GET")return sendJson(response,200,{tenantId:context.tenantId,owner:this.role(context)==="owner",settings:await this.generation.read(context.tenantId,scope),publicSettings:await this.generation.read(context.tenantId),templates:GENERATION_TEMPLATES,catalog:await this.generation.catalog(),video:videoGenerationStatus()});
        if(request.method!=="POST")return sendJson(response,405,{message:"Use GET or POST"});
        requireSameOrigin(request);const body=await readJsonBody(request);
        if(body.action==="settings") {
          if(body.surface==="public")this.requireOwner(context);
          return sendJson(response,200,await this.generation.save(context.tenantId,body.surface==="public"?"public":scope,body.settings as Partial<StreamWeaverGenerationSettings>));
        }
        if(body.action==="generate-video") {
          // Video generation reuses the orphaned SeaArt image-to-video
          // backend, but SeaArt spends credits — it is NOT strict-free,
          // so it stays off unless the owner explicitly enables it and
          // the SeaArt grant is configured. Upload/playback below is the
          // strict-free video path (Media Files).
          const video=videoGenerationStatus();
          if(!video.configured)return sendJson(response,200,{configured:false,message:video.message});
          if(this.operationMode!=="active")throw new Error("External video generation is disabled in this environment");
          const prompt=text(body.prompt,"prompt",3000),settings=await this.generation.read(context.tenantId,scope);
          const firstFrame=text(body.firstFrame,"firstFrame",2048);
          let frameUrl:URL;try{frameUrl=new URL(firstFrame);}catch{throw new Error("First frame must be a public https image URL");}
          if(frameUrl.protocol!=="https:"||frameUrl.username||frameUrl.password)throw new Error("First frame must be a public https image URL");
          const duration=Math.max(1,Math.min(10,Math.trunc(Number(body.duration)||5)));
          const result=await this.requireClient().createExecutionJob(context.tenantId,{ownerAppId:"streamweaver",capabilityId:"streamweaver.image.generate.v1",executionOwner:"streamweaver",billedUserId:this.actor(context).id,meteredResource:"image-generations",usageQuantity:1,executionTarget:parseExecutionTargetV1(process.env.STELLAR_EXECUTION_TARGET),meteringTarget:"hosted",input:{kind:"video",prompt,firstFrame:frameUrl.toString(),duration,generationSettings:settings,mediaVisibility:"private"}},idempotency(body.requestId,"video-studio"));
          return sendJson(response,202,{configured:true,jobId:result.job.id});
        }
        if(body.action!=="generate")throw new Error("Unknown generation action");
        if(this.operationMode!=="active")throw new Error("External image generation is disabled in this environment");
        const prompt=text(body.prompt,"prompt",3000),settings=await this.generation.read(context.tenantId,scope);
        const mediaAssetIds=body.mediaAssetIds??[];
        if(!Array.isArray(mediaAssetIds)||mediaAssetIds.length>4||mediaAssetIds.some(id=>typeof id!=="string"||!/^[a-f0-9-]{36}$/.test(id)))throw Error("Choose at most four reference images");
        if(mediaAssetIds.length&&(settings.provider!=="cloudflare"||!settings.cloudflareModel?.includes("/flux-2-klein-")))throw Error("Save Cloudflare Klein as your private image model before attaching references");
        for(const id of mediaAssetIds){const asset=await this.deviceApi(request,context,undefined,"/v1/media/assets/"+id);if(asset.tenantId!==context.tenantId||asset.ownerUserId!==this.actor(context).id||asset.contentType!=="image/png")throw Error("Reference image is unavailable for this account");}
        const result=await this.requireClient().createExecutionJob(context.tenantId,{ownerAppId:"streamweaver",capabilityId:"streamweaver.image.generate.v1",executionOwner:"streamweaver",billedUserId:this.actor(context).id,meteredResource:"image-generations",usageQuantity:settings.count,executionTarget:parseExecutionTargetV1(process.env.STELLAR_EXECUTION_TARGET),meteringTarget:"hosted",input:{prompt,generationSettings:settings,mediaVisibility:"private",...(mediaAssetIds.length?{mediaAssetIds}:{})}},idempotency(body.requestId,"image-studio"));
        return sendJson(response,202,{jobId:result.job.id});
      }
      if(url.pathname==="/api/streamweaver/control/stream-operations/shoutout-audit"){
        this.requireOwner(context);if(request.method!=="GET")return sendJson(response,405,{message:"Use GET"});
        response.setHeader("content-disposition",'attachment; filename="shoutout-audit.json"');
        return sendJson(response,200,{schemaVersion:1,tenantId:context.tenantId,generatedAt:new Date().toISOString(),limit:5000,entries:this.shoutoutStore?.auditLog(context.tenantId)??[]});
      }
      if(url.pathname==="/api/streamweaver/control/checkin-role"){
        this.requireOwner(context);if(request.method!=="POST")return sendJson(response,405,{message:"Use POST"});requireSameOrigin(request);
        if(!this.community)throw new Error("Check-in storage is unavailable");
        const body=await readJsonBody(request,3*1024*1024);
        return sendJson(response,200,this.community.importPartnerRole(context.tenantId,body as unknown as Parameters<StreamWeaverCommunityStore["importPartnerRole"]>[1]));
      }
      if(url.pathname==="/api/streamweaver/control/stream-operations"){
        if(!this.community)throw new Error("Stream operations storage is not configured");
        if(request.method==="GET"){
          const localSupply=this.economy?.getCirculatingSupply(context.tenantId)??0;
          let pricing:Record<string,unknown>={available:false,localSupply,message:"SPMT pricing is unavailable"};
          try {if(this.client){const spmt=await this.client.getXpSupply(context.tenantId);const rate=calculateStreamWeaverSupplyRate(localSupply,spmt.spendableSupply);pricing={available:true,localSupply,spmtSupply:spmt.spendableSupply,localPerSpmt:rate.localPerSpmt,spmtPerLocal:rate.spmtPerLocal,measuredAt:spmt.measuredAt,rounding:"up to the next whole XP",prices:Object.fromEntries(this.community.redeems(context.tenantId).map(r=>[r.id,rate.localCostInSpmt(r.price)]))};}}
          catch{pricing.message=localSupply===0?"SPMT pricing requires a nonzero streamer-point supply":"SPMT pricing is temporarily unavailable";}
          return sendJson(response,200,{tenantId:context.tenantId,partners:this.community.partners(context.tenantId),redeems:this.community.redeems(context.tenantId),settings:this.community.settings(context.tenantId),...(this.role(context)==="owner"?{checkinSettings:this.community.checkinSettings(context.tenantId),shoutoutSettings:this.shoutoutStore?.settings(context.tenantId),voices:TTS_VOICE_OPTIONS.map(v=>({id:v.id,label:v.label}))}:{}),awards:this.community.awards(context.tenantId),awardEvents:STREAM_EVENT_AWARDS,bindings:this.community.bindings(context.tenantId),tasks:this.role(context)==="owner"?this.community.tasks(context.tenantId):[],stats:this.community.checkinStats(context.tenantId),watchtime:this.community.watchLeaders(context.tenantId),rideSettings:await this.community.rides.settings(context.tenantId),pricing,wallet:this.economy?.getWallet(context.tenantId,this.actor(context).id),diagnostics:this.role(context)==="owner"?this.community.providerDiagnostics(context.tenantId):[],owner:this.role(context)==="owner"});
        }
        if(request.method!=="POST")return sendJson(response,405,{message:"Use GET or POST"});requireSameOrigin(request);const body=await readJsonBody(request);
        if(body.action==="ride")return sendJson(response,200,await this.communityRuntime().ride({tenantId:context.tenantId,actorId:this.actor(context).id,displayName:this.actor(context).displayName,source:"web",requestId:String(body.requestId??""),currency:body.currency==="spmt"?"spmt":"streamer",...(body.maxSpmtCost===undefined?{}:{maxSpmtCost:Number(body.maxSpmtCost)})}));
        if(body.action==="checkin"){
          if(!this.economy||!this.client)throw new Error("Check-in runtime is unavailable");
          return sendJson(response,200,await this.communityRuntime().checkin({tenantId:context.tenantId,actorId:this.actor(context).id,linked:true,displayName:this.actor(context).displayName,partnerId:String(body.partnerId??""),source:"web",requestId:String(body.requestId??""),currency:body.currency==="spmt"?"spmt":"streamer",...(body.maxSpmtCost===undefined?{}:{maxSpmtCost:Number(body.maxSpmtCost)})}));
        }
        if(body.action==="redeem-request"){
          if(!this.client||!this.economy)throw new Error("Reward runtime is not configured");
          const currency=body.currency==="spmt"?"spmt":"streamer";
          if(currency==="spmt"&&this.operationMode!=="active")throw new Error("SPMT payments are disabled in this environment");
          return sendJson(response,200,await this.communityRuntime().redeemReward({tenantId:context.tenantId,userId:this.actor(context).id,displayName:this.actor(context).displayName,rewardId:String(body.rewardId??""),requestId:String(body.requestId??""),currency,...(body.maxSpmtCost===undefined?{}:{maxSpmtCost:Number(body.maxSpmtCost)})}));
        }
        this.requireOwner(context);
        if(["say","shoutout","voice-shoutout","brb-start","brb-stop","create-twitch-reward"].includes(String(body.action))){
          if(this.operationMode!=="active")throw new Error("Live stream presentation is disabled in this environment");
          const action=String(body.action),payload:Record<string,unknown>={action};
          if(action==="say"){payload.text=text(body.text,"text",5000);payload.voice=optionalText(body.voice,128)||"kokoro:af_heart";}
          if(action.includes("shoutout"))payload.username=text(body.username,"username",120).replace(/^@/,"");
          if(action==="create-twitch-reward") {const reward=this.community.redeems(context.tenantId).find(r=>r.id===body.rewardId);if(!reward)throw new Error("Choose a configured reward");payload.rewardId=reward.id;}
          return sendJson(response,202,this.community.requestTask(context.tenantId,String(body.requestId??""),payload));
        }
        if(body.action==="ride-settings"){
          const rewardId=String(body.rewardId??"");if(body.enabled===true&&(!this.community.redeems(context.tenantId).some(r=>r.id===rewardId&&r.enabled)||this.community.partners(context.tenantId).some(p=>p.rewardId===rewardId)))throw Error("Choose an enabled reward that is not assigned to an individual check-in");
          return sendJson(response,200,await this.community.rides.configure(context.tenantId,{enabled:body.enabled as boolean,rewardId}));
        }
        if(body.action==="checkin-settings"){
          if(!TTS_VOICE_OPTIONS.some(v=>v.id===body.voice))throw new Error("Choose a supported voice");
          return sendJson(response,200,this.community.saveCheckinSettings(context.tenantId,body as unknown as import("./community-store.js").StreamCheckinSettings));
        }
        if(body.action==="shoutout-settings"){
          if(!this.shoutoutStore)throw new Error("Shoutout settings are unavailable");
          if(!TTS_VOICE_OPTIONS.some(v=>v.id===body.voice))throw new Error("Choose a supported voice");
          const settings={aiEnabled:body.aiEnabled,prompt:body.prompt,greeting:body.greeting,cooldownMinutes:body.cooldownMinutes,voice:body.voice,discordEnabled:body.discordEnabled,excluded:typeof body.excluded==="string"?body.excluded.split(/[\n,]/).map(v=>v.trim()).filter(Boolean):body.excluded} as StreamWeaverShoutoutSettings;
          return sendJson(response,200,this.shoutoutStore.saveSettings(context.tenantId,settings));
        }
        if(body.action==="partner")return sendJson(response,200,await this.community.savePartner(context.tenantId,body as unknown as StreamPartner));
        if(body.action==="remove-partner"){this.community.removePartner(context.tenantId,String(body.id));return sendJson(response,200,{removed:true});}
        if(body.action==="redeem")return sendJson(response,200,this.community.saveRedeem(context.tenantId,body as unknown as StreamRedeem));
        if(body.action==="event-award")return sendJson(response,200,this.community.saveAward(context.tenantId,body as unknown as StreamEventAward));
        if(body.action==="binding")return sendJson(response,200,this.community.saveBinding(context.tenantId,body as unknown as StreamEventBinding));
        if(body.action==="settings")return sendJson(response,200,this.community.saveSettings(context.tenantId,body));
        throw new Error("Unknown stream operation");
      }
      if(["/api/streamweaver/control/pokemon/pokedex","/api/streamweaver/control/pokemon/export","/api/streamweaver/control/pokemon/card"].includes(url.pathname)){
        if(!this.pokemon)throw Error("Pokémon storage is not configured");if(request.method!=="GET")return sendJson(response,405,{message:"Use GET"});const actor={...this.actor(context),owner:this.role(context)==="owner"};
        if(url.pathname.endsWith("/pokedex"))return sendJson(response,200,{...this.pokemon.pokedex(context.tenantId,actor,url.searchParams.get("search")??"",Number(url.searchParams.get("offset")??0)),downloadsEnabled:this.operationMode==="active"});
        if(url.pathname.endsWith("/export")){response.writeHead(200,{"content-type":"application/json","content-disposition":'attachment; filename="pokemon-collection.json"',"cache-control":"no-store","x-content-type-options":"nosniff"});response.end(JSON.stringify(this.pokemon.exportCollection(context.tenantId,actor),null,2));return true;}
        const card=this.pokemon.ownedCard(context.tenantId,actor,url.searchParams.get("id")??"");if(url.searchParams.get("download")!=="png")return sendJson(response,200,{card});if(this.operationMode!=="active")throw Error("External card downloads are disabled here; collection JSON is available");
        if(!/^[A-Za-z0-9_-]{1,40}$/.test(card.setCode)||!/^[A-Za-z0-9_-]{1,40}$/.test(card.number))throw Error("This imported card has no supported TCG image identifier");
        const asset=await(this.options.fetchImpl??fetch)(`https://images.pokemontcg.io/${card.setCode}/${card.number}_hires.png`,{redirect:"error",signal:AbortSignal.timeout(20000)});if(!asset.ok||!asset.body)throw Error("Card image is unavailable");if(Number(asset.headers.get("content-length")??0)>12*1024*1024){await asset.body.cancel();throw Error("Card image is too large");}const reader=asset.body.getReader(),chunks:Uint8Array[]=[];let size=0;try{for(;;){const part=await reader.read();if(part.done)break;size+=part.value.length;if(size>12*1024*1024)throw Error("Card image is too large");chunks.push(part.value);}}finally{await reader.cancel().catch(()=>{})}const bytes=Buffer.concat(chunks);if(!bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])))throw Error("Card provider did not return a PNG image");response.writeHead(200,{"content-type":"image/png","content-disposition":`attachment; filename="${card.setCode}-${card.number}.png"`,"content-length":String(bytes.length),"cache-control":"private, no-store","x-content-type-options":"nosniff"});response.end(bytes);return true;
      }
      if(url.pathname==="/api/streamweaver/control/pokemon") {
        if(!this.pokemon)throw new Error("Pokémon storage is not configured");
        const actor={...this.actor(context),owner:this.role(context)==="owner"};
        if(request.method==="GET")return sendJson(response,200,{...this.pokemon.snapshot(context.tenantId,actor),actor,tenantId:context.tenantId});
        if(request.method!=="POST")return sendJson(response,405,{message:"Use GET or POST"});
        requireSameOrigin(request);const body=await readJsonBody(request,2_000_000);
        if(body.action==="fetch-set"){
          this.requireOwner(context);if(this.operationMode!=="active")throw new Error("External catalogs are disabled in this environment. Import a catalog file instead.");
          const set=String(body.set??"");if(!/^[a-zA-Z0-9-]{1,40}$/.test(set))throw new Error("Enter a valid set ID");
          const cards:import("./pokemon-runtime.js").StreamWeaverPokemonCatalogCardV1[]=[];let name=set;
          for(let page=1;page<=8;page++){
            const query=new URLSearchParams({q:`set.id:${set}`,page:String(page),pageSize:"250"});
            const response=await(this.options.fetchImpl??fetch)("https://api.pokemontcg.io/v2/cards?"+query,{headers:process.env.POKEMON_TCG_API_KEY?{"X-Api-Key":process.env.POKEMON_TCG_API_KEY}:{},redirect:"error",signal:AbortSignal.timeout(20000)});
            if(!response.ok)throw new Error(`Card catalog returned HTTP ${response.status}`);
            const payload=await response.json() as {data?:Array<Record<string,any>>};if(!Array.isArray(payload.data))throw new Error("Card catalog returned invalid data");
            for(const c of payload.data){name=String(c.set?.name??set);cards.push({name:String(c.name),number:String(c.number),setCode:set,rarity:String(c.rarity??"Common"),...(c.images?.small?{imageUrl:String(c.images.small)}:{}),...(c.supertype?{supertype:String(c.supertype)}:{}),...(c.hp?{hp:String(c.hp)}:{}),...(Array.isArray(c.nationalPokedexNumbers)?{nationalPokedexNumbers:c.nationalPokedexNumbers.filter((n:unknown)=>Number.isSafeInteger(n))}:{}),...(Array.isArray(c.types)?{types:c.types}:{}),...(Array.isArray(c.attacks)?{attacks:c.attacks}:{}),...(Array.isArray(c.weaknesses)?{weaknesses:c.weaknesses}:{}),...(Array.isArray(c.resistances)?{resistances:c.resistances}:{})});}
            if(payload.data.length<250)break;
          }
          body.action="catalog";body.catalog={name,cards};
        }
        const result=this.pokemon.act(context.tenantId,actor,body as unknown as PokemonAction);
        return sendJson(response,200,result);
      }

      if (request.method === "GET" && url.pathname === "/api/streamweaver/control") return await this.read(request, response, context);
      if (request.method === "GET" && url.pathname === "/api/streamweaver/control/economy/rate") {
        if (!this.economy) throw new Error("Points storage is not configured");
        const tenantId=context.tenantId, settings=this.economy.getSettings(tenantId);
        const spmt=await this.requireClient().getXpSupply(tenantId);
        // Read the local total after authority responds; no stale configured reference supply.
        const streamerPoints=this.economy.getCirculatingSupply(tenantId),spmtPoints=spmt.spendableSupply;
        const valid=Number.isSafeInteger(streamerPoints)&&streamerPoints>0&&Number.isSafeInteger(spmtPoints)&&spmtPoints>0;
        return sendJson(response,200,{available:valid,streamerPoints,spmtPoints,currencyName:settings?.currencyName??"Streamer points",...(valid?{streamerPointsPerXp:streamerPoints/spmtPoints,xpPerStreamerPoint:spmtPoints/streamerPoints}:{}),measuredAt:new Date().toISOString(),spmtMeasuredAt:spmt.measuredAt,...(!valid?{message:"A rate is available once both currencies have a nonzero outstanding supply."}:{})});
      }
      if(request.method==="GET"&&url.pathname==="/api/streamweaver/control/devices"){this.requireOwner(context);return sendJson(response,200,{devices:await this.deviceApi(request,context)});}
      if (request.method === "GET" && url.pathname === "/api/streamweaver/control/flows") return this.readFlows(response, context);
      if (request.method === "GET" && url.pathname === "/api/streamweaver/control/flows/ai/jobs") { this.requireOwner(context); return await this.readAiFlowJobs(request, response, context); }
      if(request.method==="GET"&&url.pathname==="/api/streamweaver/control/diagnostics"){
        this.requireOwner(context);
        const flows=this.requireFlows(),clean=(value:unknown)=>String(value??"").replace(/\bBearer\s+\S+/gi,"Bearer [redacted]").replace(/(bearer|token|secret|password|authorization)\s*[:=]\s*\S+/gi,"$1=[redacted]").slice(0,500);
        const runs=flows.listRuns(context.tenantId).map(run=>({packageId:run.packageId,command:run.command,state:run.state,occurredAt:run.occurredAt,error:clean(run.error),steps:(Array.isArray(run.steps)?run.steps:[]).map(value=>{const step=record(value)??{};return{id:clean(step.id),type:clean(step.type),state:clean(step.state)};})}));
        response.setHeader("content-disposition",'attachment; filename="streamweaver-diagnostics.json"');
        return sendJson(response,200,{schemaVersion:1,generatedAt:new Date().toISOString(),buildSha:this.options.buildSha??"unknown",operationMode:this.operationMode,tenantId:context.tenantId,installed:flows.listInstalls(context.tenantId),runs,currency:{walletCount:this.economy?.listWalletUserIds(context.tenantId).length??0,settings:this.economy?.getSettings(context.tenantId)},scope:"Runtime metadata only. Export individual flows from the command library. Currency changes are in the owner ledger."});
      }
      if (request.method === "GET" && url.pathname === "/api/streamweaver/control/activity") { this.requireOwner(context); return sendJson(response,200,{runs:this.requireFlows().listRuns(context.tenantId)}); }
      if (request.method === "GET" && url.pathname === "/api/streamweaver/control/voice/history") return sendJson(response,200,{history:this.runtimeSettings?.voiceHistory(context.tenantId,this.actor(context).id) ?? []});
      if(request.method==="GET"&&url.pathname==="/api/streamweaver/control/economy/ledger"){
        this.requireOwner(context);if(!this.economy)throw new Error("Economy runtime is not configured");
        const entries=this.economy.listLedger(context.tenantId,{...(url.searchParams.get("userId")?{userId:identifier(url.searchParams.get("userId"),"userId")}:{}),...(url.searchParams.get("before")?{before:Number(url.searchParams.get("before"))}:{}),limit:50});
        return sendJson(response,200,{entries,nextBefore:entries.length===50?entries.at(-1)!.id:null});
      }
      if (request.method === "GET" && url.pathname === "/api/streamweaver/control/economy/wallet") { this.requireOwner(context); if(!this.economy)throw new Error("Economy runtime is not configured");return sendJson(response,200,{wallet:this.economy.getWallet(context.tenantId,identifier(url.searchParams.get("userId"),"userId"))}); }
      if (request.method === "GET" && /^\/api\/streamweaver\/control\/flows\/[^/]+\/export\/streamerbot$/.test(url.pathname)) return this.exportFlow(response, context, decodeURIComponent(url.pathname.split("/").at(-3) ?? ""), "streamerbot");
      if (request.method === "GET" && /^\/api\/streamweaver\/control\/flows\/[^/]+\/export$/.test(url.pathname)) return this.exportFlow(response, context, decodeURIComponent(url.pathname.split("/").at(-2) ?? ""));
      if (request.method === "GET" && /^\/api\/streamweaver\/control\/voice\/jobs\/[^/]+$/.test(url.pathname)) return await this.job(response, context, decodeURIComponent(url.pathname.split("/").at(-1) ?? ""));
      if (request.method !== "POST") return sendJson(response, 405, { error: "method_not_allowed" });
      requireSameOrigin(request);
      const body = await readJsonBody(request);
      if (url.pathname === "/api/streamweaver/control/voice") return await this.voice(response, context, body);
      if (url.pathname === "/api/streamweaver/control/voice/history/clear") { this.runtimeSettings?.clearVoice(context.tenantId,this.actor(context).id); return sendJson(response,200,{cleared:true}); }
      this.requireOwner(context);
      if(url.pathname==="/api/streamweaver/control/research"){if(!this.runtimeSettings)throw new Error("StreamWeaver runtime is not configured");return sendJson(response,200,{research:this.runtimeSettings.saveResearch(context.tenantId,body)});}
      if(url.pathname==="/api/streamweaver/control/devices/pair"){return sendJson(response,200,await this.deviceApi(request,context,{deviceId:`companion-${randomUUID()}`,name:String(body.name??"").trim().slice(0,100),kind:"companion",capabilities:["obs.scene","obs.stream","media.playback"],ttlSeconds:900},"/v1/devices/bootstrap"));}
      if(url.pathname==="/api/streamweaver/control/devices"){if(!Array.isArray(body.actions))throw new Error("Device actions must be an array");return sendJson(response,200,await this.deviceApi(request,context,{deviceId:identifier(body.deviceId,"deviceId"),appId:"streamweaver",actions:Array.isArray(body.actions)?body.actions:[]}));}
      if(url.pathname==="/api/streamweaver/control/appearance"){
        if(!this.runtimeSettings||!this.client)throw new Error("StreamWeaver runtime is not configured");
        const appearance=this.runtimeSettings.saveAppearance(context.tenantId,body);
        await this.client.publishEvent(context.tenantId,"streamweaver.avatar.updated.v1",{...appearance,displayName:this.persona?.get(context.tenantId)?.displayName??"Assistant"},`streamweaver-avatar:${randomUUID()}`);
        return sendJson(response,200,{appearance});
      }
      if(url.pathname==="/api/streamweaver/control/avatar-build"){
        if(!this.avatarBuildEnabled)throw Error("Avatar rigging is disabled in this environment");
        const modelAssetId=identifier(body.modelAssetId,"modelAssetId"),asset=await this.deviceApi(request,context,undefined,"/v1/media/assets/"+modelAssetId);
        if(asset.tenantId!==context.tenantId||asset.ownerUserId!==this.actor(context).id||String(asset.contentType)!=="model/gltf-binary")throw Error("Choose a GLB model you own from Media Files");
        const result=await this.requireClient().createExecutionJob(context.tenantId,{ownerAppId:"streamweaver",capabilityId:STREAMWEAVER_AVATAR_BUILD_CAPABILITY,executionOwner:"streamweaver",billedUserId:this.actor(context).id,meteredResource:"image-generations",usageQuantity:1,executionTarget:parseExecutionTargetV1(process.env.STELLAR_EXECUTION_TARGET),meteringTarget:"hosted",input:{schemaVersion:1,modelAssetId}},idempotency(body.requestId,"avatar-build"));
        return sendJson(response,202,{jobId:result.job.id,state:result.job.state});
      }
      if(url.pathname==="/api/streamweaver/control/twitch"){
        if(!this.runtimeSettings)throw new Error("StreamWeaver runtime is not configured");
        // The boot restore for the selection: the durable record
        // merges into the local row before the save below is served,
        // so a fresh instance never answers from a snapshot-stale row
        // (the 19:37Z / 20:43Z rollbacks). Deterministic, per request,
        // and a no-op once the two agree.
        await this.runtimeSettings.restoreTwitchBroadcaster(context.tenantId);
        const id=String(body.broadcasterId??''),snapshot=await fetchAppPlatformSnapshot({appId:"streamweaver",spmtOrigin:this.options.spmtOrigin,request,sources:["providerLinks"]});
        const links=Array.isArray(snapshot.providerLinks)?snapshot.providerLinks as Array<Record<string,unknown>>:[];
        if(id&&!links.some(link=>link.provider==='twitch'&&link.providerUserId===id&&!link.revokedAt))throw new Error("Choose one of your active linked Twitch identities");
        return sendJson(response,200,this.runtimeSettings.setTwitchBroadcaster(context.tenantId,id));
      }
      if (url.pathname === "/api/streamweaver/control/links") { if(!this.runtimeSettings)throw new Error("StreamWeaver runtime is not configured");return sendJson(response,200,{links:this.runtimeSettings.saveLinks(context.tenantId,body)}); }
      if (url.pathname === "/api/streamweaver/control/botshare") { if(!this.relay)throw new Error("StreamWeaver runtime is not configured");if(typeof body.enabled!=="boolean")throw new Error("enabled must be a boolean");this.relay.setBotShare(context.tenantId,body.enabled);return sendJson(response,200,{enabled:body.enabled}); }
      if (url.pathname === "/api/streamweaver/control/flows/save") return sendJson(response,200,{package:this.requireFlows().editDraft(context.tenantId,body.package,this.actor(context),typeof body.expectedUpdatedAt==="string"?body.expectedUpdatedAt:undefined)});
      if (url.pathname === "/api/streamweaver/control/flows/copy") return sendJson(response,200,{package:this.requireFlows().copyDraft(context.tenantId,identifier(body.packageId,"packageId"),this.actor(context))});
      if (url.pathname === "/api/streamweaver/control/flows/delete") return sendJson(response,200,{removed:this.requireFlows().deleteDraft(context.tenantId,identifier(body.packageId,"packageId"),this.actor(context).id)});
      if (url.pathname === "/api/streamweaver/control/flows/toggle") { if(typeof body.enabled!=="boolean")throw new Error("enabled must be a boolean");return sendJson(response,200,{install:this.requireFlows().setInstallEnabled(context.tenantId,identifier(body.packageId,"packageId"),body.enabled)}); }
      if (url.pathname === "/api/streamweaver/control/flows/install") return this.installFlow(response, context, body);
      if (url.pathname === "/api/streamweaver/control/flows/uninstall") return this.uninstallFlow(response, context, body);
      if (url.pathname === "/api/streamweaver/control/flows/import") return this.importFlow(response, context, body);
      if (url.pathname === "/api/streamweaver/control/flows/approve") return this.approveFlow(response, context, body);
      if (url.pathname === "/api/streamweaver/control/flows/publish") return this.publishFlow(response, context, body);
      if (url.pathname === "/api/streamweaver/control/flows/preview") return await this.previewFlow(response, context, body);
      if(url.pathname==="/api/streamweaver/control/flows/test"){
        if(!this.testRooms)throw Error("Flow test rooms are unavailable");const user=this.actor(context).id;
        if(body.testId){const seat=body.seat==="b"?"b":"a";return sendJson(response,200,await this.testRooms.act(context.tenantId,user,identifier(body.testId,"testId"),seat,String(body.action??"view"),body.index===undefined?undefined:Number(body.index)));}
        const pkg=this.requireFlows().get(context.tenantId,identifier(body.packageId,"packageId"));if(!pkg||pkg.author.id!==user||pkg.visibility!=="private")throw Error("Select one of your private flows to test");
        return sendJson(response,200,body.action==="suite"?await this.testRooms.test(context.tenantId,user,pkg):await this.testRooms.start(context.tenantId,user,pkg));
      }
      if (url.pathname === "/api/streamweaver/control/flows/ai") return await this.requestAiFlow(request, response, context, body);
      if (url.pathname === "/api/streamweaver/control/flows/ai/complete") return await this.completeAiFlow(response, context, body);
      if (url.pathname === "/api/streamweaver/control/persona") return this.updatePersona(response, context, body);
      if(url.pathname==="/api/streamweaver/control/economy/bulk"){
        if(!this.economy)throw new Error("Economy runtime is not configured");
        if(body.mode!=="add"&&body.mode!=="set")throw new Error("Choose add or set");
        const amount=integer(body.amount,body.mode==="set"?0:-1000000000000,1000000000000,"amount"),operationId=identifier(body.idempotencyKey,"idempotencyKey"),admin=new StreamWeaverAdminEconomy(this.economy,context.tenantId,{listCanonicalUserIds:()=>this.economy!.listWalletUserIds(context.tenantId)});
        const count=await (body.mode==="add"?admin.addToAll(amount,operationId,{actorId:this.actor(context).id}):admin.setToAll(amount,operationId,{actorId:this.actor(context).id}));
        await this.publishEconomyOverlay(context.tenantId,`bulk:${operationId}`);return sendJson(response,200,{count});
      }
      if (url.pathname === "/api/streamweaver/control/economy/adjust") {
        if(!this.economy)throw new Error("Economy runtime is not configured");
        if(body.mode!=="add"&&body.mode!=="set")throw new Error("Choose add or set");
        const userId=identifier(body.userId,"userId"),amount=integer(body.amount,body.mode==="set"?0:-1000000000000,1000000000000,"amount");
        if(!this.economy.listWalletUserIds(context.tenantId).includes(userId)&&userId!==this.actor(context).id)throw new Error("Choose an existing currency wallet or your own account");
        const result=this.economy.adjustOnce(context.tenantId,userId,body.mode,amount,identifier(body.idempotencyKey,"idempotencyKey"),this.actor(context).id);
        await this.publishEconomyOverlay(context.tenantId,`wallet:${String(body.idempotencyKey)}`);
        return sendJson(response,200,result);
      }
      if (url.pathname === "/api/streamweaver/control/economy") return await this.updateEconomy(response, context, body);
      return sendJson(response, 404, { error: "not_found" });
    } catch (error) {
      const message = safeError(error);
      const status = /sign in|session/i.test(message) ? 401 : /owner access/i.test(message) ? 403 : /runtime is not configured|unavailable/i.test(message) ? 503 : 400;
      return sendJson(response, status, { error: "streamweaver_control_failed", message });
    }
  }

  private async deviceApi(request:IncomingMessage,context:SessionContext,body?:Record<string,unknown>,path?:string){
    const response=await (this.options.fetchImpl??fetch)(this.options.spmtOrigin+(path??(body?"/v1/devices/automation":"/v1/devices")),{method:body?"POST":"GET",headers:{accept:"application/json","x-spmt-app":"streamweaver","x-spmt-tenant":context.tenantId,...(request.headers.cookie?{cookie:request.headers.cookie}:{}),...(request.headers.authorization?{authorization:request.headers.authorization}:{}),...(body?{"content-type":"application/json"}:{})},...(body?{body:JSON.stringify(body)}:{}),redirect:"error",signal:AbortSignal.timeout(10000)});
    if(!(response.headers.get("content-type")??"").includes("application/json"))throw new Error("The device service returned an unreadable response");const value=await response.json() as Record<string,unknown>;if(!response.ok)throw new Error(String(value.message??value.error??"The device service is unavailable"));return value;
  }
  private async read(request: IncomingMessage, response: ServerResponse, context: SessionContext) {
    const snapshot = await fetchAppPlatformSnapshot({ appId: "streamweaver", spmtOrigin: this.options.spmtOrigin, request, sources: ["providerLinks", "workers", "stellarCapabilities"] });
    const tenantId = context.tenantId, actorId = String(context.session.actorId ?? "");
    const suiteWorkers = this.client ? await this.client.listExecutionWorkers({ tenantId }).catch(() => [] as ExecutionWorkerProjectionV1[]) : [];
    const botActions = STREAMWEAVER_BOT_ACTION_CATALOG.map((action) => ({ ...action, policy: this.operationMode === "read-only" && action.risk !== "read" ? "simulated" as const : "allowed" as const, availability: (this.operationMode === "read-only" && action.id === "sw.image.generate") || suiteActionReady(suiteWorkers, tenantId, routeSpmtSuiteAction(action.id).capabilityId) ? "connected" as const : "setup-required" as const }));
    const connectedSuiteActions = botActions.filter((action) => action.availability === "connected").length;
    const suiteActions = connectedSuiteActions === botActions.length ? "connected" : connectedSuiteActions ? "partial" : "setup-required";
    const personaDocument = this.persona?.read(tenantId) ?? null;
    const persona = this.persona?.get(tenantId) ?? null;
    const economySettings = this.economy?.getSettings(tenantId) ?? DEFAULT_STREAMWEAVER_GAMBLE_SETTINGS;
    const wallet = this.economy && actorId ? this.economy.getWallet(tenantId, actorId) : null;
    const connections = (this.options.connections ?? []).filter((item) => item.tenantId === tenantId && item.desired).map(({ provider, connectionId, channelId, providerAccountId }) => ({ provider, connectionId, channelId, providerAccountId }));
    const installedFlows = this.flows?.listInstalledPackages(tenantId) ?? [];
    let devices:unknown[]=[],deviceError:string|undefined;if(this.role(context)==="owner")try{const value=await this.deviceApi(request,context);if(!Array.isArray(value))throw new Error("The device list is invalid");devices=value;}catch(error){deviceError=error instanceof Error?error.message:"Devices could not be read";}

    return sendJson(response, 200, {
      schemaVersion: 1,
      tenantId,
      session: context.session,
      role: this.role(context),
      operationMode: this.operationMode,
      avatarBuildEnabled: this.avatarBuildEnabled,
      devices,deviceError,
      runtimeReady: Boolean(this.client && this.persona && this.economy),
      providerLinks: snapshot.providerLinks,
      connections,
      appearance:this.runtimeSettings?.appearance(tenantId)??{},
      twitch:{broadcasterId:this.runtimeSettings?.twitchBroadcaster(tenantId)??""},
      workers: snapshot.workers,
      stellarCapabilities: snapshot.stellarCapabilities,
      research:this.runtimeSettings?.research(tenantId),
      personaDocument,
      persona,
      creatorLinks:this.runtimeSettings?.getLinks(tenantId) ?? {},
      botShareEnabled:this.relay?.botShareEnabled(tenantId) ?? false,
      economy: { settings: economySettings, wallet, leaderboard: this.economy?.listLeaderboard(tenantId, 10) ?? [] },
      botRuntime: {
        publicCommands: connections.length ? "connected" : "setup-required",
        suiteActions,
        suiteActionsMessage: `${connectedSuiteActions} of ${botActions.length} cross-app actions have a ready app-owned worker. Commands from Voice Commander, chat, MountainView, and Companion use the same SPMT job pipeline.`,
      },
      botActions,
      aiAuthoring:{ready:Boolean(this.authorWorker),createModel:"gpt-5.6-sol",editModel:"gpt-5.6-luna"},
      flows: { installed: installedFlows.length, community: this.flows?.listCommunity().length ?? 0 },
    });
  }

  private readFlows(response: ServerResponse, context: SessionContext) {
    const store = this.requireFlows(), installed = store.listInstalls(context.tenantId), installedIds = new Set(installed.map((item) => item.packageId));
    const community = store.listCommunity().map((item) => ({ ...item, installed: installedIds.has(item.packageId) }));
    const drafts = store.listTenantPackages(context.tenantId).filter((item) => item.visibility === "private").map((item) => ({ ...item, installed: installedIds.has(item.packageId) }));
    return sendJson(response, 200, { schemaVersion: 1, tenantId: context.tenantId, installed, community, drafts, startsEmpty: true, role:this.role(context) });
  }

  private installFlow(response: ServerResponse, context: SessionContext, body: Record<string, unknown>) { const install=this.requireFlows().install(context.tenantId,identifier(body.packageId,"packageId"));return sendJson(response,200,{schemaVersion:1,install}); }
  private uninstallFlow(response: ServerResponse, context: SessionContext, body: Record<string, unknown>) { const removed=this.requireFlows().uninstall(context.tenantId,identifier(body.packageId,"packageId"));return sendJson(response,200,{schemaVersion:1,removed}); }
  private importFlow(response: ServerResponse, context: SessionContext, body: Record<string, unknown>) { const actor=this.actor(context),source=body.package as Record<string,unknown>;
    if(source&&typeof source==='object'&&(source.schemaVersion!==1||Array.isArray(source.nodes))){const review=importStreamWeaverLegacy(source,actor,new Date().toISOString(),context.tenantId),store=this.requireFlows();const packages=review.packages.map(pkg=>store.get(context.tenantId,pkg.packageId)??store.saveDraft(context.tenantId,pkg,actor));return sendJson(response,200,{schemaVersion:1,packages,warnings:review.warnings});}
    const result=this.requireFlows().importPackage(context.tenantId,body.package,actor);return sendJson(response,200,{schemaVersion:1,...result}); }
  private approveFlow(response: ServerResponse, context: SessionContext, body: Record<string, unknown>) { const result=this.requireFlows().approveAndInstall(context.tenantId,identifier(body.packageId,"packageId"));return sendJson(response,200,{schemaVersion:1,...result}); }
  private publishFlow(response: ServerResponse, context: SessionContext, body: Record<string, unknown>) { const value=this.requireFlows().publish(context.tenantId,identifier(body.packageId,"packageId"),this.actor(context));return sendJson(response,200,{schemaVersion:1,package:value}); }
  private exportFlow(response: ServerResponse, context: SessionContext, packageId: string, format: "streamweaver" | "streamerbot" = "streamweaver") { const store=this.requireFlows(),value=format==="streamerbot"?store.exportStreamerBot(context.tenantId,packageId):store.exportPackage(context.tenantId,packageId);response.setHeader("content-disposition",`attachment; filename="${packageId.replace(/[^A-Za-z0-9._-]/g,"-")}.${format}.json"`);return sendJson(response,200,value); }

  private async previewFlow(response: ServerResponse, context: SessionContext, body: Record<string, unknown>) {
    const store=this.requireFlows(),client=this.requireClient(),packageId=identifier(body.packageId,"packageId"),item=store.get(context.tenantId,packageId);
    if(!item)throw new Error("Flow package does not exist or is not visible to this tenant");
    const commandId=body.commandId===undefined?(item.commands.find((entry)=>entry.role==="primary")?.id??item.commands[0]?.id):identifier(body.commandId,"commandId"),command=item.commands.find((entry)=>entry.id===commandId);
    if(!command)throw new Error("Flow preview command does not exist");
    const provider=simulationProvider(body.provider),messageText=optionalText(body.message,8_000)||command.trigger,actor=this.actor(context),now=new Date().toISOString(),nonce=`${Date.now()}:${Math.random().toString(36).slice(2)}`,roomId=`streamweaver:flow-builder:${actor.id}`;
    const mentionName=messageText.match(/(?:^|\s)@([A-Za-z0-9_]{1,40})/)?.[1];
    const delivery:NormalizedChatDeliveryV1={schemaVersion:1,deliveryId:`simulation:${nonce}`,consumerId:"streamweaver.installed-flows",attempts:1,message:{schemaVersion:1,tenantId:context.tenantId,provider,connectionId:"simulation",channelId:roomId,messageId:`simulation:${nonce}`,text:messageText,occurredAt:now,actor:{providerUserId:actor.id,canonicalUserId:actor.id,username:actor.displayName,displayName:actor.displayName,isBot:false,roles:["broadcaster"]},mentions:mentionName?[{token:`@${mentionName}`,providerUserId:`simulation:${mentionName}`,username:mentionName}]:[]}};
    const state=new MemoryStreamWeaverCommandState(),egress={send:async()=>({providerMessageId:`simulation:${nonce}`})},native=new StreamWeaverDonorCommandConsumer({services:new DefaultStreamWeaverDonorCommandServices(this.runtimeSettings?{links:this.runtimeSettings}:{}),identities:{resolve:()=>actor.id},state,egress,nowMs:()=>Date.parse(now)}),runtime=new StreamWeaverInstalledFlowConsumer(store,state,egress,undefined,native),preview=await runtime.preview(item,command.id,delivery);
    const inputEvent=await client.publishSimulationRoomEvent(context.tenantId,{roomId,roomName:"StreamWeaver flow previews",lane:"chat",direction:"ingress",title:`${command.trigger} preview input`,body:messageText,provider,connectionId:"simulation",channelId:roomId,data:{packageId,commandId:command.id}},`flow-preview:${nonce}:input`);
    const events=[];
    for(const [index,output] of preview.outputs.entries()){
      const lane=output.type==="obs-scene"||output.type==="obs-source"?"overlay":output.type==="send-chat"||output.type==="send-discord"||output.type==="run-native"?"chat":"app";
      events.push(await client.publishSimulationRoomEvent(context.tenantId,{roomId,roomName:"StreamWeaver flow previews",lane,direction:lane==="chat"?"egress":"preview",title:`${command.trigger} · ${output.type}`,body:output.text,provider,connectionId:"simulation",channelId:roomId,replyToMessageId:delivery.message.messageId,data:{packageId,commandId:command.id,actionId:output.actionId,actionType:output.type}},`flow-preview:${nonce}:output:${index}`));
    }
    if(!preview.outputs.length)events.push(await client.publishSimulationRoomEvent(context.tenantId,{roomId,roomName:"StreamWeaver flow previews",lane:"app",direction:"preview",title:`${command.trigger} completed`,body:"This command completed without a visible output.",data:{packageId,commandId:command.id}},`flow-preview:${nonce}:empty`));
    return sendJson(response,200,{schemaVersion:1,roomId,packageId,command:preview.command,input:messageText,outputs:preview.outputs,events:[inputEvent,...events]});
  }

  private async requestAiFlow(request: IncomingMessage, response: ServerResponse, context: SessionContext, body: Record<string, unknown>) {
    if (this.operationMode === "read-only" && !this.options.privateAiDraftsEnabled) return sendJson(response, 200, { schemaVersion: 1, status: "blocked", reason: "Live-read mode accepts incoming data but does not send an AI request." });
    const idea=text(body.idea,"idea",STREAMWEAVER_AI_FLOW_IDEA_LIMIT),client=this.requireClient(),userId=String(context.session.actorId??"");
    let devices:unknown[]=[];
    try { const value=await this.deviceApi(request,context); if(Array.isArray(value))devices=value; } catch { /* Device setup is optional; unregistered devices must not be invented. */ }
    const connections=(this.options.connections??[]).filter(item=>item.tenantId===context.tenantId&&item.desired);
    if(this.authorWorker){
      const sourceId=body.packageId===undefined?undefined:identifier(body.packageId,"packageId"),source=sourceId?this.requireFlows().get(context.tenantId,sourceId):undefined;
      if(sourceId&&(!source||source.author.id!==userId||source.visibility!=="private"))throw Error("Select one of your saved private flows before requesting an edit");
      if(source&&body.expectedUpdatedAt!==source.updatedAt)throw Error("Save or reopen the current flow before requesting an AI edit");
      const result=await client.createExecutionJob(context.tenantId,{ownerAppId:"streamweaver",capabilityId:FLOW_AUTHOR_CAPABILITY,executionOwner:"streamweaver",billedUserId:userId,meteredResource:"ai-chat-requests",usageQuantity:1,executionTarget:parseExecutionTargetV1(process.env.STELLAR_EXECUTION_TARGET),meteringTarget:"hosted",input:{idea,displayName:this.actor(context).displayName,devices,connections,...(source?{sourcePackageId:source.packageId,sourceRevision:source.updatedAt}:{})}},idempotency(body.idempotencyKey,"streamweaver-flow-ai"));
      return sendJson(response,202,{status:"accepted",jobId:result.job.id,model:source?"gpt-5.6-luna":"gpt-5.6-sol"});
    }
    const prompt=buildStreamWeaverAiFlowPrompt(idea,{devices,connections});
    const result=await client.invokeCommunityAssistant(context.tenantId,{userId,message:prompt,surface:"developer",conversationId:`streamweaver:flow-coder:${userId}`,routingPreference:"automatic",remember:false},idempotency(body.idempotencyKey,"streamweaver-flow-ai"));
    return sendJson(response,result.status==="accepted"?202:503,{...result,kind:"flow-builder",toolCatalog:"apollo-streamweaver"});
  }

  private async readAiFlowJobs(request: IncomingMessage, response: ServerResponse, context: SessionContext) {
    const userId=String(context.session.actorId??""),reads=await Promise.allSettled(["stellar-core","streamweaver"].map(app=>this.deviceApi(request,context,undefined,"/v1/jobs?ownerAppId="+app+"&limit=100"))),jobs=reads.flatMap(result=>result.status==="fulfilled"&&Array.isArray(result.value)?result.value:[]) as unknown as ExecutionJobV1[];
    const unavailable=reads.filter(result=>result.status==="rejected").length;
    return sendJson(response,200,{jobs:jobs.filter(job=>this.isAiFlowJob(job,userId)).sort((a,b)=>b.createdAt.localeCompare(a.createdAt)).map(job=>({jobId:job.id,state:job.state,createdAt:job.createdAt,updatedAt:job.updatedAt,model:job.result?.model??(job.capabilityId===FLOW_AUTHOR_CAPABILITY?(job.input.sourcePackageId?"gpt-5.6-luna":"gpt-5.6-sol"):"legacy"),repairAttempt:this.aiFlowRepairAttempt(job),reason:job.error?.message,packageId:this.requireFlows().get(context.tenantId,`flow.ai.${job.id}`)?.packageId})),...(unavailable?{warning:`${unavailable} AI draft history source${unavailable===1?" is":"s are"} temporarily unavailable.`}:{})});
  }

  private isAiFlowJob(job: {billedUserId:string;capabilityId:string;input:Record<string,unknown>},userId:string) {
    const conversation=String(job.input.conversationId??"");
    if(job.billedUserId===userId&&job.capabilityId===FLOW_AUTHOR_CAPABILITY)return true;
    return job.billedUserId===userId && job.capabilityId==="stellar-core.ai-chat.v1" && [ `streamweaver:flow-coder:${userId}`, `streamweaver:flow-coder:${userId}:repair` ].includes(conversation);
  }

  private aiFlowRepairAttempt(job:{idempotencyKey:string}) { return Number(job.idempotencyKey.match(/streamweaver-flow-ai-repair:.*:([12])$/)?.[1]??0); }

  private async completeAiFlow(response: ServerResponse, context: SessionContext, body: Record<string, unknown>) {
    const jobId=identifier(body.jobId,"jobId"),job=await this.requireClient().getExecutionJob(context.tenantId,jobId),userId=String(context.session.actorId??"");
    if (!this.isAiFlowJob(job,userId)) throw new Error("AI flow job is not visible to this user");
    if (job.state!=="succeeded") return sendJson(response,202,{schemaVersion:1,state:job.state,jobId,reason:job.error?.message});
    const repairAttempt=this.aiFlowRepairAttempt(job),packageId=`flow.ai.${jobId}`,existing=this.requireFlows().get(context.tenantId,packageId);
    if(existing)return sendJson(response,200,{schemaVersion:1,state:"succeeded",package:existing,validated:true,repairAttempts:repairAttempt});
    if(job.capabilityId===FLOW_AUTHOR_CAPABILITY){
      const normalized=normalizeFlowPackage(record(job.result)?.package,{now:new Date().toISOString(),author:this.actor(context),visibility:"private"});assertStreamWeaverFlowRunnable(normalized);
      const saved=this.requireFlows().saveDraft(context.tenantId,{...normalized,packageId,author:this.actor(context)},this.actor(context));
      return sendJson(response,200,{state:"succeeded",package:saved,model:job.result?.model,validated:true});
    }
    const result=record(job.result),raw=String(result?.text??record(result?.output)?.text??"");
    try {
      const parsed=parseJsonObject(raw),candidate=record(record(parsed)?.package)??parsed;
      const normalized=normalizeFlowPackage(candidate,{now:new Date().toISOString(),author:this.actor(context),visibility:"private"});
      for(const action of normalized.actions)assertFlowCodeValue(action.config);
      assertStreamWeaverFlowRunnable(normalized);
      const saved=this.requireFlows().saveDraft(context.tenantId,{...normalized,packageId},this.actor(context));
      return sendJson(response,200,{schemaVersion:1,state:"succeeded",package:saved,validated:true,repairAttempts:repairAttempt});
    } catch(error) {
      if(repairAttempt>=STREAMWEAVER_AI_FLOW_REPAIR_LIMIT)throw new Error(`Stellar could not produce a runnable flow after ${repairAttempt+1} drafts: ${safeError(error)}`);
      const original=String(record(job.input)?.message??"");
      if(!original)throw error;
      const retry=await this.requireClient().invokeCommunityAssistant(context.tenantId,{userId,message:buildStreamWeaverAiFlowRepairPrompt(original,raw,error),surface:"developer",conversationId:`streamweaver:flow-coder:${userId}:repair`,routingPreference:"automatic",remember:false},`streamweaver-flow-ai-repair:${jobId}:${repairAttempt+1}`);
      if(retry.status!=="accepted")throw new Error(retry.reason);
      return sendJson(response,202,{schemaVersion:1,state:"repairing",jobId:retry.jobId,repairAttempt:repairAttempt+1,reason:safeError(error)});
    }
  }

  private async voice(response: ServerResponse, context: SessionContext, body: Record<string, unknown>) {
    const message = text(body.message, "message", 5_000), destination = destinationValue(body.destination);
    if(body.research===true&&!this.runtimeSettings?.research(context.tenantId).enabled)throw new Error("Enable research in Research preferences before using this form.");
    const requestId=idempotency(body.idempotencyKey,"voice"), occurredAt=new Date().toISOString();
    const reply=(status:number,value:Record<string,unknown>)=>{if(destination!=="private")this.runtimeSettings?.recordVoice(context.tenantId,this.actor(context).id,requestId,{requestId,message,destination,occurredAt,...value});return sendJson(response,status,value);};
    const builtin = detectStreamWeaverVoiceBuiltin(message);
    if (builtin && builtin.action !== "translation") {
      this.requireOwner(context);
      if (!this.community) throw new Error("Stream operations storage is not configured");
      if (this.operationMode !== "active") throw new Error("Live stream presentation is disabled in this environment");
      const payload: Record<string, unknown> = { action: builtin.action, source: "voice-commander" };
      if (builtin.action === "voice-shoutout") payload.username = builtin.username;
      const queued = this.community.requestTask(context.tenantId, idempotency(body.idempotencyKey, "voice-builtin"), payload);
      return reply(202, { schemaVersion: 1, kind: "voice-builtin", action: builtin.action, ...(builtin.action === "voice-shoutout" ? { username: builtin.username } : {}), requestId: queued.requestId });
    }
    if (builtin?.action === "translation") return reply(200, { schemaVersion: 1, kind: "voice-builtin", action: "translation", enabled: builtin.enabled });
    const detected = detectStreamWeaverBotAction(message);
    const userId = String(context.session.actorId ?? "");
    if (!userId) throw new Error("The signed-in user identity is unavailable");
    if (detected) {
      const descriptor = spmtSuiteActionDescriptor(detected.action);
      const client = this.requireClient();
      const provider: "twitch" | "discord" | undefined = destination === "twitch" || destination === "discord" ? destination : undefined;
      const connection = provider ? this.connection(context.tenantId, provider, body.connectionId) : undefined;
      const requestId = idempotency(body.idempotencyKey, "streamweaver-suite-source"), roomId = connection && provider ? `${provider}:${connection.connectionId}:${connection.channelId}` : `streamweaver:voice-commander:${userId}`;
      if (this.operationMode === "read-only") await client.publishSimulationRoomEvent(context.tenantId, { roomId, lane: "app", direction: "preview", title: `${detected.action} Voice Commander input`, body: message, ...(provider ? { provider } : {}), ...(connection ? { connectionId: connection.connectionId, channelId: connection.channelId } : {}), data: { action: detected.action, risk: descriptor.risk, phase: "routed", arguments: Object.entries(detected.args).map(([name, value]) => ({ name, value })) } }, `voice-simulation:${requestId}:routed`);
      if (this.operationMode === "read-only" && detected.action === "sw.image.generate") return reply( 200, { schemaVersion: 1, kind: "preview", status: "simulated", operationMode: this.operationMode, action: detected.action, risk: descriptor.risk, roomId, reason: "Image generation was previewed without contacting an external image provider." });
      const result = await client.createSuiteActionJob(context.tenantId, { schemaVersion: 1, action: detected.action, args: detected.args, actor: { userId, username: String(context.session.username ?? context.session.displayName ?? userId), role: this.role(context) }, source: { kind: "voice-commander", ...(connection && provider ? { provider, channelId: connection.channelId, connectionId: connection.connectionId } : {}), requestId, ...(this.operationMode === "read-only" ? { simulation: true } : {}) } }, idempotency(body.idempotencyKey, "streamweaver-suite-action"));
      return reply( 202, { schemaVersion: 1, kind: "suite-action", action: detected.action, duplicate: result.duplicate, jobId: result.job.id, state: result.job.state });
    }
    if (this.operationMode === "read-only" && (destination === "ai" || destination === "private")) return reply( 200, { schemaVersion: 1, kind: "preview", status: "blocked", operationMode: this.operationMode, destination, reason: "Shadow mode does not send live chat data to an external assistant. Choose a provider destination to deliver into its internal shadow room." });
    const client = this.requireClient();
    if (destination === "ai" || destination === "private") {
      const configured = this.persona?.get(context.tenantId),intent=streamWeaverResearchIntent(message),preferences=this.runtimeSettings?.research(context.tenantId);
      const result = await client.invokeCommunityAssistant(context.tenantId, { userId, message,...(intent.kind==="query"&&preferences?.enabled?{research:{...preferences,query:intent.query}}:{}), surface: "app", conversationId: `streamweaver:voice:${destination}:${userId}`, routingPreference: "automatic", remember: destination === "ai", ...(configured ? { presentation: { personaId: configured.personaId, displayName: configured.displayName, instructions: configured.instructions, memoryPolicy: configured.memoryPolicy } } : {}) }, idempotency(body.idempotencyKey, "streamweaver-voice-ai"));
      return reply( result.status === "accepted" ? 202 : 503, { ...result, kind: "assistant", destination });
    }
    const connection = this.connection(context.tenantId, destination, body.connectionId);
    const result = await client.createExecutionJob(context.tenantId, { ownerAppId: "streamweaver", capabilityId: "streamweaver.voice-egress.v1", executionOwner: "streamweaver", billedUserId: userId, meteredResource: "hosted-worker-minutes", usageQuantity: 1, executionTarget: parseExecutionTargetV1(process.env.STELLAR_EXECUTION_TARGET), meteringTarget: "hosted", input: { schemaVersion: 1, destination, connectionId: connection.connectionId, channelId: connection.channelId, text: message, actorUserId: userId } }, idempotency(body.idempotencyKey, "streamweaver-voice-egress"));
    return reply( 202, { schemaVersion: 1, kind: "egress", destination, duplicate: result.duplicate, jobId: result.job.id, state: result.job.state });
  }

  private async job(response: ServerResponse, context: SessionContext, jobId: string) {
    if (!/^[A-Za-z0-9._:@/-]{1,300}$/.test(jobId)) throw new Error("Voice job id is invalid");
    const job = await this.requireClient().getExecutionJob(context.tenantId, jobId);
    if (job.billedUserId !== String(context.session.actorId ?? "")) throw new Error("Voice job is not visible to this user");
    const entry=this.runtimeSettings?.voiceHistory(context.tenantId,this.actor(context).id).find(row=>row.jobId===jobId);
    if(entry && ["succeeded","failed","dead-letter","cancelled"].includes(job.state)) {
      const result=record(job.result), output=record(result?.output);
      this.runtimeSettings?.recordVoice(context.tenantId,this.actor(context).id,String(entry.requestId),{...entry,state:job.state,output:String(result?.text??output?.text??(job.state==="succeeded"?"Completed":"Request did not complete")).slice(0,12000)});
    }
    return sendJson(response, 200, { schemaVersion: 1, job });
  }

  private updatePersona(response: ServerResponse, context: SessionContext, body: Record<string, unknown>) {
    if (!this.persona) throw new Error("StreamWeaver runtime is not configured");
    const current = this.persona.read(context.tenantId);
    const values: Record<string, string | number | boolean | null> = {
      personaId: identifier(body.personaId, "personaId"),
      displayName: text(body.displayName, "displayName", 120),
      aliases: text(body.aliases, "aliases", 1_000),
      ownerCanonicalUserId: String(context.session.actorId ?? ""),
      homeChannelIds: optionalText(body.homeChannelIds, 2_000),
      summonWindowMinutes: integer(body.summonWindowMinutes, 1, 120, "summonWindowMinutes"),
      instructions: text(body.instructions, "instructions", 4_000),
      memoryPolicy: body.memoryPolicy === "off" ? "off" : "conversation",
    };
    return sendJson(response, 200, this.persona.patch(context.tenantId, { schemaVersion: 1, expectedRevision: current.revision, values }));
  }

  private async updateEconomy(response: ServerResponse, context: SessionContext, body: Record<string, unknown>) {
    if (!this.economy) throw new Error("StreamWeaver runtime is not configured");
    const economy = new StreamWeaverEconomy({ tenantId: context.tenantId, store: this.economy });
    const settings = economy.configureCurrency({ currencyName: text(body.currencyName, "currencyName", 32), defaultBet: integer(body.defaultBet, 1, Number.MAX_SAFE_INTEGER, "defaultBet"), minBet: integer(body.minBet, 0, Number.MAX_SAFE_INTEGER, "minBet"), maxBet: integer(body.maxBet, 0, Number.MAX_SAFE_INTEGER, "maxBet"), jackpotPercent: integer(body.jackpotPercent, 0, 100, "jackpotPercent"), jackpotMultiplier: integer(body.jackpotMultiplier, 1, 1_000_000, "jackpotMultiplier"), winPercent: integer(body.winPercent, 0, 100, "winPercent"), spmtExchangeEnabled: false });
    await this.publishEconomyOverlay(context.tenantId,`settings:${randomUUID()}`);
    return sendJson(response, 200, settings);
  }

  private async publishEconomyOverlay(tenantId:string,key:string) {
    if(this.client&&this.economy)await this.client.publishEvent(tenantId,"streamweaver.economy.overlay.v1",{schemaVersion:1,command:"settings",currencyName:this.economy.getSettings(tenantId)?.currencyName??"Creator currency",leaderboard:this.economy.listLeaderboard(tenantId,10)},`streamweaver-economy-overlay:${key}`);
  }
  private connection(tenantId: string, provider: "twitch" | "discord", requested: unknown) {
    const options = (this.options.connections ?? []).filter((item) => item.tenantId === tenantId && item.provider === provider && item.desired);
    const request = String(requested ?? "");
    const match = request ? options.find((item) => item.connectionId === request) : options.length === 1 ? options[0] : undefined;
    if (!match) throw new Error(`Choose a connected ${provider} channel before sending`);
    return match;
  }
  private requireClient() { if (!this.client) throw new Error("StreamWeaver runtime is not configured"); return this.client; }
  private requireFlows() { if (!this.flows) throw new Error("StreamWeaver flow storage is not configured"); return this.flows; }
  private communityRuntime(){if(!this.community||!this.economy||!this.client)throw Error("Community runtime is unavailable");const active=this.operationMode==="active",grants=new SpmtStreamWeaverTwitchGrantSource(this.client,tenant=>this.runtimeSettings?.twitchBroadcaster(tenant),active),twitch=new StreamWeaverTwitchCommandAdapter(grants,this.options.fetchImpl);return new StreamWeaverCommunityRuntime(this.community,this.economy,this.client,active,active,activeRideLookup(this.community,twitch,this.client));}
  private actor(context: SessionContext) { const id=String(context.session.actorId??"");return{id,displayName:String(context.session.username??context.session.displayName??id)}; }
  private requireOwner(context: SessionContext) { if (this.role(context) !== "owner") throw new Error("Tenant owner access is required for this action"); }
  private role(context: SessionContext) { const roles = record(context.session.tenantRoles); return roles?.[context.tenantId] === "owner" ? "owner" : "member"; }
}

function serviceTokenProvider(options: StreamWeaverWebControlOptionsV1) {
  let cached: { token: string; expiresAt: number } | undefined;
  return async () => {
    if (cached && cached.expiresAt - Date.now() > 60_000) return cached.token;
    const response = await (options.fetchImpl ?? fetch)(`${options.spmtOrigin.replace(/\/$/, "")}/v1/auth/service-token`, { method: "POST", headers: { accept: "application/json", "content-type": "application/json" }, body: JSON.stringify({ serviceId: "streamweaver", credential: options.credential }), redirect: "manual", signal: AbortSignal.timeout(5_000) });
    if (!response.ok) throw new Error(`StreamWeaver authentication failed (${response.status})`);
    const value = await response.json() as { accessToken?: unknown; accessExpiresAt?: unknown };
    if (typeof value.accessToken !== "string" || typeof value.accessExpiresAt !== "string") throw new Error("StreamWeaver authentication returned an invalid token");
    cached = { token: value.accessToken, expiresAt: Date.parse(value.accessExpiresAt) }; return cached.token;
  };
}
function record(value: unknown) { return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined; }
function text(value: unknown, name: string, max: number) { const result = String(value ?? "").replace(/\0/g, "").trim(); if (!result || result.length > max) throw new Error(`${name} is required`); return result; }
function optionalText(value: unknown, max: number) { const result = String(value ?? "").replace(/\0/g, "").trim(); if (result.length > max) throw new Error("Value is too long"); return result; }
function identifier(value: unknown, name: string) { const result = String(value ?? "").trim(); if (!/^[A-Za-z0-9._:@/-]{1,200}$/.test(result)) throw new Error(`${name} is invalid`); return result; }
function integer(value: unknown, min: number, max: number, name: string) { const result = Number(value); if (!Number.isSafeInteger(result) || result < min || result > max) throw new Error(`${name} is invalid`); return result; }
function destinationValue(value: unknown): "private" | "ai" | "twitch" | "discord" { if (value !== "private" && value !== "ai" && value !== "twitch" && value !== "discord") throw new Error("Voice destination is invalid"); return value; }
function simulationProvider(value: unknown): ChatProviderV1 { const provider=String(value??"twitch");if(provider!=="twitch"&&provider!=="discord"&&provider!=="kick")throw new Error("Simulation provider is invalid");return provider; }
export function videoGenerationStatus(env: NodeJS.ProcessEnv = process.env): { configured: boolean; provider: string; message: string } {
  const configured = env.STREAMWEAVER_VIDEO_GENERATION_ENABLED === "1"
    && Boolean(env.STREAMWEAVER_SEAART_CLI_TOKEN?.trim())
    && Boolean(env.STREAMWEAVER_SEAART_MODEL_NO?.trim())
    && Boolean(env.STREAMWEAVER_SEAART_MODEL_VER_NO?.trim());
  return {
    configured,
    provider: "seaart-cli",
    message: configured
      ? "Video generation is enabled via the SeaArt image-to-video backend."
      : "Video generation is not configured: the only wired backend is SeaArt image-to-video, which spends credits, so it stays off under the strict-free rule. Upload video here or in Media Files and it plays back from your gallery. To enable generation, the owner sets STREAMWEAVER_VIDEO_GENERATION_ENABLED=1 with the SeaArt grant configured.",
  };
}
function idempotency(value: unknown, prefix: string) { const result = String(value ?? "").trim(); return result && /^[A-Za-z0-9._:@/-]{1,300}$/.test(result) ? result : `${prefix}:${Date.now()}:${Math.random().toString(36).slice(2)}`; }
function suiteActionReady(workers: ExecutionWorkerProjectionV1[], tenantId: string, capabilityId: string) { const now = Date.now(); return workers.some((worker) => worker.state === "ready" && worker.providerHealthy && worker.capabilityIds.includes(capabilityId) && Date.parse(worker.leaseExpiresAt) > now && (!worker.tenantIds?.length || worker.tenantIds.includes(tenantId))); }
function parseJsonObject(value:string){const trimmed=value.trim();try{return JSON.parse(trimmed) as unknown;}catch{}const fenced=trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i)?.[1];if(fenced)try{return JSON.parse(fenced) as unknown;}catch{}const start=trimmed.indexOf("{"),end=trimmed.lastIndexOf("}");if(start>=0&&end>start)try{return JSON.parse(trimmed.slice(start,end+1)) as unknown;}catch{}throw new Error("AI response did not contain a valid flow package JSON object");}

export function parseStreamWeaverWebConnections(source: string | undefined): StreamWeaverWebConnectionV1[] {
  if (!source) return [];
  let value: unknown; try { value = JSON.parse(source); } catch { throw new Error("CHAT_GATEWAY_CONNECTIONS must be valid JSON"); }
  if (!Array.isArray(value) || value.length > 500) throw new Error("CHAT_GATEWAY_CONNECTIONS must be an array");
  return value.map((item) => {
    const row = record(item); if (!row || row.schemaVersion !== 1 || !["twitch", "discord", "kick", "youtube"].includes(String(row.provider)) || typeof row.desired !== "boolean") throw new Error("CHAT_GATEWAY_CONNECTIONS contains an invalid connection");
    return { schemaVersion: 1, tenantId: identifier(row.tenantId, "tenantId"), provider: row.provider as ChatProviderV1, connectionId: identifier(row.connectionId, "connectionId"), channelId: identifier(row.channelId, "channelId"), providerAccountId: identifier(row.providerAccountId, "providerAccountId"), desired: row.desired };
  });
}
