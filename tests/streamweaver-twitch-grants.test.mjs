import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SpmtStreamWeaverTwitchGrantSource, StreamWeaverProviderRuntime, StreamWeaverRuntimeSettingsStore, StreamWeaverFlowPackageStore, STREAMWEAVER_TWITCH_COMMAND_SCOPES, STREAMWEAVER_TWITCH_BROADCASTER_SCOPES } from "../apps/streamweaver/dist/index.js";
import { MemoryProviderCredentialSource, ProviderGrantBroker } from "../packages/provider-grants-core/dist/index.js";
import { SpmtApiError } from "../packages/sdk/dist/index.js";

test("Twitch commands request short-lived shared grants and never authorize captured writes", async () => {
  const requests=[];
  const broker={issueProviderGrant:async(...args)=>{requests.push(args);return{expiresAt:"2099-01-01T00:00:00Z",credential:{accessToken:"current-token",metadata:{clientId:"shared-client"}}};}};
  const readOnly=new SpmtStreamWeaverTwitchGrantSource(broker,()=>"100",false);
  assert.equal((await readOnly.getGrant({tenantId:"a",capability:"channel:manage"})).status,"unavailable");
  assert.equal(requests.length,0);
  const read=await readOnly.getGrant({tenantId:"a",capability:"followers:read"});
  assert.equal(read.broadcasterId,"100");assert.equal(read.moderatorId,"100");
  assert.deepEqual(requests[0],["a","twitch","100","followers:read",["moderator:read:followers"],300]);
  await readOnly.getGrant({tenantId:"a",capability:"users:read"});assert.deepEqual(requests[1][4],[]);
  assert.equal((await new SpmtStreamWeaverTwitchGrantSource(broker,()=>undefined,true).getGrant({tenantId:"a",capability:"channel:manage"})).status,"unavailable");
  const denied=new SpmtStreamWeaverTwitchGrantSource({issueProviderGrant:async()=>{throw new SpmtApiError(403,"denied");}},()=>"100",true);
  assert.equal((await denied.getGrant({tenantId:"a",capability:"channel:manage"})).status,"reauthorization-required");
});

test("every scope the broadcaster authorization asks for is a scope Twitch actually issues", () => {
  // The audit gate from the 2026-12-29 defect (SLICE-21): the invented
  // name "moderation:ban" in this map made id.twitch.tv refuse the
  // ENTIRE broadcaster authorization with
  // {"status":400,"message":"invalid scope requested: 'moderation:ban'"}.
  // The set below is Twitch's issued scope list, mirrored from the
  // twitch_oauth2 scope enum (twitch-rs, generated from Twitch's API
  // definitions), read 2026-12-29; the deprecated legacy names
  // (channel_subscriptions, user:edit:follows, whispers:edit) and the
  // OpenID Connect name (openid) are included so a future legitimate
  // use is not blocked by this gate — but any NEW name must be checked
  // against Twitch's list before it ships, which is what this test
  // exists to force.
  const twitchIssuedScopes = new Set([
    "analytics:read:extensions", "analytics:read:games", "bits:read",
    "channel:bot", "channel:edit:commercial", "channel:manage:ads",
    "channel:manage:broadcast", "channel:manage:clips", "channel:manage:extensions",
    "channel:manage:guest_star", "channel:manage:moderators", "channel:manage:polls",
    "channel:manage:predictions", "channel:manage:raids", "channel:manage:redemptions",
    "channel:manage:schedule", "channel:manage:videos", "channel:manage:vips",
    "channel:moderate", "channel:read:ads", "channel:read:charity",
    "channel:read:editors", "channel:read:goals", "channel:read:guest_star",
    "channel:read:hype_train", "channel:read:polls", "channel:read:predictions",
    "channel:read:redemptions", "channel:read:stream_key", "channel:read:subscriptions",
    "channel:read:vips", "chat:edit", "chat:read", "clips:edit",
    "editor:manage:clips", "moderation:read", "moderator:manage:announcements",
    "moderator:manage:automod", "moderator:manage:automod_settings",
    "moderator:manage:banned_users", "moderator:manage:blocked_terms",
    "moderator:manage:chat_messages", "moderator:manage:chat_settings",
    "moderator:manage:guest_star", "moderator:manage:shield_mode",
    "moderator:manage:shoutouts", "moderator:manage:suspicious_users",
    "moderator:manage:unban_requests", "moderator:manage:warnings",
    "moderator:read:automod_settings", "moderator:read:banned_users",
    "moderator:read:blocked_terms", "moderator:read:chat_messages",
    "moderator:read:chat_settings", "moderator:read:chatters",
    "moderator:read:followers", "moderator:read:guest_star",
    "moderator:read:moderators", "moderator:read:shield_mode",
    "moderator:read:shoutouts", "moderator:read:suspicious_users",
    "moderator:read:unban_requests", "moderator:read:vips",
    "moderator:read:warnings", "user:bot", "user:edit", "user:edit:broadcast",
    "user:manage:blocked_users", "user:manage:chat_color", "user:manage:whispers",
    "user:read:blocked_users", "user:read:broadcast", "user:read:chat",
    "user:read:email", "user:read:emotes", "user:read:follows",
    "user:read:moderated_channels", "user:read:subscriptions", "user:read:whispers",
    "user:write:chat", "whispers:read",
    "channel_subscriptions", "user:edit:follows", "whispers:edit", "openid",
  ]);
  for (const [capability, scopes] of Object.entries(STREAMWEAVER_TWITCH_COMMAND_SCOPES)) {
    for (const scope of scopes) assert.ok(twitchIssuedScopes.has(scope), `capability ${capability} asks for ${scope}, which Twitch does not issue`);
  }
  for (const scope of STREAMWEAVER_TWITCH_BROADCASTER_SCOPES) assert.ok(twitchIssuedScopes.has(scope), `broadcaster set asks for ${scope}, which Twitch does not issue`);
  assert.deepEqual(STREAMWEAVER_TWITCH_COMMAND_SCOPES["moderation:manage"], ["moderator:manage:banned_users"]);
  assert.ok(!STREAMWEAVER_TWITCH_BROADCASTER_SCOPES.includes("moderation:ban"));
});

