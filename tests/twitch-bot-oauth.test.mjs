import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createSpmtServiceWithProviderIdentity} from '../apps/spmt-service/dist/provider-identity-host.js';
import {createSpaceMountainWebHost} from '../apps/spacemountain-web/dist/server.js';
import {streamweaverCatalogRegistration} from '../apps/streamweaver/dist/index.js';
import {chatGatewayCatalogRegistration} from '../apps/chat-gateway/dist/index.js';
import {SupervisedChatGatewayService} from '../apps/chat-gateway/dist/service.js';
import {parseTwitchBotRoles} from '../apps/spmt-service/dist/twitch-bot-api.js';
const ROOT='/v1/identity/twitch-bots';
async function fixture(run){const dir=mkdtempSync(join(tmpdir(),'twitch-bot-'));let identity={user_id:'200',login:'testbot',client_id:'twitch-client',scopes:['chat:read','chat:edit','user:read:chat','user:write:chat','user:bot'],expires_in:3600},onLookup;const calls=[];
 const roles=[{roleId:'the-count',tenantId:'a',ownerUserId:'owner',providerUserId:'999',login:'thecountspmt'}];
 const service=createSpmtServiceWithProviderIdentity({databasePath:join(dir,'spmt.sqlite'),webhookKey:Buffer.alloc(32,3),providerCredentialKey:Buffer.alloc(32,4),host:'127.0.0.1',port:0,publicBaseUrl:'https://spmt.test',providerOAuthClients:{twitch:{clientId:'twitch-client',clientSecret:'twitch-secret'}},twitchBotRoles:roles,twitchBotSeatRoles:[{roleId:'hearmeout-bot',tenantId:'a'}],fetchImpl:async(url,init)=>{calls.push(String(url));assert.equal(init.redirect,'error');if(String(url).endsWith('/token'))return Response.json({access_token:'bot-access-for-tests-only',refresh_token:'bot-refresh-for-tests-only',expires_in:3600});if(String(url).endsWith('/validate'))return Response.json(identity);if(onLookup)onLookup();return Response.json({data:[{id:'100',login:'broadcaster'}]});}});
 let web;try{service.control.registerApp(streamweaverCatalogRegistration('https://sw.example'));service.control.registerApp(chatGatewayCatalogRegistration('https://chat.example'));for(const id of ['owner','viewer','other'])service.authority.ensureUser(id);for(const [tenantId,ownerUserId]of [['a','owner'],['b','other']]){service.control.registerTenant({tenantId,ownerUserId,displayName:tenantId});service.authority.getOrCreateWorkspace(tenantId);service.control.installApp(tenantId,'streamweaver');service.control.installApp(tenantId,'chat-gateway')}service.authority.linkProvider('owner','twitch','100');await service.listen();const base='http://127.0.0.1:'+service.server.address().port;web=createSpaceMountainWebHost({spmtOrigin:base,host:'127.0.0.1',port:0});await web.listen();const browser='http://127.0.0.1:'+web.server.address().port;
 const sessions=Object.fromEntries(['owner','viewer','other'].map(user=>[user,'spmt_token='+encodeURIComponent(service.auth.issueHumanSession({userId:user,scopes:['identity:read','identity:write'],tenantIds:['a','b']}).accessToken)]));
 const begin=async(user='owner',params={})=>{const q=new URLSearchParams({tenantId:'a',broadcasterId:'100',login:'testbot',...params});const response=await fetch(browser+ROOT+'/start?'+q,{headers:{cookie:sessions[user]},redirect:'manual'});if(response.status!==302)return {response};const target=new URL(response.headers.get('location'));return {response,target,state:target.searchParams.get('state'),cookie:response.headers.get('set-cookie').split(';')[0]}};
 const callback=(pending,user='owner',state=pending.state,path=ROOT+'/callback')=>fetch(browser+path+'?state='+state+'&code=verified-code',{headers:{cookie:sessions[user]+'; '+pending.cookie},redirect:'manual'});
 const disconnect=(user='owner',origin=browser)=>fetch(browser+ROOT+'?tenantId=a',{method:'POST',headers:{cookie:sessions[user],origin,'content-type':'application/json'},body:JSON.stringify({action:'disconnect',broadcasterId:'100'})});
 const gatewayCredential='gateway-credential-for-tests-at-least-32';service.auth.registerServiceIdentity({serviceId:'chat-gateway',credential:gatewayCredential,scopes:['jobs:read','jobs:work','providers:grant'],tenantMode:'any'});const token=service.auth.issueServiceAccess('chat-gateway',gatewayCredential).accessToken;
 const discover=()=>fetch(base+'/v1/chat/twitch-bot-connections',{headers:{authorization:'Bearer '+token}}).then(r=>r.json());
 await run({service,dir,base,browser,sessions,begin,callback,disconnect,discover,calls,gatewayCredential,setIdentity:v=>identity={...identity,...v},onLookup:fn=>onLookup=fn});
 }finally{if(web)await web.close();await service.close();rmSync(dir,{recursive:true,force:true})}}
