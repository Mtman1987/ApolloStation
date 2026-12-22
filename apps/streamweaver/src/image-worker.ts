import { parseExecutionTargetV1 } from "@spmt/contracts";
import {validateCloudflareReference} from "./cloudflare-image-provider.js";
import {decodeBinaryImage} from "./binary-image.js";
import { assertSpmtSuiteActionJobInputV1, type ExecutionJobV1, type ExecutionTargetV1 } from "@spmt/contracts";
import { StreamWeaverGenerationStore, normalizeGenerationSettings } from "./generation-settings.js";
import { AsyncStreamWeaverGenerationStore } from "./async-generation-settings.js";
import { downloadGeneratedImage } from "./generated-media-download.js";
import type { SpmtClient } from "@spmt/sdk";
import { StreamWeaverImageGenerationService } from "./image-generation.js";

export const STREAMWEAVER_IMAGE_GENERATION_CAPABILITY = "streamweaver.image.generate.v1";
export interface StreamWeaverImageWorkerClientV1 { claimAnyExecutionJob(workerId: string, target: ExecutionTargetV1, options: { executionOwner: string; capabilityIds: string[]; leaseMs: number }): Promise<ExecutionJobV1 | null>; heartbeatExecutionJob(tenantId: string, jobId: string, workerId: string, leaseId: string, fencingEpoch: number, progress: { percent: number; message: string }, leaseMs: number): Promise<unknown>; succeedExecutionJob(tenantId: string, jobId: string, workerId: string, leaseId: string, fencingEpoch: number, result: Record<string, unknown>): Promise<unknown>; failExecutionJob(tenantId: string, jobId: string, workerId: string, leaseId: string, fencingEpoch: number, code: string, message: string, retryable: boolean): Promise<unknown>; reportExecutionWorker(input:Record<string,unknown>):Promise<unknown>; getMediaAsset?:SpmtClient["getMediaAsset"];readMediaAsset?:SpmtClient["readMediaAsset"];uploadMediaAsset?:SpmtClient["uploadMediaAsset"];publishMediaAsset?:SpmtClient["publishMediaAsset"]; }
export class StreamWeaverImageWorker {
  private completedJobs=0;private failedJobs=0;private readonly startedAt=new Date().toISOString();private lastReportAt=0;private lastCatalogAt=0;
  constructor(private readonly client: StreamWeaverImageWorkerClientV1, private readonly service: StreamWeaverImageGenerationService, private readonly options: { workerId: string; modelNo: string; modelVerNo: string; executionTarget?: ExecutionTargetV1; tenantIds?:string[];settings?:StreamWeaverGenerationStore|AsyncStreamWeaverGenerationStore;fetchImpl?:typeof fetch }) {}
  async runOnce() { if(this.options.settings&&typeof this.service.catalog==="function"&&Date.now()-this.lastCatalogAt>=3600000){this.lastCatalogAt=Date.now();const models=await this.service.catalog();if(models.length)await this.options.settings.saveCatalog(models);}if(Date.now()-this.lastReportAt>=15_000)await this.report();const job = await this.client.claimAnyExecutionJob(this.options.workerId, this.options.executionTarget ?? parseExecutionTargetV1(process.env.STELLAR_EXECUTION_TARGET), { executionOwner: "streamweaver", capabilityIds: [STREAMWEAVER_IMAGE_GENERATION_CAPABILITY], leaseMs: 15 * 60_000 }); if (!job) return undefined; await this.execute(job); return job.id; }
  async run(signal: AbortSignal, pollMs = 1_000) { while (!signal.aborted) { if (!await this.runOnce()) await wait(pollMs, signal); } }
  addTenant(tenantId:string){if(this.options.tenantIds&&!this.options.tenantIds.includes(tenantId))this.options.tenantIds.push(tenantId);}
  report(){this.lastReportAt=Date.now();return this.client.reportExecutionWorker({executionOwner:"streamweaver",workerId:this.options.workerId,executionTarget:this.options.executionTarget ?? parseExecutionTargetV1(process.env.STELLAR_EXECUTION_TARGET),state:"ready",capabilityIds:[STREAMWEAVER_IMAGE_GENERATION_CAPABILITY],...(this.options.tenantIds?{tenantIds:this.options.tenantIds}:{}),providerHealthy:true,startedAt:this.startedAt,leaseMs:30_000,metrics:{completedJobs:this.completedJobs,failedJobs:this.failedJobs,inputUnits:0,outputUnits:0}});}
  private async execute(job: ExecutionJobV1) {
    if (!job.leaseId) throw new Error("Claimed StreamWeaver image job has no lease");
    const lease = [job.tenantId, job.id, this.options.workerId, job.leaseId, job.fencingEpoch] as const;
    try {
      if(job.input.simulation===true||typeof job.input.simulationRoomId==="string")throw new Error("External images are disabled for simulation jobs");
      if (job.capabilityId !== STREAMWEAVER_IMAGE_GENERATION_CAPABILITY) throw new Error("StreamWeaver image job capability mismatch");
      let prompt=String(job.input.prompt??"").trim(),count=1,actorRole="guest";
      if(job.input.kind==="spmt.suite-action.v1"||job.input.action){const suite=assertSpmtSuiteActionJobInputV1(job.input);if(suite.action!=="sw.image.generate"||suite.source.simulation)throw new Error("StreamWeaver image action mismatch");actorRole=suite.actor.role;prompt=suite.args.prompt??"";count=Math.max(1,Math.min(4,Math.trunc(Number(suite.args.count)||1)));}
      const publicSettings=this.options.settings?await this.options.settings.read(job.tenantId):undefined;
      if(job.input.mediaVisibility!=="private"){const access=publicSettings?.publicAccess??"everyone";if(access==="off"||(access==="mods"&&!["owner","admin","moderator"].includes(actorRole)))throw new Error("The streamer has restricted public image generation");}
      const scope=job.input.mediaVisibility==="private"?`private:${job.billedUserId}`:"public",scopedSettings=this.options.settings?await this.options.settings.read(job.tenantId,scope):undefined,settings=normalizeGenerationSettings({contentModeration:scope==="public",...(scopedSettings??{}),...(job.input.generationSettings&&typeof job.input.generationSettings==="object"?job.input.generationSettings:{})});
      const contentModeration=scope==="public"?(publicSettings?.contentModeration??true):settings.contentModeration===true;
      await this.client.heartbeatExecutionJob(...lease, { percent: 10, message: job.input.kind==="video" ? "Generating video with the configured provider" : "Generating image with the configured provider chain" }, 15 * 60_000);
      if(job.input.kind==="video"){
        // SeaArt image-to-video (orphaned backend, now reachable from the
        // Image & Video Studio). Only runs when the web layer created the
        // job, which requires the owner's explicit enable flag — SeaArt
        // spends credits and is not part of the strict-free chain.
        if(job.input.mediaVisibility!=="private")throw new Error("Video generation is private-only");
        const firstFrame=String(job.input.firstFrame??"").trim();
        if(!firstFrame.startsWith("https://"))throw new Error("Video generation requires a public https first-frame URL");
        const video=await this.service.video({prompt,firstFrame,modelNo:settings.modelNo||String(job.input.model||this.options.modelNo),modelVerNo:settings.modelVerNo||String(job.input.modelVerNo||this.options.modelVerNo),duration:Math.max(1,Math.min(10,Math.trunc(Number(job.input.duration)||5))),enhancePrompt:false});
        if(!this.client.uploadMediaAsset)throw new Error("Generated video storage is unavailable");
        const mediaAssetIds:string[]=[];
        for(const [index,url] of video.resourceUrls.entries()){
          const downloaded=await downloadGeneratedVideo(url,this.options.fetchImpl);
          const asset=await this.client.uploadMediaAsset(job.tenantId,{name:`Generated video ${index+1}`,contentType:downloaded.contentType,purpose:"video"},downloaded.bytes,`video:${job.id}:${index}`,{jobId:job.id,leaseId:job.leaseId,fencingEpoch:job.fencingEpoch});
          mediaAssetIds.push(asset.id);
        }
        await this.client.succeedExecutionJob(...lease,{schemaVersion:1,kind:"video",provider:video.provider,prompt:video.prompt,attemptedProviders:video.attemptedProviders,mediaAssetIds,text:`Saved ${mediaAssetIds.length} private video${mediaAssetIds.length===1?"":"s"} to Media Files.`});
        this.completedJobs+=1;return;
      }
      let media=this.options.settings?await this.options.settings.generated<Awaited<ReturnType<StreamWeaverImageGenerationService["image"]>>>(job.tenantId,job.id):undefined;
      if(!media){
        const ids=job.input.mediaAssetIds??[];
        if(!Array.isArray(ids)||ids.length>4||ids.some(id=>typeof id!=="string"||!/^\w[\w-]{1,100}$/.test(id)))throw Error("Invalid reference image selection");
        const referenceImages:import("./binary-image.js").StreamWeaverBinaryImage[]=[];
        if(ids.length&&(settings.provider!=="cloudflare"||!settings.cloudflareModel?.includes("/flux-2-klein-")))throw Error("Choose Cloudflare Klein before attaching reference images");
        for(const id of ids){
          if(!this.client.getMediaAsset||!this.client.readMediaAsset)throw Error("Reference image storage is unavailable");
          const jobContext={jobId:job.id,leaseId:job.leaseId,fencingEpoch:job.fencingEpoch},asset=await this.client.getMediaAsset(job.tenantId,id,jobContext);
          if(asset.tenantId!==job.tenantId||asset.ownerUserId!==job.billedUserId||asset.contentType!=="image/png")throw Error("Reference image ownership or format mismatch");
          const bytes=await this.client.readMediaAsset(job.tenantId,id,jobContext),image={contentType:asset.contentType,base64:Buffer.from(bytes).toString("base64")};validateCloudflareReference(image);referenceImages.push(image);
        }
        media=await this.service.image({referenceImages, surface:scope==="public"?"public":"private",prompt, modelNo:settings.modelNo||String(job.input.model||this.options.modelNo),modelVerNo:settings.modelVerNo||String(job.input.modelVerNo||this.options.modelVerNo),count:job.input.generationSettings?settings.count:count,seed:settings.seed,resolution:settings.resolution,provider:settings.provider,contentModeration,...(settings.edenModel?{edenModel:settings.edenModel}:{}),...(settings.cloudflareModel?{cloudflareModel:settings.cloudflareModel}:{}),...(settings.pollinationsModel?{pollinationsModel:settings.pollinationsModel}:{}),providerParams:settings.providerParams,enhancePrompt:settings.enhance,tenantId:job.tenantId,userId:job.billedUserId,requestId:job.id,promptTemplate:settings.promptTemplate });await this.options.settings?.saveGenerated(job.tenantId,job.id,media);}else if(contentModeration)await this.service.moderatePrompt(media.prompt);
      if(media.binaryImages?.length){
        if(!this.client.uploadMediaAsset)throw Error("Generated image storage is unavailable");
        const publicOutput=job.input.mediaVisibility!=="private";
        if(publicOutput&&(job.input.mediaVisibility!=="public"||!this.client.publishMediaAsset))throw Error("This image job has no explicit public media permission");
        const mediaAssetIds:string[]=[],resourceUrls:string[]=[],jobContext={jobId:job.id,leaseId:job.leaseId,fencingEpoch:job.fencingEpoch};
        for(const [index,binary] of media.binaryImages.entries()){
          const image=decodeBinaryImage(binary),asset=await this.client.uploadMediaAsset(job.tenantId,{name:`Generated image ${index+1}`,contentType:image.contentType,purpose:"image",...(publicOutput?{expiresInSeconds:7*86400}:{})},image.bytes,`image:${job.id}:${index}`,jobContext);mediaAssetIds.push(asset.id);
          if(publicOutput){const published=await this.client.publishMediaAsset!(job.tenantId,asset.id,jobContext);if(!published.publicUrl)throw Error("Public image publication is unavailable");resourceUrls.push(published.publicUrl);}
        }
        await this.client.succeedExecutionJob(...lease,{schemaVersion:1,kind:"image",provider:media.provider,prompt:media.prompt,attemptedProviders:media.attemptedProviders,mediaAssetIds,...(publicOutput?{text:`Generated images: ${resourceUrls.join(" ")}`,resourceUrl:resourceUrls[0],resourceUrls}:{text:`Saved ${mediaAssetIds.length} private images to Media Files.`})});this.completedJobs++;return;
      }
      const mediaAssetIds:string[]=[];
      if(job.input.mediaVisibility==="private") {
        if(!this.client.uploadMediaAsset)throw new Error("Private image storage is unavailable");
        for(const [index,url] of media.resourceUrls.entries()) {
          const image=await downloadGeneratedImage(url,this.options.fetchImpl);
          const asset=await this.client.uploadMediaAsset(job.tenantId,{name:`Generated image ${index+1}`,contentType:image.contentType,purpose:"image"},image.bytes,`image:${job.id}:${index}`,{jobId:job.id,leaseId:job.leaseId,fencingEpoch:job.fencingEpoch});mediaAssetIds.push(asset.id);
        }
        await this.client.succeedExecutionJob(...lease,{schemaVersion:1,text:`Saved ${mediaAssetIds.length} private images to Media Files.`,kind:"image",provider:media.provider,prompt:media.prompt,attemptedProviders:media.attemptedProviders,mediaAssetIds});
      }else await this.client.succeedExecutionJob(...lease, { schemaVersion: 1,text:`${media.resourceUrls.length===1?"Generated image":"Generated images"}: ${media.resourceUrls.join(" ")}`, ...media });
      this.completedJobs+=1;
    }catch(error){this.failedJobs+=1;const message=safe(error);await this.client.failExecutionJob(...lease,/unavailable|timeout|temporar|polling/i.test(message)?"image-provider-unavailable":"image-generation-invalid",message,/unavailable|timeout|temporar|polling/i.test(message));}
  }
}
async function downloadGeneratedVideo(value:string,fetchImpl:typeof fetch=fetch){
  const url=new URL(value),allowed=["seaart.ai","seaart.me","seaart.io","seaart.tv"];
  if(url.protocol!=="https:"||url.username||url.password||(url.port&&url.port!=="443")||!allowed.some(h=>url.hostname===h||url.hostname.endsWith('.'+h)))throw new Error("Generated video uses an unapproved media host");
  const response=await fetchImpl(url,{redirect:"error",signal:AbortSignal.timeout(120000)}),contentType=(response.headers.get("content-type")??"").split(';')[0]!;
  if(!response.ok||!["video/mp4","video/webm","image/gif"].includes(contentType))throw new Error("Provider did not return a supported video");
  const chunks:Uint8Array[]=[];let length=0;const reader=response.body?.getReader();if(!reader)throw new Error("Generated video was empty");
  try{while(true){const r=await reader.read();if(r.done)break;length+=r.value.length;if(length>50*1024*1024)throw new Error("Generated video exceeded 50 MiB");chunks.push(r.value);}}finally{await reader.cancel();}
  if(length<100)throw new Error("Generated video was empty");return {bytes:Buffer.concat(chunks),contentType};
}
function safe(error: unknown) { return (error instanceof Error ? error.message : String(error)).replace(/(?:token|secret|authorization|password)\s*[:=]?\s*\S+/gi, "$1=[redacted]").replace(/[\r\n]+/g, " ").slice(0, 900); }
function wait(ms: number, signal: AbortSignal) { return new Promise<void>((resolve) => { if (signal.aborted) return resolve(); const timer = setTimeout(resolve, ms); signal.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true }); }); }
