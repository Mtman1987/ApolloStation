import { DatabaseSync } from "node:sqlite";
import {normalizeAssistantResearchOptions,type AssistantResearchOptionsV1} from "@spmt/contracts";
import type { StreamWeaverTenantLinksV1 } from "./donor-command-services.js";

export const STREAMWEAVER_LINK_KEYS = ["discord","hover","instagram","merch","tiktok","twitter","webpage","youtube"] as const;
// The Twitch broadcaster selection's durable twin (MT's change-back
// ruling, 2026-12-29): the local streamweaver_twitch_settings row is
// the synchronous working copy, but its home is the durable store —
// the selection used to live only in Node 2's runtime-database
// snapshot chain, and a restart restoring an older snapshot rolled it
// back twice in one evening (19:37Z, 20:43Z). Writes go to the durable
// record first, then the local row; the boot restore merges by the
// record's stamp, so a snapshot can never resurrect a superseded
// selection. The seam is optional: without it the store is exactly the
// local table it has always been.
export interface StreamWeaverTwitchSelectionDurable {
  readSelection(tenantId: string): Promise<{ broadcasterId: string; updatedAt: string } | undefined>;
  writeSelection(record: { tenantId: string; broadcasterId: string; updatedAt: string }): Promise<void>;
}
/** Public creator links only; provider identities and credentials stay in Account. */
export class StreamWeaverRuntimeSettingsStore {
  private readonly db: DatabaseSync;
  private readonly durableSelection: StreamWeaverTwitchSelectionDurable | undefined;
  private selectionRestoreStarted = false;
  constructor(path: string, durableSelection?: StreamWeaverTwitchSelectionDurable) {
    this.durableSelection = durableSelection;
    this.db = new DatabaseSync(path,{timeout:5000});
    this.db.exec("PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS streamweaver_creator_links(tenant_id TEXT PRIMARY KEY, body TEXT NOT NULL) STRICT;");
    this.db.exec("CREATE TABLE IF NOT EXISTS streamweaver_research(tenant_id TEXT PRIMARY KEY,body TEXT NOT NULL) STRICT;");
    this.db.exec("CREATE TABLE IF NOT EXISTS streamweaver_appearance(tenant_id TEXT PRIMARY KEY,body TEXT NOT NULL) STRICT;");
    this.db.exec("CREATE TABLE IF NOT EXISTS streamweaver_twitch_settings(tenant_id TEXT PRIMARY KEY,broadcaster_id TEXT NOT NULL) STRICT;");
    this.db.exec("CREATE TABLE IF NOT EXISTS streamweaver_twitch_settings_meta(tenant_id TEXT PRIMARY KEY,updated_at TEXT NOT NULL) STRICT;");
    this.db.exec("CREATE TABLE IF NOT EXISTS streamweaver_voice_history(tenant_id TEXT NOT NULL,user_id TEXT NOT NULL,request_id TEXT NOT NULL,body TEXT NOT NULL,PRIMARY KEY(tenant_id,user_id,request_id)) STRICT;");
  }
  research(tenantId:string):AssistantResearchOptionsV1 {const row=this.db.prepare("SELECT body FROM streamweaver_research WHERE tenant_id=?").get(tenantId) as {body:string}|undefined;return normalizeAssistantResearchOptions(row?JSON.parse(row.body):{});}
  saveResearch(tenantId:string,value:unknown){const settings=normalizeAssistantResearchOptions(value);this.db.prepare("INSERT OR REPLACE INTO streamweaver_research VALUES(?,?)").run(tenantId,JSON.stringify(settings));return settings;}
  close() { this.db.close(); }
  appearance(tenantId:string):{avatarUrl:string;talkingUrl:string;modelUrl:string;modelAssetId:string;audio2FaceUrl:string;morphIntensity:number} {const row=this.db.prepare("SELECT body FROM streamweaver_appearance WHERE tenant_id=?").get(tenantId) as {body:string}|undefined;return{avatarUrl:"",talkingUrl:"",modelUrl:"",modelAssetId:"",audio2FaceUrl:"",morphIntensity:1,...(row?JSON.parse(row.body):{})};}
  saveAppearance(tenantId:string,value:Record<string,unknown>) {const prior=this.appearance(tenantId),result={...prior};for(const key of ["avatarUrl","talkingUrl","modelUrl"] as const){if(!(key in value))continue;const text=String(value[key]??"").trim();result[key]="";if(!text)continue;const url=new URL(text);if(url.protocol!=="https:"||url.username||url.password||text.length>2000)throw new Error("Avatar assets must use public HTTPS URLs");result[key]=url.href;}if("modelAssetId" in value){const id=String(value.modelAssetId??"").trim();if(id&&!/^[a-f0-9-]{36}$/.test(id))throw Error("Avatar model asset id is invalid");result.modelAssetId=id;}if("audio2FaceUrl" in value){const text=String(value.audio2FaceUrl??"").trim();result.audio2FaceUrl="";if(text){const url=new URL(text);if(!["ws:","wss:"].includes(url.protocol)||url.username||url.password||text.length>2000)throw Error("Audio2Face bridge must be a credential-free WebSocket URL");result.audio2FaceUrl=url.href;}}if("morphIntensity" in value){const intensity=Number(value.morphIntensity);if(!Number.isFinite(intensity)||intensity<0||intensity>2)throw Error("Avatar morph intensity must be between 0 and 2");result.morphIntensity=intensity;}this.db.prepare("INSERT OR REPLACE INTO streamweaver_appearance VALUES(?,?)").run(tenantId,JSON.stringify(result));return result;}
  twitchBroadcaster(tenantId:string){const row=this.db.prepare("SELECT broadcaster_id FROM streamweaver_twitch_settings WHERE tenant_id=?").get(tenantId) as {broadcaster_id:string}|undefined;return row?.broadcaster_id;}
  setTwitchBroadcaster(tenantId:string,broadcasterId:string){if(broadcasterId&&!/^[0-9]{1,30}$/.test(broadcasterId))throw new Error("Choose a linked Twitch broadcaster");const updatedAt=new Date().toISOString();this.writeLocalTwitchSelection(tenantId,broadcasterId,updatedAt);void this.durableSelection?.writeSelection({tenantId,broadcasterId,updatedAt}).catch((error:unknown)=>console.warn("[streamweaver] twitch selection durable write failed; the local row stands and the next boot restore reconciles:",error instanceof Error?error.message:"unknown error"));return {broadcasterId};}
  private writeLocalTwitchSelection(tenantId:string,broadcasterId:string,updatedAt:string){this.db.prepare("INSERT OR REPLACE INTO streamweaver_twitch_settings VALUES(?,?)").run(tenantId,broadcasterId);this.db.prepare("INSERT OR REPLACE INTO streamweaver_twitch_settings_meta VALUES(?,?)").run(tenantId,updatedAt);}
  /** Boot restore for the selection, called by the web-controls
   * composition before it serves: the durable record wins when it is
   * newer than the local row's stamp; a local row the durable store
   * has never seen is adopted upward instead of being lost. Degrades
   * to a named warning — a durable outage must not block the surface. */
  async restoreTwitchBroadcaster(tenantId:string):Promise<void>{if(!this.durableSelection||!tenantId)return;try{const durable=await this.durableSelection.readSelection(tenantId);const localRow=this.db.prepare("SELECT broadcaster_id FROM streamweaver_twitch_settings WHERE tenant_id=?").get(tenantId) as {broadcaster_id:string}|undefined;const localMeta=this.db.prepare("SELECT updated_at FROM streamweaver_twitch_settings_meta WHERE tenant_id=?").get(tenantId) as {updated_at:string}|undefined;if(durable){if(!localMeta||durable.updatedAt>localMeta.updated_at)this.writeLocalTwitchSelection(tenantId,durable.broadcasterId,durable.updatedAt);else if(localRow&&localMeta&&localMeta.updated_at>durable.updatedAt)await this.durableSelection.writeSelection({tenantId,broadcasterId:localRow.broadcaster_id,updatedAt:localMeta.updated_at});}else if(localRow){const updatedAt=localMeta?.updated_at??new Date().toISOString();if(!localMeta)this.db.prepare("INSERT OR REPLACE INTO streamweaver_twitch_settings_meta VALUES(?,?)").run(tenantId,updatedAt);await this.durableSelection.writeSelection({tenantId,broadcasterId:localRow.broadcaster_id,updatedAt});}}catch(error){console.warn("[streamweaver] twitch selection durable restore failed; the local row stands:",error instanceof Error?error.message:"unknown error");}}
  /** Kicks the boot restore once for a tenant whose selection is read
   * on a synchronous road (the provider runtime's grant source): the
   * restore lands within the first reads and every later read sees the
   * merged row. The web-controls composition restores deterministically
   * at boot; this covers compositions that only read. */
  ensureTwitchSelectionRestore(tenantId:string):void{if(!this.durableSelection||this.selectionRestoreStarted||!tenantId)return;this.selectionRestoreStarted=true;void this.restoreTwitchBroadcaster(tenantId);}
  voiceHistory(tenantId:string,userId:string) {
    return (this.db.prepare("SELECT body FROM streamweaver_voice_history WHERE tenant_id=? AND user_id=? ORDER BY rowid DESC LIMIT 50").all(tenantId,userId) as Array<{body:string}>).map(row=>JSON.parse(row.body) as Record<string,unknown>);
  }
  recordVoice(tenantId:string,userId:string,requestId:string,body:Record<string,unknown>) {
    this.db.prepare("INSERT INTO streamweaver_voice_history VALUES(?,?,?,?) ON CONFLICT(tenant_id,user_id,request_id) DO UPDATE SET body=excluded.body").run(tenantId,userId,requestId,JSON.stringify(body));
    this.db.prepare("DELETE FROM streamweaver_voice_history WHERE tenant_id=? AND user_id=? AND request_id NOT IN (SELECT request_id FROM streamweaver_voice_history WHERE tenant_id=? AND user_id=? ORDER BY rowid DESC LIMIT 50)").run(tenantId,userId,tenantId,userId);
  }
  clearVoice(tenantId:string,userId:string) { this.db.prepare("DELETE FROM streamweaver_voice_history WHERE tenant_id=? AND user_id=?").run(tenantId,userId); }
  getLinks(tenantId: string): StreamWeaverTenantLinksV1 {
    const row = this.db.prepare("SELECT body FROM streamweaver_creator_links WHERE tenant_id=?").get(tenantId) as {body:string}|undefined;
    return row ? JSON.parse(row.body) as StreamWeaverTenantLinksV1 : {};
  }
  saveLinks(tenantId: string, values: Record<string,unknown>) {
    const links: StreamWeaverTenantLinksV1 = {};
    for (const key of STREAMWEAVER_LINK_KEYS) {
      const value = String(values[key] ?? "").trim(); if(!value)continue;
      const url = new URL(value);
      if(url.protocol!=="https:"||url.username||url.password||value.length>2000)throw new Error(`${key} must be a public HTTPS link`);
      links[key]=url.href;
    }
    this.db.prepare("INSERT OR REPLACE INTO streamweaver_creator_links VALUES(?,?)").run(tenantId,JSON.stringify(links));
    return links;
  }
}