const result=r=>new URL(r.headers.get('location')).searchParams;
test('Twitch bot consent binds owner, cookie, expected account and one-time state',async()=>fixture(async f=>{
 assert.equal((await f.begin('viewer')).response.status,403);assert.equal((await f.begin('other')).response.status,403);const unlinked=await f.begin('owner',{broadcasterId:'unknown'});assert.equal(unlinked.response.status,403);assert.match((await unlinked.response.json()).message,/No Twitch link for broadcaster unknown is saved for your account/);
 const p=await f.begin();assert.equal(p.target.origin,'https://id.twitch.tv');assert.equal(p.target.searchParams.get('force_verify'),'true');assert.equal(p.target.searchParams.get('scope'),'chat:read chat:edit user:read:chat user:write:chat user:bot');assert.equal(p.target.searchParams.get('redirect_uri'),'https://spmt.test/v1/onboarding/twitch/callback');
 assert.ok(result(await f.callback(p,'viewer')).get('botError'));assert.ok(result(await f.callback(p,'owner','wrong')).get('botError'));assert.equal(f.calls.length,0);
 assert.equal(result(await f.callback(p)).get('botConnected'),'1');assert.match(result(await f.callback(p)).get('botError'),/expired/);assert.equal(f.calls.length,3);
 const c=f.service.providerCredentials.get('a','twitch','200');assert.deepEqual(c.allowedCapabilities,['provider-chat']);assert.deepEqual(c.allowedAppIds,['chat-gateway']);assert.doesNotMatch(JSON.stringify(c),/bot-access-for-tests|bot-refresh-for-tests/);assert.equal(f.service.authority.listProviderLinks('owner').length,1,'bot account must not become a human identity');
 const list=await fetch(f.browser+ROOT+'?tenantId=a',{headers:{cookie:f.sessions.owner}}).then(r=>r.json());assert.equal(list.connections[0].login,'testbot');assert.equal(list.roles[0].roleId,'the-count');assert.equal((await f.discover()).connections[0].desired,true);
 assert.equal((await fetch(f.base+'/v1/chat/twitch-bot-connections',{headers:{cookie:f.sessions.owner}})).status,403);assert.equal((await f.disconnect('viewer')).status,403);assert.equal((await f.disconnect('owner','https://other.example')).status,403);
 assert.equal((await f.disconnect()).status,200);assert.equal((await f.discover()).connections[0].desired,false);assert.equal(f.service.providerCredentials.get('a','twitch','200').state,'revoked');
}));
test('shared Account callback dispatches bot consent and returns to StreamWeaver without linking bot identity',async()=>fixture(async f=>{
 const p=await f.begin();
 const wrong=await f.callback(p,'viewer',p.state,'/v1/onboarding/twitch/callback');
 assert.ok(result(wrong).get('botError'));assert.equal(f.calls.length,0);
 const response=await f.callback(p,'owner',p.state,'/v1/onboarding/twitch/callback');
 assert.equal(new URL(response.headers.get('location')).pathname,'/apps/streamweaver');
 assert.equal(result(response).get('botConnected'),'1');
 assert.equal(f.service.authority.listProviderLinks('owner').length,1);
 assert.deepEqual(f.service.providerCredentials.get('a','twitch','200').allowedAppIds,['chat-gateway']);
}));
test('reserved Count identity cannot be authorized or replaced through an ordinary role',async()=>fixture(async f=>{
 assert.equal((await f.begin('owner',{login:'TheCountSPMT'})).response.status,403);assert.equal((await f.begin('other',{tenantId:'b',role:'the-count'})).response.status,403);
 let p=await f.begin('owner',{role:'the-count'});f.setIdentity({user_id:'998',login:'thecountspmt'});assert.match(result(await f.callback(p)).get('botError'),/selected bot/);assert.equal(f.service.providerCredentials.get('a','twitch','998'),undefined);
 p=await f.begin('owner',{role:'the-count'});f.setIdentity({user_id:'999'});assert.equal(result(await f.callback(p)).get('botConnected'),'1');assert.equal(f.service.providerCredentials.get('a','twitch','999').metadata.identityPinned,'true');
 p=await f.begin();f.setIdentity({user_id:'999',login:'testbot'});assert.match(result(await f.callback(p)).get('botError'),/reserved/);assert.equal(f.service.providerCredentials.get('a','twitch','999').metadata.username,'thecountspmt');
}));
test('Twitch callback rejects wrong client, missing scope and revoked workspace access',async()=>fixture(async f=>{
 let p=await f.begin();f.setIdentity({client_id:'foreign-client'});assert.match(result(await f.callback(p)).get('botError'),/no longer valid/);
 p=await f.begin();f.setIdentity({client_id:'twitch-client',scopes:['chat:read']});assert.match(result(await f.callback(p)).get('botError'),/no longer valid/);
 p=await f.begin();f.setIdentity({scopes:['chat:read','chat:edit','user:read:chat','user:write:chat','user:bot']});f.onLookup(()=>f.service.authority.unlinkProvider('owner','twitch','100'));assert.match(result(await f.callback(p)).get('botError'),/No Twitch link for broadcaster 100 is saved/);assert.equal(f.service.providerCredentials.get('a','twitch','200'),undefined);
}));
test('gateway uses discovered bot, replaces its sender and stops after disconnect',async()=>fixture(async f=>{
 assert.equal(result(await f.callback(await f.begin())).get('botConnected'),'1');
 const options={runtimeMode:'production',operationMode:'active',liveIngressEnabled:false,spmtOrigin:f.base,databasePath:join(f.dir,'gateway.sqlite'),credential:f.gatewayCredential,workerId:'bot-test',connections:[],reconcileMs:1000};const gateway=new SupervisedChatGatewayService(options);const opened=[],closed=[];
 gateway.supervisor.drivers.set('twitch',{provider:'twitch',async open(input){opened.push(input.connection.providerAccountId);assert.equal(input.grantMetadata.username,opened.length===1?'testbot':'secondbot');return {close(){closed.push(input.connection.providerAccountId)}}}});
 try{await gateway.reconcile();assert.deepEqual(opened,['200']);assert.equal(options.connections.find(c=>c.desired).providerAccountId,'200');await gateway.reconcile();assert.equal(opened.length,1);
 f.setIdentity({user_id:'201',login:'secondbot'});assert.equal(result(await f.callback(await f.begin('owner',{login:'secondbot'}))).get('botConnected'),'1');gateway.lastTwitchBotSync=0;await gateway.reconcile();assert.deepEqual(opened,['200','201']);assert.deepEqual(closed,['200']);assert.equal(options.connections.find(c=>c.desired).providerAccountId,'201');assert.equal(f.service.providerCredentials.get('a','twitch','200').state,'revoked');
 await f.disconnect();gateway.lastTwitchBotSync=0;await gateway.reconcile();assert.deepEqual(closed,['200','201']);assert.equal(options.connections.filter(c=>c.desired).length,0);
 }finally{await gateway.close()}
}));
test('pinned bot deployment roles validate identities and uniqueness',()=>{
 assert.throws(()=>parseTwitchBotRoles('[{"roleId":"the-count","tenantId":"a","ownerUserId":"o","providerUserId":"999","login":"wrong"}]'),/The Count/);assert.deepEqual(parseTwitchBotRoles(undefined),[]);
});