test("scope-free provider reads still enforce the app, capability, tenant and identity grants",async()=>{
  const source=new MemoryProviderCredentialSource();
  source.put("a",{provider:"twitch",providerUserId:"100",accessToken:"shared-token",metadata:{},scopes:["chat:read"],expiresAt:"2099-01-01T00:00:00Z",allowedAppIds:["chat-gateway"],allowedCapabilities:["users:read"]});
  const broker=new ProviderGrantBroker(source);
  const request={schemaVersion:1,tenantId:"a",provider:"twitch",providerUserId:"100",requesterAppId:"chat-gateway",capabilityId:"users:read",requiredScopes:[]};
  assert.deepEqual((await broker.issue(request)).grantedScopes,[]);
  for(const patch of [{requesterAppId:"other"},{capabilityId:"channel:manage"},{tenantId:"b"},{providerUserId:"200"}])await assert.rejects(()=>broker.issue({...request,...patch}));
});

test("installed Twitch flows reach the selected broadcaster and record denied native actions as failures",async()=>{
  const dir=mkdtempSync(join(tmpdir(),"sw-twitch-runtime-")),path=join(dir,"runtime.sqlite"),requests=[],sent=[];
  const settings=new StreamWeaverRuntimeSettingsStore(path),flows=new StreamWeaverFlowPackageStore(path);
  settings.setTwitchBroadcaster("a","100");
  flows.install("a","mtman1987.followers");flows.install("a","mtman1987.settitle");
  const options={databasePath:path,allowAssistant:false,client:{request:async()=>{throw new Error("Unexpected identity lookup");}},egress:{send:async m=>{sent.push(m);return{providerMessageId:"output"};}},
    providerGrants:{issueProviderGrant:async(...args)=>{requests.push(args);return{expiresAt:"2099-01-01T00:00:00Z",credential:{accessToken:"secret-token",metadata:{clientId:"shared-client"}}};}},
    providerFetch:async(url,init)=>{assert.equal(new URL(url).searchParams.get("broadcaster_id"),"100");if(init.method==="PATCH"){assert.deepEqual(JSON.parse(init.body),{title:"New title"});return new Response(null,{status:204});}return Response.json({total:23});}};
  const delivery=(id,text)=>({schemaVersion:1,deliveryId:id,consumerId:"streamweaver.installed-flows",attempts:1,message:{schemaVersion:1,tenantId:"a",provider:"twitch",connectionId:"main",channelId:"captain",messageId:id,text,occurredAt:new Date().toISOString(),actor:{canonicalUserId:"captain",providerUserId:"100",username:"captain",isBot:false,roles:["broadcaster"]},mentions:[]}});
  let runtime=new StreamWeaverProviderRuntime(options);
  try{
    const consumer=runtime.consumers.find(c=>c.id==="streamweaver.installed-flows");
    await consumer.deliver(delivery("read","!followers"));assert.match(sent[0].text,/23 followers/);
    await assert.rejects(()=>consumer.deliver(delivery("denied","!settitle New title")),/does not allow live Twitch/);
    assert.equal(requests.length,1);assert.equal(flows.listRuns("a").find(r=>r.deliveryId==="denied").state,"failed");
    runtime.close();runtime=new StreamWeaverProviderRuntime({...options,allowProviderWrites:true});
    await runtime.consumers.find(c=>c.id==="streamweaver.installed-flows").deliver(delivery("write","!settitle New title"));
    assert.match(sent.at(-1).text,/Title updated: New title/);assert.equal(requests.at(-1)[3],"channel:manage");
  }finally{runtime.close();settings.close();flows.close();rmSync(dir,{recursive:true,force:true});}
});
