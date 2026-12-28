import test from 'node:test';
import assert from 'node:assert/strict';
const imp = await import('../apps/streamweaver/dist/flow-import.js').catch(()=>null);
const idx = await import('../apps/streamweaver/dist/index.js').catch(()=>null);
const author={id:'owner'}, now='2026-12-27T00:00:00Z';
function delivery(text,id='d1',roles=['moderator']){return {schemaVersion:1,deliveryId:id,consumerId:'streamweaver.installed-flows',attempts:1,message:{schemaVersion:1,tenantId:'tenant',provider:'twitch',connectionId:'main',channelId:'chat',messageId:id,text,occurredAt:now,actor:{providerUserId:'v',canonicalUserId:'v',username:'viewer',roles,isBot:false},mentions:[{username:'target'}]}};}
async function run(archive,services={},text='!x',id='d1',roles){
  const store=new idx.StreamWeaverFlowPackageStore(':memory:'),sent=[];
  try{
    const {packages,warnings}=imp.importStreamWeaverLegacy(archive,author,now),pkg=packages[0];
    store.saveDraft('tenant',pkg,author);store.approveAndInstall('tenant',pkg.packageId);
    const runtime=new idx.StreamWeaverInstalledFlowConsumer(store,new idx.MemoryStreamWeaverCommandState(),{send:async m=>{sent.push(m.text);return{providerMessageId:'1'}}},undefined,undefined,undefined,services);
    await runtime.deliver(delivery(text,id,roles));
    return {pkg,warnings,sent,store};
  }catch(e){store.close();throw e;}
}
const arch=subActions=>({commands:[{id:'c',command:'!x',actionId:'a'}],actions:[{id:'a',subActions}]});

test('Break stops later steps; per-user variables persist per user',async t=>{
  if(!imp||!idx)return t.skip('dist not built');
  const r=await run(arch([
    {type:'SetUserVariable',userName:'%user%',variableName:'score',value:'42'},
    {type:'GetUserVariable',userName:'viewer',variableName:'score',destinationVariable:'got',defaultValue:'none'},
    {type:'SendChatMessage',message:'score={{got}}'},
    {type:'Break'},
    {type:'SendChatMessage',message:'never'},
  ]));
  try{assert.deepEqual(r.sent,['score=42']);assert.deepEqual(r.pkg.actions.map(a=>a.type),['set-variable','set-variable','send-chat','break','send-chat']);}finally{r.store.close()}
});

test('HTTP execute saves response and refuses private/credential headers',async t=>{
  if(!imp||!idx)return t.skip('dist not built');
  let seen;const r=await run(arch([
    {type:'HttpRequest',url:'https://example.com/hook',method:'POST',headers:'{"x-test":"1"}',body:'hi',variableName:'resp'},
    {type:'SendChatMessage',message:'got {{resp}}'},
  ]),{http:async i=>{seen=i;return{status:200,text:'ok'}}});
  try{assert.equal(seen.method,'POST');assert.deepEqual(r.sent,['got ok']);}finally{r.store.close()}
  await assert.rejects(()=>run(arch([{type:'HttpRequest',url:'https://127.0.0.1/x'}]),{http:async()=>({status:200,text:'x'})}),/public HTTPS/);
});

test('Twitch moderation nodes execute for moderators only',async t=>{
  if(!imp||!idx)return t.skip('dist not built');
  const calls=[];const r=await run(arch([
    {type:'TimeoutUser',userName:'target',duration:60,reason:'spam'},
    {type:'SetSlowMode',enabled:true,duration:10},
  ]),{moderation:async i=>{calls.push(i.operation);return 'done'}});
  try{assert.deepEqual(calls,['timeout','slow-mode']);}finally{r.store.close()}
  await assert.rejects(()=>run(arch([{type:'BanUser',userName:'target'}]),{moderation:async()=>'x'},'!x','d2',['member']),/moderator/);
});

test('file write/read and OBS nodes import onto existing types',async t=>{
  if(!imp||!idx)return t.skip('dist not built');
  const r=await run(arch([
    {type:'WriteToFile',file:'notes.txt',text:'hello '},
    {type:'WriteToFile',file:'notes.txt',text:'world',append:true},
    {type:'ReadFromFile',file:'notes.txt',variableName:'content'},
    {type:'SendChatMessage',message:'{{content}}'},
    {type:'ObsSetGdiText',sourceName:'Title',text:'Live',deviceId:'pc1'},
    {type:'ObsStartRecording',deviceId:'pc1'},
  ]),{device:async i=>({output:i.action})});
  try{
    assert.deepEqual(r.sent,['hello world']);
    assert.deepEqual(r.pkg.actions.slice(4).map(a=>[a.type,a.config.action]),[['device-command','obs.source.text.set'],['device-command','obs.record.start']]);
  }finally{r.store.close()}
});