test('the broadcaster link is the one authorization: it carries the full scope set and provides command grants without replacing its chat bot',async()=>fixture(async f=>{
 assert.equal(result(await f.callback(await f.begin())).get('botConnected'),'1');
 // The eliminated permissions step refuses by name on its old road.
 const refused=await f.begin('owner',{role:'broadcaster',login:''});assert.equal(refused.response.status,400);assert.match((await refused.response.json()).message,/no separate permissions step/);
 // The single link authorization asks for everything up front. The
 // start is driven through the browser host like every other flow in
 // this fixture; served on a non-canonical host it first re-anchors
 // to the canonical start (the production hop), which the test then
 // follows on the service origin.
 let start=await fetch(f.browser+'/v1/identity/providers/twitch/start?tenantId=a&returnTo=streamweaver',{headers:{cookie:f.sessions.owner},redirect:'manual'});
 assert.equal(start.status,302);
 if(new URL(start.headers.get('location')).origin!=='https://id.twitch.tv'){const anchor=new URL(start.headers.get('location'));start=await fetch(f.base+anchor.pathname+anchor.search,{headers:{cookie:f.sessions.owner},redirect:'manual'});assert.equal(start.status,302);}
 const target=new URL(start.headers.get('location'));assert.equal(target.origin,'https://id.twitch.tv');
 const asked=target.searchParams.get('scope').split(' ');for(const scope of ['user:read:email','channel:manage:redemptions','channel:manage:ads','channel:read:ads','bits:read','channel:read:subscriptions','moderator:read:followers','moderator:manage:banned_users'])assert.ok(asked.includes(scope),scope);
 assert.ok(!asked.includes('moderation:ban'),'the invented scope that killed the old permissions step must never be asked for');
 const linkCookie=start.headers.get('set-cookie').split(';')[0];
 const linked=await fetch(f.browser+'/v1/onboarding/twitch/callback?code=verified-code&state='+encodeURIComponent(target.searchParams.get('state')),{headers:{cookie:f.sessions.owner+'; '+linkCookie},redirect:'manual'});
 assert.equal(linked.status,302);assert.equal(new URL(linked.headers.get('location')).pathname,'/apps/streamweaver');assert.equal(result(linked).get('providerLinked'),'twitch');
 const stored=f.service.providerCredentials.get('a','twitch','100');assert.equal(stored.metadata.roleId,'broadcaster');assert.ok(stored.allowedCapabilities.includes('rewards:manage'));assert.ok(!stored.allowedCapabilities.includes('provider-chat'));assert.ok(stored.scopes.includes('moderator:manage:banned_users'));assert.ok(!stored.scopes.includes('moderation:ban'));
 // The grant road validates the stored credential against Twitch's
 // validate endpoint; the fixture's mock must now answer as the
 // broadcaster with the granted set, as Twitch itself would.
 const {STREAMWEAVER_TWITCH_BROADCASTER_SCOPES}=await import('../apps/streamweaver/dist/index.js');f.setIdentity({user_id:'100',login:'broadcaster',scopes:['user:read:email',...STREAMWEAVER_TWITCH_BROADCASTER_SCOPES]});
 const {SpmtClient}=await import('../packages/sdk/dist/index.js');const token=f.service.auth.issueServiceAccess('chat-gateway',f.gatewayCredential).accessToken,client=new SpmtClient({baseUrl:f.base,appId:'chat-gateway',getAccessToken:()=>token});
 const grant=await client.issueProviderGrant('a','twitch','100','rewards:manage',['channel:manage:redemptions'],300);assert.equal(grant.credential.accessToken,'bot-access-for-tests-only');assert.doesNotMatch(JSON.stringify(grant),/bot-refresh/);
 const fleet=await fetch(f.browser+ROOT+'?tenantId=a',{headers:{cookie:f.sessions.owner}}).then(r=>r.json());assert.equal(fleet.connections[0].botId,'200');assert.equal(fleet.broadcasters[0].providerUserId,'100');
 const response=await fetch(f.browser+ROOT+'?tenantId=a',{method:'POST',headers:{cookie:f.sessions.owner,origin:f.browser,'content-type':'application/json'},body:JSON.stringify({action:'disconnect',role:'broadcaster',broadcasterId:'100'})});assert.equal(response.status,200);assert.equal(f.service.providerCredentials.get('a','twitch','100').state,'revoked');assert.equal(f.service.providerCredentials.get('a','twitch','200').state,'ready');
}));

