import { SpmtApiError, type SpmtClient } from "@spmt/sdk";
import type { StreamWeaverTwitchGrantSourceV1, StreamWeaverTwitchGrantResultV1 } from "./twitch-command-adapter.js";

/** OAuth scopes belong to the shared grant authority. This map never supplies refresh tokens. */
export const STREAMWEAVER_TWITCH_COMMAND_SCOPES:Readonly<Record<string,readonly string[]>>=Object.freeze({
  "events:read":[],"events:rewards":["channel:manage:redemptions"],"events:follow":["moderator:read:followers"],"events:subscriptions":["channel:read:subscriptions"],"events:cheer":["bits:read"],"rewards:manage":["channel:manage:redemptions"],"chatters:read":["moderator:read:chatters"],"clips:read":[],"rewards:read":["channel:read:redemptions"],
  // The kill switch's listener (MT's settled design, 2026-12-29):
  // an EventSub channel.chat.message subscription is created with a
  // user token carrying user:read:chat and nothing else — the listener
  // is receive-only by design and holds no write scope. Registering
  // the capability here also puts user:read:chat into the broadcaster's
  // single authorization below, per MT's one-authorize ruling.
  "chat:listen":["user:read:chat"],
  "clips:write":["clips:edit"],"followers:read":["moderator:read:followers"],"streams:read":[],
  "channel:manage":["channel:manage:broadcast"],"ads:manage":["channel:manage:ads","channel:read:ads"],"shoutouts:manage":["moderator:manage:shoutouts"],"users:read":[],"moderation:manage":["moderator:manage:banned_users"],"chat-messages:manage":["moderator:manage:chat_messages"],"chat-settings:manage":["moderator:manage:chat_settings"],"raids:manage":["channel:manage:raids"],"polls:manage":["channel:manage:polls"],
});
/** The full scope set the broadcaster's single authorization asks for
 * up front: the union of every command capability's scopes. MT's
 * ruling, 2026-12-29 00:54 CST: linking the broadcaster is the one
 * authorization and it carries everything — there is no second
 * permissions step. Every name in this set is verified against the
 * scopes Twitch actually issues (audit filed in SLICE-21, 2026-12-29,
 * and enforced by tests/streamweaver-twitch-grants.test.mjs): a name
 * Twitch does not issue fails the ENTIRE authorization at
 * id.twitch.tv, which is how the invented "moderation:ban" — removed
 * from the moderation:manage entry above, where the real scope
 * moderator:manage:banned_users already stood — killed the old
 * permissions step on 2026-12-29. */
export const STREAMWEAVER_TWITCH_BROADCASTER_SCOPES:readonly string[]=Object.freeze([...new Set(Object.values(STREAMWEAVER_TWITCH_COMMAND_SCOPES).flat())]);
export class SpmtStreamWeaverTwitchGrantSource implements StreamWeaverTwitchGrantSourceV1 {
  constructor(private readonly broker:Pick<SpmtClient,"issueProviderGrant">,private readonly broadcaster:(tenantId:string)=>string|undefined,private readonly allowWrites:boolean){}
  async getGrant(input:{tenantId:string;capability:string}):Promise<StreamWeaverTwitchGrantResultV1>{
    const scopes=Object.hasOwn(STREAMWEAVER_TWITCH_COMMAND_SCOPES,input.capability)?STREAMWEAVER_TWITCH_COMMAND_SCOPES[input.capability]:undefined;
    if(!scopes)return {status:"unavailable",reason:"This Twitch command capability is not registered."};
    if(!this.allowWrites&&["clips:write","channel:manage","shoutouts:manage","rewards:manage","moderation:manage","polls:manage","raids:manage","chat-settings:manage","chat-messages:manage","ads:manage"].includes(input.capability))return {status:"unavailable",reason:"This environment captures provider output and does not allow live Twitch changes."};
    const broadcasterId=this.broadcaster(input.tenantId);
    if(!broadcasterId)return {status:"unavailable",reason:"Choose your linked Twitch broadcaster in StreamWeaver Integrations."};
    try{
      const grant=await this.broker.issueProviderGrant(input.tenantId,"twitch",broadcasterId,input.capability,[...scopes],300);
      const clientId=grant.credential.metadata.clientId??grant.credential.metadata.client_id;
      if(!clientId)return {status:"unavailable",reason:"The shared Twitch grant is missing its client identity."};
      return {status:"ready",clientId,accessToken:grant.credential.accessToken,broadcasterId,moderatorId:broadcasterId,expiresAt:grant.expiresAt};
    }catch(error){
      if(error instanceof SpmtApiError&&error.status===403)return {status:"reauthorization-required",reason:`Authorize ${input.capability} for this broadcaster through SPMT Account.`};
      if(error instanceof SpmtApiError&&error.status===503)return {status:"unavailable",reason:"SPMT could not issue a current Twitch grant."};
      throw error;
    }
  }
}
