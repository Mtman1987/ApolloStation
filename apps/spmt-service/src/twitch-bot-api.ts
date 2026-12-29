import {STREAMWEAVER_TWITCH_COMMAND_SCOPES,STREAMWEAVER_TWITCH_BROADCASTER_SCOPES} from "@spmt/streamweaver";
import {DatabaseSync} from 'node:sqlite';
import {createHash,randomBytes} from 'node:crypto';
import type {IncomingMessage,ServerResponse} from 'node:http';
import {AuthDeniedError,type AuthService} from '@spmt/auth-core';
import type {AuthorityService} from '@spmt/authority-core';
import type {ControlService} from '@spmt/control-core';
import {storePinnedProviderAuthorization,theCountTwitchPolicy,type SqliteProviderCredentialAuthority,type ProviderCredentialV1} from '@spmt/provider-grants-core';

const ROOT='/v1/identity/twitch-bots';
// The bot authorize's scope set is the API set, per MT's transport
// ruling (main chat, 2026-12-29 05:53 CST: "No IRC — do Twitch API").
// The bot speaks through Twitch's Send Chat Message endpoint, whose
// documented requirement on the sender's own user token is
// user:write:chat; user:bot is the documented companion scope for
// the bot's identity in that endpoint's family, and user:read:chat
// is the read half of the same documented chat family. The IRC pair
// this replaces (chat:read / chat:edit) belonged to the retired IRC
// transport. channel:bot is deliberately NOT here: it is a
// broadcaster-side grant (the broadcaster authorizing the app to act
// through a bot, for the app-token road) — this build sends on the
// bot's own user token, where it does not apply.
// The scopes the bot authorize carries, settled by reading MT's
// donor code end to end (2026-12-29; his 05:58 CST direction: the
// code is the spec). The donor's in-chat bot is a SPLIT: it
// connects over IRC and speaks IRC in normal chat, and speaks
// through Send Chat Message only when the channel is in a shared
// session (with for_source_only: true). Both roads truly exist in
// his code, so the authorize carries their union: chat:read +
// chat:edit for the IRC road; user:write:chat for her user-token
// API send; user:bot, named in the donor's own permission-failure
// detector for the app-token road that speaks as her; and
// user:read:chat, the read half of the API chat family.
// channel:bot is deliberately NOT here: it is a broadcaster-side
// grant (the broadcaster authorizing the app to act through a
// bot), consumed by the app-token road — it is not a scope the bot
// itself holds.
export const SCOPES=['chat:read','chat:edit','user:read:chat','user:write:chat','user:bot'];
// The canonical Twitch OAuth scope list (Twitch's documented scopes),
// served to the OAuth Console so its SCOPES split list can offer every
// scope as a checkbox beside the per-program presets. A start may only
// choose scopes from this list.
export const TWITCH_OAUTH_SCOPES:readonly string[]=['analytics:read:extensions','analytics:read:games','bits:read','channel:bot','channel:edit:commercial','channel:manage:ads','channel:manage:broadcast','channel:manage:charity','channel:manage:extensions','channel:manage:guest_star','channel:manage:moderators','channel:manage:polls','channel:manage:predictions','channel:manage:raids','channel:manage:redemptions','channel:manage:schedule','channel:manage:videos','channel:manage:vips','channel:moderate','channel:read:ads','channel:read:charity','channel:read:editors','channel:read:goals','channel:read:guest_star','channel:read:hype_train','channel:read:polls','channel:read:predictions','channel:read:redemptions','channel:read:stream_key','channel:read:subscriptions','channel:read:vips','chat:edit','chat:read','clips:edit','moderation:read','moderator:manage:announcements','moderator:manage:automod','moderator:manage:automod_settings','moderator:manage:banned_users','moderator:manage:blocked_terms','moderator:manage:chat_messages','moderator:manage:chat_settings','moderator:manage:shield_mode','moderator:manage:shoutouts','moderator:manage:unban_requests','moderator:manage:warnings','moderator:read:automod_settings','moderator:read:blocked_terms','moderator:read:chat_settings','moderator:read:chatters','moderator:read:followers','moderator:read:guest_star','moderator:read:moderators','moderator:read:shield_mode','moderator:read:shoutouts','moderator:read:suspicious_users','moderator:read:unban_requests','moderator:read:vips','moderator:read:warnings','user:bot','user:edit','user:edit:broadcast','user:manage:blocked_users','user:manage:chat_color','user:manage:emotes','user:manage:whispers','user:read:blocked_users','user:read:broadcast','user:read:chat','user:read:email','user:read:emotes','user:read:follows','user:read:moderated_channels','user:read:subscriptions','user:read:whispers','user:write:chat','whispers:edit','whispers:read'];
const SHARED_CALLBACK='/v1/onboarding/twitch/callback';
const BROADCASTER_SCOPES:string[]=[...STREAMWEAVER_TWITCH_BROADCASTER_SCOPES];
const hash=(s:string)=>createHash('sha256').update(s).digest('hex');
export interface TwitchBotRole {roleId:string;tenantId:string;ownerUserId:string;providerUserId:string;login:string;}
export function parseTwitchBotRoles(raw:string|undefined):TwitchBotRole[]{
 const value:unknown=raw?JSON.parse(raw):[];
 if(!Array.isArray(value)||value.length>20)throw Error('SPMT_TWITCH_BOT_ROLES must be an array of at most 20 pinned roles');
 const seen=new Set<string>();
 return value.map(v=>{if(!v||typeof v!=='object')throw Error('Invalid Twitch bot role');const r=v as TwitchBotRole;
  for(const key of ['roleId','tenantId','ownerUserId','providerUserId','login'] as const)if(typeof r[key]!=='string'||!r[key]||r[key].length>200||!/^[A-Za-z0-9._:@/-]+$/.test(r[key]))throw Error('Invalid Twitch bot role '+key);
  if(!/^\d+$/.test(r.providerUserId)||!/^\w{1,25}$/.test(r.login)||['bot','broadcaster'].includes(r.roleId)||seen.has(r.roleId)||seen.has(r.providerUserId)||seen.has(r.login.toLowerCase()))throw Error('Duplicate or invalid pinned Twitch bot');
  if(r.roleId==='the-count'&&r.login.toLowerCase()!=='thecountspmt')throw Error('The Count must use TheCountSPMT');
  seen.add(r.roleId);seen.add(r.providerUserId);seen.add(r.login.toLowerCase());return {...r,login:r.login.toLowerCase()};});
}
export interface TwitchBotSeatRole {roleId:string;tenantId:string;}
// Built-in fleet seats (MT, 2026-12-29): a seat is a named row in the
// owner's fleet surface served by the SAME blank bot authorize as the
// generic bot role — no pinned identity, no per-seat flow; the account
// is whoever the owner signs in on Twitch's own page, and the stored
// connection record is the seat's only state. The HearMeOut bot seat
// lives on MT's fleet tenant; his one authorize lands it.
export const TWITCH_BOT_SEAT_ROLES:TwitchBotSeatRole[]=[{roleId:'hearmeout-bot',tenantId:'spacemountainlive'}];
// One row of the OAuth Console's PROGRAMS dropdown: a shipyard catalog
// app joined with its Twitch declaration. presetScopes is the program's
// CURRENT preset — the scopes its authorize asks for by default, and
// the set a stored credential's granted scopes are compared against
// for the console's green/red coverage status (the client computes
// coverage from the fleet response's programs + per-connection scopes).
export interface TwitchConsoleProgram {id:string; label:string; roleId:string; presetScopes:readonly string[]; needsBot:boolean; broadcasterPresetScopes?:readonly string[]}
// Build the console program list from the first-party shipyard catalog
// registrations (app id + manifest name), joined with each app's Twitch
// declaration. StreamWeaver authorizes through the generic bot role and
// also declares the broadcaster preset its account link carries;
// HearMeOut authorizes through its own bot seat role; every other
// catalog app declares no Twitch bot need yet, so its role is its own
// app id with an empty preset.
const TWITCH_CONSOLE_PROGRAM_ORDER=['streamweaver','hearmeout','nebula-arcade','discord-stream-hub','stellar-core','companion','mountainview'] as const;
export function buildTwitchConsolePrograms(catalog:readonly {appId:string;name:string}[]):TwitchConsoleProgram[]{
 const byId=new Map(catalog.map(app=>[app.appId,app]));const out:TwitchConsoleProgram[]=[];
 for(const appId of TWITCH_CONSOLE_PROGRAM_ORDER){const app=byId.get(appId);if(!app)continue;
  if(app.appId==='streamweaver')out.push({id:app.appId,label:app.name,roleId:'bot',presetScopes:SCOPES,needsBot:true,broadcasterPresetScopes:STREAMWEAVER_TWITCH_BROADCASTER_SCOPES});
  else if(app.appId==='hearmeout')out.push({id:app.appId,label:app.name,roleId:'hearmeout-bot',presetScopes:SCOPES,needsBot:true});
  else out.push({id:app.appId,label:app.name,roleId:app.appId,presetScopes:[],needsBot:false});
 }
 return out;
}
type Pending={tenant:string;owner:string;broadcaster:string;login:string;role:string;expires:number;redirectUri?:string;scopes?:string[]};
type Connection={tenant:string;owner:string;broadcaster:string;channel:string;account:string;login:string;role:string;desired:number};
export class TwitchBotApi {
 private readonly db:DatabaseSync;
 private readonly validated=new Map<string,number>();
 constructor(private readonly options:{databasePath:string;auth:AuthService;authority:AuthorityService;control:ControlService;credentials?:SqliteProviderCredentialAuthority;client?:{clientId:string;clientSecret:string};roles?:TwitchBotRole[];seatRoles?:TwitchBotSeatRole[];programs?:TwitchConsoleProgram[];publicBaseUrl:string;enabled:boolean;fetchImpl:typeof fetch;accessToken(req:IncomingMessage):string|undefined}){
  this.db=new DatabaseSync(options.databasePath,{timeout:5000});
  const botSchema=this.db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='twitch_bot_connections'").get() as {sql?:string}|undefined;
  if(botSchema?.sql&&!/PRIMARY KEY\(tenant,broadcaster,role\)/.test(botSchema.sql)){this.db.exec('CREATE TABLE twitch_bot_connections_v2(tenant TEXT NOT NULL,broadcaster TEXT NOT NULL,owner TEXT NOT NULL,channel TEXT NOT NULL,account TEXT NOT NULL,login TEXT NOT NULL,role TEXT NOT NULL,desired INTEGER NOT NULL,PRIMARY KEY(tenant,broadcaster,role)); INSERT INTO twitch_bot_connections_v2 SELECT * FROM twitch_bot_connections; DROP TABLE twitch_bot_connections; ALTER TABLE twitch_bot_connections_v2 RENAME TO twitch_bot_connections');}
  this.db.exec('CREATE TABLE IF NOT EXISTS twitch_bot_pending(id TEXT PRIMARY KEY,body TEXT NOT NULL,expires INTEGER NOT NULL); CREATE TABLE IF NOT EXISTS twitch_bot_connections(tenant TEXT NOT NULL,broadcaster TEXT NOT NULL,owner TEXT NOT NULL,channel TEXT NOT NULL,account TEXT NOT NULL,login TEXT NOT NULL,role TEXT NOT NULL,desired INTEGER NOT NULL,PRIMARY KEY(tenant,broadcaster,role))');
 }
 close(){this.db.close()}
 // Donor parity: the donor's bot OAuth required the broadcaster tenant and a
 // separate bot account — it had no Apollo app-install state at all. The old
 // streamweaver+chat-gateway install clause could never pass in production
 // anyway: chat-gateway is not in the production catalog registration in
 // spmt-service/src/index.ts, so no install record for it can ever exist,
 // and ensureAppInstalls silently skips unregistered apps. The clause made
 // every production bot start fail with the link/enable message even when
 // the broadcaster link was already in place.
 // MT's point, 2026-12-26: the old code collapsed every prerequisite into
 // one shared sentence ("Link the broadcaster and enable StreamWeaver and
 // Chat Gateway first"), so a failure never said which thing was missing.
 // allowedReason names the one specific condition that failed; allowed()
 // is the boolean form for the fleet list and Chat Gateway discovery.
 // The conditions the old shared sentence covered were: workspace missing,
 // workspace not active, caller not the workspace owner, no Twitch provider
 // link for the broadcaster, StreamWeaver not installed/enabled, and Chat
 // Gateway not installed/enabled (the impossible one, above).
 private allowedReason(row:Connection):string|undefined{try{const w=this.options.control.getTenant(row.tenant);if(w.status!=='active')return 'This workspace is not active';if(w.ownerUserId!==row.owner)return 'Only the workspace owner can manage its bots';if(!this.options.authority.listProviderLinks(row.owner).some(p=>p.provider==='twitch'&&p.providerUserId===row.broadcaster))return 'No Twitch link for broadcaster '+row.broadcaster+' is saved for your account — link that Twitch account from the Account page first';return undefined}catch{return 'This workspace could not be found'}}
 private allowed(row:Connection){return this.allowedReason(row)===undefined}
 private pin(role:string,tenant:string,owner:string){if(role==='bot'||role==='broadcaster')return undefined;if(this.options.programs?.some(p=>p.roleId===role))return undefined;if(this.options.seatRoles?.some(r=>r.roleId===role&&r.tenantId===tenant))return undefined;if(this.options.seatRoles?.some(r=>r.roleId===role))throw new AuthDeniedError('This bot role is reserved for its configured owner');const pin=this.options.roles?.find(r=>r.roleId===role);if(!pin||pin.tenantId!==tenant||pin.ownerUserId!==owner)throw new AuthDeniedError('This bot role is reserved for its configured owner');return pin}
 private async validate(accessToken:string,scopes=SCOPES){const r=await this.options.fetchImpl('https://id.twitch.tv/oauth2/validate',{headers:{authorization:'OAuth '+accessToken},redirect:'error',signal:AbortSignal.timeout(10000)}),v=await r.json() as {user_id?:string;login?:string;client_id?:string;scopes?:string[];expires_in?:number};if(!r.ok||v.client_id!==this.options.client?.clientId||!v.user_id||!v.login||!scopes.every(s=>v.scopes?.includes(s)))throw Error('Twitch bot authorization is no longer valid');return v}
 async validateManagedCredential(tenant:string,c:ProviderCredentialV1){
  if(c.provider!=='twitch'||!c.metadata.botOwner)return true;
  try{const w=this.options.control.getTenant(tenant);if(!this.options.enabled||w.status!=='active'||w.ownerUserId!==c.metadata.botOwner)return false;
   const pin=this.pin(c.metadata.roleId??'bot',tenant,w.ownerUserId);if(pin&&(pin.providerUserId!==c.providerUserId||pin.login!==(c.metadata.username??'').toLowerCase()))return false;
   if(c.metadata.roleId==='broadcaster'&&!this.options.authority.listProviderLinks(w.ownerUserId).some(p=>p.provider==='twitch'&&p.providerUserId===c.providerUserId))return false;
   const key=tenant+':'+c.providerUserId+':'+hash(c.accessToken);if(Date.now()-(this.validated.get(key)??0)<1800000)return true;
   const v=await this.validate(c.accessToken,c.scopes);if(v.user_id!==c.providerUserId||v.login!.toLowerCase()!==(c.metadata.username??'').toLowerCase())return false;this.validated.set(key,Date.now());return true;
  }catch{return false}
 }
 private async liveCredential(r:Connection):Promise<ProviderCredentialV1>{
  const pin=this.pin(r.role,r.tenant,r.owner);if(pin&&(pin.providerUserId!==r.account||pin.login!==r.login))throw Error('Pinned identity changed');
  const c=this.options.credentials?.get(r.tenant,'twitch',r.account);if(!c||c.state==='revoked'||c.state==='reauthorization-required')throw Error('Authorization unavailable');
  const credential=await this.options.credentials!.resolve({tenantId:r.tenant,provider:'twitch',providerUserId:r.account});if(!credential||!await this.validateManagedCredential(r.tenant,credential))throw Error('Authorization unavailable');
  return credential;
 }
 // Bot presence, the normal road (MT's order, 2026-12-29 05:41 CST):
 // the sessions the in-process presence runner (bot-presence.ts) should
 // have in chat right now — every desired connection whose workspace
 // still allows it and whose credential resolves live, with the fresh
 // access token in hand. This is the donor's getStoredTokens +
 // ensureValidToken step, served from the authority's own store: the
 // runner dials Twitch itself with what this returns, exactly as the
 // donor's setupTwitchClient did. The Chat Gateway discovery road
 // above is untouched and keeps its own consumer.
 async desiredBotSessions():Promise<Array<{tenantId:string;channel:string;login:string;broadcasterId:string;senderId:string;clientId:string;accessToken:string}>>{
  if(!this.options.enabled||!this.options.credentials||!this.options.client)return[];
  const out:Array<{tenantId:string;channel:string;login:string;broadcasterId:string;senderId:string;clientId:string;accessToken:string}>=[];
  for(const r of this.db.prepare('SELECT * FROM twitch_bot_connections WHERE desired=1').all() as unknown as Connection[]){
   if(!this.allowed(r))continue;
   try{const credential=await this.liveCredential(r);out.push({tenantId:r.tenant,channel:r.channel,login:r.login,broadcasterId:r.broadcaster,senderId:r.account,clientId:this.options.client.clientId,accessToken:credential.accessToken});}catch{/* not connectable tonight; the fleet surface states the reason */}
  }
  return out;
 }
 private appTokenCache?:{token:string;expiresAt:number};
 // The donor's app access token (client credentials grant), cached
 // with its expiry margin (streamweaver's getAppToken: expires_in
 // minus 120 seconds). It is the shared-chat detection lookup
 // candidate and the first send candidate on the source-only API
 // road — the app speaking as the bot needs her user:bot grant on
 // her own authorize, which the union scope set carries.
 async appAccessToken():Promise<string|undefined>{
  if(!this.options.client)return undefined;
  if(this.appTokenCache&&Date.now()<this.appTokenCache.expiresAt)return this.appTokenCache.token;
  try{
   const r=await this.options.fetchImpl('https://id.twitch.tv/oauth2/token',{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams({grant_type:'client_credentials',client_id:this.options.client.clientId,client_secret:this.options.client.clientSecret}),redirect:'error',signal:AbortSignal.timeout(10000)});
   const v=await r.json() as {access_token?:string;expires_in?:number};
   if(!r.ok||!v.access_token)return undefined;
   this.appTokenCache={token:v.access_token,expiresAt:Date.now()+Math.max(0,(Number(v.expires_in)||3600)-120)*1000};
   return this.appTokenCache.token;
  }catch{return undefined}
 }
 private async discovery(req:IncomingMessage,res:ServerResponse,token:string){
  if(req.method!=='GET')return json(res,405,{message:'Use GET'});const p=this.options.auth.authorize(token,'providers:grant');if(p.actorType!=='service'||p.actorId!=='chat-gateway')throw new AuthDeniedError('Only Chat Gateway may discover bot connections');
  const connections=[];for(const r of this.db.prepare('SELECT * FROM twitch_bot_connections').all() as unknown as Connection[]){if(p.tenantMode!=='any'&&!p.tenantIds.includes(r.tenant))continue;
   let desired=this.options.enabled&&r.desired===1&&this.allowed(r);const key=r.tenant+':'+r.account;
   if(desired){try{await this.liveCredential(r)}catch{desired=false;this.validated.delete(key)}}
   connections.push({schemaVersion:1,tenantId:r.tenant,provider:'twitch',connectionId:'twitch-bot-'+hash(r.broadcaster+':'+r.account).slice(0,16),channelId:r.channel,providerAccountId:r.account,desired});
  }return json(res,200,{connections});
 }
 async handle(req:IncomingMessage,res:ServerResponse,url:URL){
  // Only claim the shared callback when its random state belongs to a pending
  // bot flow. Account linking and onboarding keep their existing handlers.
  const sharedCallback=url.pathname===SHARED_CALLBACK&&!!url.searchParams.get('state')&&!!this.db.prepare('SELECT id FROM twitch_bot_pending WHERE id=?').get(hash(url.searchParams.get('state')!));
  if(!sharedCallback&&!url.pathname.startsWith(ROOT+'/')&&url.pathname!==ROOT&&url.pathname!=='/v1/chat/twitch-bot-connections')return false;
  try{const token=this.options.accessToken(req);if(!token)return json(res,401,{message:'Sign in to manage Twitch bots'});
   if(url.pathname==='/v1/chat/twitch-bot-connections')return await this.discovery(req,res,token);
   const callback=sharedCallback||url.pathname===ROOT+'/callback',state=url.searchParams.get('state')??'';let pending:Pending|undefined;
   if(callback){if(!state||cookie(req)!==state)throw Error('Bot authorization expired. Start again.');const r=this.db.prepare('SELECT body FROM twitch_bot_pending WHERE id=? AND expires>?').get(hash(state),Date.now());if(!r)throw Error('Bot authorization expired. Start again.');pending=JSON.parse(String(r.body));}
   const tenant=pending?.tenant??String(req.headers['x-spmt-tenant']??url.searchParams.get('tenantId')??'');if(!tenant)throw Error('Choose a workspace');
   const p=this.options.auth.authorize(token,req.method==='GET'&&url.pathname===ROOT?'identity:read':'identity:write',tenant);if(p.actorType!=='user')throw new AuthDeniedError('Use your signed-in account');
   const w=this.options.control.getTenant(tenant);if(w.status!=='active'||w.ownerUserId!==p.actorId)throw new AuthDeniedError('Only the active workspace owner can manage its bots');
   if(url.pathname===ROOT){
    if(req.method==='GET'){const connections=(this.db.prepare('SELECT * FROM twitch_bot_connections WHERE owner=?').all(p.actorId) as unknown as Connection[]).filter(r=>{try{return (p.tenantMode==='any'||p.tenantIds.includes(r.tenant))&&this.options.control.getTenant(r.tenant).ownerUserId===p.actorId}catch{return false}}).map(r=>{const c=this.options.credentials?.get(r.tenant,'twitch',r.account);return {tenantId:r.tenant,broadcasterId:r.broadcaster,channel:r.channel,botId:r.account,login:r.login,role:r.role,desired:r.desired===1,state:c?.state??'unavailable',expiresAt:c?.expiresAt,eligible:this.allowed(r),scopes:c?.scopes??[]}});return json(res,200,{programs:(this.options.programs??[]).map(p=>({id:p.id,label:p.label,roleId:p.roleId,presetScopes:[...p.presetScopes],needsBot:p.needsBot,...(p.broadcasterPresetScopes?{broadcasterPresetScopes:[...p.broadcasterPresetScopes]}:{})})),twitchScopes:TWITCH_OAUTH_SCOPES,broadcasters:(this.options.credentials?.list(tenant)??[]).filter(c=>c.provider==='twitch'&&c.metadata.roleId==='broadcaster'&&c.metadata.botOwner===p.actorId).map(c=>({providerUserId:c.providerUserId,login:c.metadata.username,state:c.state,scopes:c.scopes??[]})),authorizationOrigin:this.options.publicBaseUrl,configured:Boolean(this.options.enabled&&this.options.client&&this.options.credentials),roles:[...(this.options.roles??[]).filter(r=>r.ownerUserId===p.actorId&&r.tenantId===tenant).map(r=>({roleId:r.roleId,login:r.login})),...(this.options.seatRoles??[]).filter(r=>r.tenantId===tenant).map(r=>({roleId:r.roleId,login:(this.db.prepare('SELECT login FROM twitch_bot_connections WHERE tenant=? AND role=?').get(tenant,r.roleId) as {login:string}|undefined)?.login??''}))],connections});}
    if(req.method!=='POST')return json(res,405,{message:'Use GET or POST'});sameOrigin(req);const body=await readJson(req);if(body.action!=='disconnect'||typeof body.broadcasterId!=='string')throw Error('Choose a bot connection to disconnect');
    if(body.role==='broadcaster'){const c=this.options.credentials?.get(tenant,'twitch',body.broadcasterId);if(!c||c.metadata.botOwner!==p.actorId||c.metadata.roleId!=='broadcaster')throw new AuthDeniedError('Broadcaster authorization was not found');if(c.state!=='revoked')this.options.credentials!.revoke(tenant,'twitch',body.broadcasterId,c.revision);this.audit(tenant,p.actorId,'disconnect-broadcaster',body.broadcasterId);return json(res,200,{disconnected:true});}
    const botRows=this.db.prepare('SELECT * FROM twitch_bot_connections WHERE tenant=? AND broadcaster=? AND owner=?').all(tenant,body.broadcasterId,p.actorId) as unknown as Connection[];const wantedRole=typeof body.role==='string'&&body.role?body.role:'bot';const r=botRows.find(x=>x.role===wantedRole)??botRows[0];if(!r)throw Error('Bot connection was not found');this.pin(r.role,tenant,p.actorId);
    this.db.prepare('UPDATE twitch_bot_connections SET desired=0 WHERE tenant=? AND broadcaster=? AND role=?').run(tenant,r.broadcaster,r.role);
    if(!this.db.prepare('SELECT 1 FROM twitch_bot_connections WHERE tenant=? AND account=? AND desired=1').get(tenant,r.account)){const c=this.options.credentials?.get(tenant,'twitch',r.account);if(c&&c.state!=='revoked')this.options.credentials!.revoke(tenant,'twitch',r.account,c.revision);}
    this.validated.delete(tenant+':'+r.account);this.audit(tenant,p.actorId,'disconnect',r.account);return json(res,200,{disconnected:true});
   }
   if(!this.options.enabled||!this.options.client||!this.options.credentials)return json(res,503,{message:'Twitch bot OAuth is not configured in this environment'});
   if(req.method!=='GET')return json(res,405,{message:'Use GET'});
   if(url.pathname===ROOT+'/start'){
    // MT's ruling, 2026-12-29 00:54 CST: there is no broadcaster
    // permissions step. The broadcaster's one authorization is the
    // Twitch account link itself, which carries the full scope set up
    // front and stores the broadcaster credential on its callback
    // (see the provider-link start/callback in index.ts). This road
    // authorizes bot accounts only; a broadcaster-role start is a
    // leftover of the eliminated step and is refused by name. The
    // callback below still completes broadcaster pendings created
    // before this change (they live ten minutes), so no in-flight
    // authorization is stranded by the removal.
    if(url.searchParams.get('role')==='broadcaster')throw Error('Broadcaster authorization happens when you link the broadcaster — there is no separate permissions step. Link or re-link the broadcaster from the Account page.');
    const scopesParam=url.searchParams.get('scopes');let chosenScopes:string[]|undefined;if(scopesParam!==null){chosenScopes=[...new Set(scopesParam.split(',').map(s=>s.trim()).filter(Boolean))];if(!chosenScopes.length)throw Error('Choose at least one Twitch scope');for(const s of chosenScopes)if(!TWITCH_OAUTH_SCOPES.includes(s))throw Error('Unknown Twitch scope: '+s);}
    const broadcaster=url.searchParams.get('broadcasterId')??'',role=url.searchParams.get('role')??'bot',pin=this.pin(role,tenant,p.actorId),hint=(url.searchParams.get('login')??'').trim().replace(/^@/,'').toLowerCase();
    if(hint&&!/^\w{1,25}$/.test(hint))throw Error('The bot login hint is not a valid Twitch login');
    // Like the broadcaster provider link, the bot flow sends the user to
    // Twitch's own authorize page: the account signed in there is the bot.
    // A typed or preselected login survives only as a hint/label — it is
    // never the mechanism of authorization, and the callback establishes
    // the bot identity from Twitch's validated identity. Pinned roles keep
    // their configured login, which the callback verifies against the pin.
    // MT's 2026-12-27 ruling: the bot authorization takes the broadcaster
    // authorization's shape — the account is chosen first, then Authorize.
    // The page's picker can only name accounts this workspace already has
    // a connection record for, and choosing one of those binds the flow to
    // it exactly the way the broadcaster role binds its selected account
    // (and the way the donor bound its privileged roles): the callback
    // refuses a different account. A login naming no known connection
    // stays a free hint, so a first authorization still decides the
    // account on Twitch's own page, donor-style.
    const knownBot=!pin&&role==='bot'&&hint?this.db.prepare('SELECT 1 FROM twitch_bot_connections WHERE tenant=? AND broadcaster=? AND login=?').get(tenant,broadcaster,hint):undefined;
    const login=pin?.login??(knownBot?hint:'');
    if(role==='bot'&&(hint==='thecountspmt'||this.options.roles?.some(r=>r.login===hint)))throw new AuthDeniedError('Use the reserved bot role with its owner account');
    const binding:Pending={tenant,owner:p.actorId,broadcaster,login,role,expires:Date.now()+600000,redirectUri:this.options.publicBaseUrl+SHARED_CALLBACK,...(chosenScopes?{scopes:chosenScopes}:{})};const startReason=this.allowedReason({...binding,account:'',channel:'',desired:1});if(startReason)throw new AuthDeniedError(startReason);
    const value=randomBytes(32).toString('base64url');this.db.prepare('DELETE FROM twitch_bot_pending WHERE expires<?').run(Date.now());this.db.prepare('INSERT INTO twitch_bot_pending VALUES(?,?,?)').run(hash(value),JSON.stringify(binding),binding.expires);
    const target=new URL('https://id.twitch.tv/oauth2/authorize');for(const [k,v]of Object.entries({client_id:this.options.client.clientId,redirect_uri:binding.redirectUri!,response_type:'code',scope:(role==='broadcaster'?BROADCASTER_SCOPES:chosenScopes??SCOPES).join(' '),force_verify:'true',state:value}))target.searchParams.set(k,v);return redirect(res,target.href,value);
   }
   if(!callback||!pending)return json(res,404,{message:'Bot route was not found'});
   if(pending.owner!==p.actorId)throw new AuthDeniedError('Use the owner account that started authorization');const pin=this.pin(pending.role,tenant,p.actorId);
   const callbackReason=this.allowedReason({...pending,account:'',channel:'',desired:1});if(callbackReason)throw new AuthDeniedError(callbackReason);
   if(!this.db.prepare('DELETE FROM twitch_bot_pending WHERE id=?').run(hash(state)).changes)throw Error('Authorization already used');
   const code=url.searchParams.get('code');if(!code||code.length>4000)throw Error('Twitch authorization did not complete');
   const response=await this.options.fetchImpl('https://id.twitch.tv/oauth2/token',{method:'POST',body:new URLSearchParams({client_id:this.options.client.clientId,client_secret:this.options.client.clientSecret,redirect_uri:pending.redirectUri??this.options.publicBaseUrl+ROOT+'/callback',grant_type:'authorization_code',code}),redirect:'error',signal:AbortSignal.timeout(15000)}),grant=await response.json() as {access_token?:string;refresh_token?:string;expires_in?:number};
   if(!response.ok||!grant.access_token||!grant.refresh_token)throw Error('Twitch could not authorize the bot');const scopes=pending.role==='broadcaster'?BROADCASTER_SCOPES:pending.scopes??SCOPES,identity=await this.validate(grant.access_token,scopes);
   if(pin&&identity.user_id!==pin.providerUserId)throw Error('Authorize the selected bot account');
   if(!pin&&pending.role!=='broadcaster'&&pending.login&&identity.login!.toLowerCase()!==pending.login)throw Error('Authorize the selected bot account');
   if(!pin&&(identity.login!.toLowerCase()==='thecountspmt'||this.options.roles?.some(r=>r.providerUserId===identity.user_id||r.login===identity.login!.toLowerCase())))throw new AuthDeniedError('This bot identity is reserved');
   if(pending.role==='broadcaster'&&identity.user_id!==pending.broadcaster)throw Error('Authorize your selected broadcaster account');
   if(pending.role!=='broadcaster'&&identity.user_id===pending.broadcaster)throw Error('Choose a separate bot account; broadcaster authorization stays in Account');
   // The bot identity is whatever Twitch validated on its callback — never
   // the login typed into our page. The credential and the connection are
   // recorded under this verified login.
   pending.login=identity.login!.toLowerCase();
   const lookup=await this.options.fetchImpl('https://api.twitch.tv/helix/users?id='+encodeURIComponent(pending.broadcaster),{headers:{'client-id':this.options.client.clientId,authorization:'Bearer '+grant.access_token},redirect:'error',signal:AbortSignal.timeout(10000)}),users=await lookup.json() as {data?:Array<{id:string;login:string}>};const channel=users.data?.[0];if(!lookup.ok||channel?.id!==pending.broadcaster||!/^\w{1,25}$/.test(channel.login))throw Error('Broadcaster could not be verified');
   const consentReason=this.allowedReason({...pending,account:'',channel:'',desired:1});if(consentReason)throw new AuthDeniedError(consentReason);
   const previous=this.db.prepare('SELECT * FROM twitch_bot_connections WHERE tenant=? AND broadcaster=? AND role=?').get(tenant,pending.broadcaster,pending.role) as unknown as Connection|undefined;
   const prior=this.options.credentials.get(tenant,'twitch',identity.user_id!);if(prior&&prior.metadata.botOwner!==p.actorId)throw new AuthDeniedError('This credential is managed by another authorization path');
   const seconds=Math.min(Number(grant.expires_in),Number(identity.expires_in));if(!Number.isFinite(seconds)||seconds<30||seconds>86400)throw Error('Invalid Twitch token lifetime');
   if(pin){const policy=pin.roleId==='the-count'?theCountTwitchPolicy({tenantId:tenant,ownerUserId:p.actorId,providerUserId:pin.providerUserId}):{schemaVersion:1 as const,roleId:pin.roleId,tenantId:tenant,provider:'twitch' as const,expectedProviderUserId:pin.providerUserId,expectedLogin:pin.login,ownerUserId:p.actorId,allowedAppIds:['chat-gateway'],allowedCapabilities:['provider-chat'],allowedScopes:scopes};storePinnedProviderAuthorization(this.options.credentials,policy,{actorUserId:p.actorId,clientId:this.options.client.clientId,providerUserId:identity.user_id!,providerLogin:identity.login!,accessToken:grant.access_token,refreshToken:grant.refresh_token,scopes,expiresAt:new Date(Date.now()+seconds*1000).toISOString(),...(prior?{expectedRevision:prior.revision}:{})});}
   else this.options.credentials.put({schemaVersion:1,tenantId:tenant,provider:'twitch',providerUserId:identity.user_id!,accessToken:grant.access_token,refreshToken:grant.refresh_token,refreshMode:'oauth',metadata:{username:pending.login,clientId:this.options.client.clientId,botOwner:p.actorId,roleId:pending.role,...(pin?{identityPinned:'true'}:{})},scopes,expiresAt:new Date(Date.now()+seconds*1000).toISOString(),allowedAppIds:pending.role==='broadcaster'?['streamweaver','chat-gateway']:['chat-gateway'],allowedCapabilities:pending.role==='broadcaster'?Object.keys(STREAMWEAVER_TWITCH_COMMAND_SCOPES):['provider-chat'],...(prior?{expectedRevision:prior.revision}:{})});
   if(pending.role==='broadcaster'){this.audit(tenant,p.actorId,'authorize-broadcaster',identity.user_id!);return redirect(res,this.options.publicBaseUrl+'/apps/streamweaver?botConnected=1','');}
   this.db.prepare('INSERT INTO twitch_bot_connections VALUES(?,?,?,?,?,?,?,1) ON CONFLICT(tenant,broadcaster,role) DO UPDATE SET owner=excluded.owner,channel=excluded.channel,account=excluded.account,login=excluded.login,role=excluded.role,desired=1').run(tenant,pending.broadcaster,p.actorId,channel.login.toLowerCase(),identity.user_id!,pending.login,pending.role);
   if(previous&&previous.account!==identity.user_id&&!this.db.prepare('SELECT 1 FROM twitch_bot_connections WHERE tenant=? AND account=? AND desired=1').get(tenant,previous.account)){const old=this.options.credentials.get(tenant,'twitch',previous.account);if(old&&old.state!=='revoked')this.options.credentials.revoke(tenant,'twitch',previous.account,old.revision);}
   this.validated.set(tenant+':'+identity.user_id+':'+hash(grant.access_token),Date.now());this.audit(tenant,p.actorId,'authorize',identity.user_id!);return redirect(res,this.options.publicBaseUrl+'/apps/streamweaver?botConnected=1','');
  }catch(e){const message=e instanceof Error?e.message:'Bot request failed';if(sharedCallback||url.pathname===ROOT+'/callback')return redirect(res,this.options.publicBaseUrl+'/apps/streamweaver?botError='+encodeURIComponent(message.slice(0,200)),'');return json(res,e instanceof AuthDeniedError?403:400,{message});}
 }
 private audit(tenantId:string,actorId:string,action:string,account:string){this.options.authority.audit({tenantId,actorType:'user',actorId,action:'identity.bot.'+action,target:'provider:twitch:'+account,outcome:'accepted'})}
}
function cookie(req:IncomingMessage){return req.headers.cookie?.split(';').map(s=>s.trim()).find(s=>s.startsWith('spmt_twitch_bot_state='))?.slice('spmt_twitch_bot_state='.length)}
function sameOrigin(req:IncomingMessage){if(req.headers.origin&&new URL(req.headers.origin).host!==req.headers.host)throw new AuthDeniedError('Use this workspace to change its bot')}
function redirect(res:ServerResponse,location:string,state:string){res.writeHead(302,{location,'cache-control':'no-store','set-cookie':`spmt_twitch_bot_state=${state}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${state?600:0}`});res.end();return true}
function json(res:ServerResponse,status:number,value:unknown){res.writeHead(status,{'content-type':'application/json','cache-control':'no-store'});res.end(JSON.stringify(value));return true}
async function readJson(req:IncomingMessage):Promise<Record<string,unknown>>{const chunks:Buffer[]=[];let size=0;for await(const c of req){size+=c.length;if(size>4000)throw Error('Request too large');chunks.push(Buffer.from(c))}const value=JSON.parse(Buffer.concat(chunks).toString());if(!value||typeof value!=='object'||Array.isArray(value))throw Error('Expected an object');return value}