test('gateway discovers authorized provider connections during read-only live ingress',async()=>fixture(async f=>{
 assert.equal(result(await f.callback(await f.begin())).get('botConnected'),'1');
 const options={runtimeMode:'production',operationMode:'read-only',liveIngressEnabled:true,spmtOrigin:f.base,databasePath:join(f.dir,'gateway-readonly.sqlite'),credential:f.gatewayCredential,workerId:'bot-readonly-test',connections:[],reconcileMs:1000};
 const gateway=new SupervisedChatGatewayService(options),opened=[];
 gateway.supervisor.drivers.set('twitch',{provider:'twitch',async open(input){opened.push(input.connection.providerAccountId);return {close(){}}}});
 try{const report=await gateway.reconcile();assert.deepEqual(opened,['200']);assert.equal(report.connections.connected,1);assert.equal(options.connections.find(c=>c.desired).providerAccountId,'200');}
 finally{await gateway.close()}
}));

test('bot identity comes from the Twitch callback, not a typed login, and app installs are not a prerequisite',async()=>fixture(async f=>{
 // The production catalog never registers chat-gateway, so an install-based
 // prerequisite could never pass live; the donor required no install state.
 f.service.control.disableApp('a','streamweaver');f.service.control.disableApp('a','chat-gateway');
 const p=await f.begin('owner',{login:'wronghint'});assert.equal(p.response.status,302);assert.equal(p.target.origin,'https://id.twitch.tv');
 f.setIdentity({user_id:'202',login:'realbot'});
 assert.equal(result(await f.callback(p)).get('botConnected'),'1');
 const list=await fetch(f.browser+ROOT+'?tenantId=a',{headers:{cookie:f.sessions.owner}}).then(r=>r.json());
 assert.equal(list.connections[0].login,'realbot');assert.equal(list.connections[0].botId,'202');assert.equal(list.connections[0].eligible,true);
 assert.equal(f.service.providerCredentials.get('a','twitch','202').metadata.username,'realbot');
 assert.equal((await f.discover()).connections[0].desired,true);
}));
test('a bot account chosen from the workspace picker binds the callback to that account',async()=>fixture(async f=>{
 // First authorization decides the account on Twitch's own page and
 // records it; from then on the account is one the picker can name.
 assert.equal(result(await f.callback(await f.begin())).get('botConnected'),'1');
 // Choosing the known account and authorizing a different one is refused,
 // exactly the way the broadcaster role refuses a different account than
 // the selected one — the on-page choice is real, not decoration.
 const p=await f.begin('owner',{login:'testbot'});assert.equal(p.response.status,302);
 f.setIdentity({user_id:'201',login:'otherbot'});
 assert.match(result(await f.callback(p)).get('botError'),/selected bot account/);
 assert.equal(f.service.providerCredentials.get('a','twitch','201'),undefined);
 const list=await fetch(f.browser+ROOT+'?tenantId=a',{headers:{cookie:f.sessions.owner}}).then(r=>r.json());
 assert.equal(list.connections.length,1);assert.equal(list.connections[0].login,'testbot');assert.equal(list.connections[0].botId,'200');
 // Choosing the known account and authorizing that same account connects.
 f.setIdentity({user_id:'200',login:'testbot'});
 assert.equal(result(await f.callback(await f.begin('owner',{login:'testbot'}))).get('botConnected'),'1');
}));
test('bot start needs no login at all — Twitch decides the account on its own page',async()=>fixture(async f=>{
 const p=await f.begin('owner',{login:''});assert.equal(p.response.status,302);assert.equal(p.target.origin,'https://id.twitch.tv');assert.equal(p.target.searchParams.get('force_verify'),'true');
 assert.equal(result(await f.callback(p)).get('botConnected'),'1');
 const list=await fetch(f.browser+ROOT+'?tenantId=a',{headers:{cookie:f.sessions.owner}}).then(r=>r.json());
 assert.equal(list.connections[0].login,'testbot');
}));

