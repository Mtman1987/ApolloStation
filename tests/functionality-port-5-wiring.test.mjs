import test from "node:test"; import assert from "node:assert/strict";
const dsh = await import("../apps/discord-stream-hub/dist/orphan-embed-cleanup.js").catch(()=>null);
const voice = await import("../apps/hearmeout/dist/voice-translate-tts.js").catch(()=>null);
test("DSH orphan startup executor deletes bounded orphans, keeps tracked", async (t) => {
  if (!dsh) return t.skip("dist not built");
  const deleted=[]; const msg=(id,title)=>({id,channelId:"c1",authorId:"bot1",authorBot:true,embeds:[{title}]});
  const r=await dsh.runDshOrphanCleanupStartup({credentialConfigured:true,botId:"bot1",channelIds:["c1","c1"],keepMessageIds:["keep"],
    scan:async()=>[msg("keep","x is now LIVE on Twitch"),msg("gone","COMMUNITY SPOTLIGHT"),msg("plain","hello")],
    deleteMessage:async(c,id)=>{deleted.push(id)}});
  assert.equal(r.status,"ready"); assert.deepEqual(deleted,["gone"]); assert.equal(r.deleted,1); assert.equal(r.kept,1);
  const off=await dsh.runDshOrphanCleanupStartup({credentialConfigured:false,channelIds:["c1"],keepMessageIds:[],scan:async()=>{throw Error("no scan")},deleteMessage:async()=>{}});
  assert.equal(off.status,"skipped-no-credential");
  const row=dsh.dshOrphanMessageFromDiscord("c1",{id:"9",author:{id:"b",bot:true},embeds:[{title:"T",footer:{text:"F"}}],components:[{components:[{custom_id:"link_twitch_account"}]}]});
  assert.deepEqual(row.componentCustomIds,["link_twitch_account"]); assert.equal(row.embeds[0].footerText,"F");
});
test("Voice room surface: wake trigger strips name, translate speech, fullscreen", (t) => {
  if (!voice) return t.skip("dist not built");
  const p=voice.planVoiceRoomSurface({text:"Athena, hola",wakeNames:["Athena"],sourceLanguage:"es",targetLanguage:"en",translatedText:"hello",ttsEnabled:true,isFullscreen:false,isExpanded:false,requestFullscreenSupported:true});
  assert.equal(p.trigger.triggered,true); assert.equal(p.speech.action,"speak-translated"); assert.equal(p.fullscreen.action,"expand-and-request");
});