test('HearMeOut bot seat: the identical blank authorize on its own role, beside the existing bot, scoped to its tenant',async()=>fixture(async f=>{
 const listA=await fetch(f.browser+ROOT+'?tenantId=a',{headers:{cookie:f.sessions.owner}}).then(r=>r.json());
 assert.ok(listA.roles.some(r=>r.roleId==='hearmeout-bot'),'seat role is listed for its tenant');
 assert.equal((await f.begin('other',{tenantId:'b',role:'hearmeout-bot'})).response.status,403,'seat refuses a tenant it is not configured for');
 assert.equal(result(await f.callback(await f.begin())).get('botConnected'),'1');
 const p=await f.begin('owner',{role:'hearmeout-bot',login:''});
 assert.equal(p.target.origin,'https://id.twitch.tv');
 assert.equal(p.target.searchParams.get('scope'),'chat:read chat:edit user:read:chat user:write:chat user:bot');
 assert.equal(p.target.searchParams.get('force_verify'),'true');
 assert.equal(p.target.searchParams.get('redirect_uri'),'https://spmt.test/v1/onboarding/twitch/callback');
 f.setIdentity({user_id:'300',login:'hmobot'});
 assert.equal(result(await f.callback(p)).get('botConnected'),'1');
 const list=await fetch(f.browser+ROOT+'?tenantId=a',{headers:{cookie:f.sessions.owner}}).then(r=>r.json());
 const byRole=Object.fromEntries(list.connections.map(c=>[c.role,c]));
 assert.equal(byRole.bot.login,'testbot');assert.equal(byRole.bot.desired,true);
 assert.equal(byRole['hearmeout-bot'].login,'hmobot');assert.equal(byRole['hearmeout-bot'].desired,true);
 assert.notEqual(f.service.providerCredentials.get('a','twitch','200').state,'revoked','the seat authorize must not disturb the existing bot credential');
 assert.equal((await f.discover()).connections.filter(c=>c.desired).length,2,'both desired connections are discoverable for the runner');
 const res=await fetch(f.browser+ROOT+'?tenantId=a',{method:'POST',headers:{cookie:f.sessions.owner,origin:f.browser,'content-type':'application/json'},body:JSON.stringify({action:'disconnect',broadcasterId:'100',role:'hearmeout-bot'})});
 assert.equal(res.status,200);
 const after=await fetch(f.browser+ROOT+'?tenantId=a',{headers:{cookie:f.sessions.owner}}).then(r=>r.json());
 assert.equal(after.connections.find(c=>c.role==='hearmeout-bot').desired,false);
 assert.equal(after.connections.find(c=>c.role==='bot').desired,true,'seat disconnect leaves the generic bot desired');
}));

test('OAuth Console fleet GET returns programs, the canonical scope list and per-connection scopes',async()=>fixture(async f=>{
 const empty=await fetch(f.browser+ROOT+'?tenantId=a',{headers:{cookie:f.sessions.owner}}).then(r=>r.json());
 assert.ok(Array.isArray(empty.programs),'fleet GET carries the console programs');
 const byId=Object.fromEntries(empty.programs.map(p=>[p.id,p]));
 assert.deepEqual(empty.programs.map(p=>p.id),['streamweaver','hearmeout','nebula-arcade','discord-stream-hub','stellar-core','companion','mountainview'],'console programs are exactly MT\'s list, in order');
 for(const id of ['chat-gateway','restream-control'])assert.ok(!byId[id],'plumbing app is not a console program: '+id);
 for(const id of ['companion','mountainview']){assert.ok(byId[id],'program declared for '+id);assert.equal(byId[id].roleId,id);assert.equal(byId[id].needsBot,false);assert.deepEqual(byId[id].presetScopes,[]);}
 assert.equal(byId.streamweaver.roleId,'bot');assert.equal(byId.streamweaver.needsBot,true);assert.deepEqual(byId.streamweaver.presetScopes,['chat:read','chat:edit','user:read:chat','user:write:chat','user:bot']);assert.ok(Array.isArray(byId.streamweaver.broadcasterPresetScopes)&&byId.streamweaver.broadcasterPresetScopes.length>0);
 assert.equal(byId.hearmeout.roleId,'hearmeout-bot');assert.equal(byId.hearmeout.needsBot,true);assert.deepEqual(byId.hearmeout.presetScopes,['chat:read','chat:edit','user:read:chat','user:write:chat','user:bot']);
 assert.equal(byId['nebula-arcade'].roleId,'nebula-arcade');assert.equal(byId['nebula-arcade'].needsBot,false);assert.deepEqual(byId['nebula-arcade'].presetScopes,[]);
 assert.ok(Array.isArray(empty.twitchScopes),'fleet GET carries the canonical Twitch scope list');
 for(const scope of ['chat:read','clips:edit','channel:manage:redemptions','user:write:chat','whispers:read'])assert.ok(empty.twitchScopes.includes(scope),'canonical list carries '+scope);
 assert.equal(new Set(empty.twitchScopes).size,empty.twitchScopes.length,'canonical list has no duplicates');
 assert.equal(result(await f.callback(await f.begin())).get('botConnected'),'1');
 const list=await fetch(f.browser+ROOT+'?tenantId=a',{headers:{cookie:f.sessions.owner}}).then(r=>r.json());
 assert.deepEqual([...list.connections[0].scopes].sort(),['chat:read','chat:edit','user:read:chat','user:write:chat','user:bot'].sort(),'connection entry carries the stored credential scopes (the authority stores the set sorted)');
 assert.ok(list.broadcasters.every(b=>Array.isArray(b.scopes)),'broadcaster entries carry a scopes array');
}));

test('OAuth Console chosen scopes (preset-plus-one) round-trip through pending, callback validation and the stored credential',async()=>fixture(async f=>{
 const chosen=['chat:read','chat:edit','user:read:chat','user:write:chat','user:bot','clips:edit'];
 // The callback validates the CHOSEN set: the default identity, which
 // lacks clips:edit, is refused even though it satisfies the old union.
 const refused=await f.begin('owner',{scopes:chosen.join(',')});
 assert.equal(refused.response.status,302);assert.equal(refused.target.searchParams.get('scope'),chosen.join(' '),'the authorize URL carries exactly the chosen set');
 assert.match(result(await f.callback(refused)).get('botError'),/no longer valid/);
 assert.equal(f.service.providerCredentials.get('a','twitch','200'),undefined);
 f.setIdentity({scopes:chosen});
 const p=await f.begin('owner',{scopes:chosen.join(',')});
 assert.equal(p.target.searchParams.get('scope'),'chat:read chat:edit user:read:chat user:write:chat user:bot clips:edit');
 assert.equal(result(await f.callback(p)).get('botConnected'),'1');
 assert.deepEqual([...f.service.providerCredentials.get('a','twitch','200').scopes].sort(),[...chosen].sort(),'stored credential holds exactly the chosen set');
 const list=await fetch(f.browser+ROOT+'?tenantId=a',{headers:{cookie:f.sessions.owner}}).then(r=>r.json());
 assert.deepEqual([...list.connections[0].scopes].sort(),[...chosen].sort());
}));

test('OAuth Console start refuses an unknown scope by name',async()=>fixture(async f=>{
 const refused=await f.begin('owner',{scopes:'chat:read,not-a-real-scope'});
 assert.equal(refused.response.status,400);
 assert.match((await refused.response.json()).message,/not-a-real-scope/);
 const empty=await f.begin('owner',{scopes:''});
 assert.equal(empty.response.status,400);
}));

test('OAuth Console program role start is not refused by pin',async()=>fixture(async f=>{
 // nebula-arcade is a declared console program (roleId = its app id) with
 // no seat role and no env-pinned role: pin must let it through, and the
 // ordinary blank authorize completes on that role.
 const p=await f.begin('owner',{role:'nebula-arcade',login:''});
 assert.equal(p.response.status,302);assert.equal(p.target.origin,'https://id.twitch.tv');
 assert.equal(result(await f.callback(p)).get('botConnected'),'1');
 const list=await fetch(f.browser+ROOT+'?tenantId=a',{headers:{cookie:f.sessions.owner}}).then(r=>r.json());
 assert.equal(list.connections[0].role,'nebula-arcade');assert.equal(list.connections[0].login,'testbot');
 assert.deepEqual([...f.service.providerCredentials.get('a','twitch','200').scopes].sort(),['chat:read','chat:edit','user:read:chat','user:write:chat','user:bot'].sort(),'a scope-less program start keeps the default set');
}));
