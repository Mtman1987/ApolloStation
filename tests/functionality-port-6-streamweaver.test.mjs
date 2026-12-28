import test from 'node:test';
import assert from 'node:assert/strict';
const imp = await import('../apps/streamweaver/dist/flow-import.js').catch(()=>null);
const code = await import('../apps/streamweaver/dist/flow-code.js').catch(()=>null);
const idx = await import('../apps/streamweaver/dist/index.js').catch(()=>null);
const author={id:'owner'}, now='2026-12-27T00:00:00Z';
const ctx={message:'!roll',args:[],userName:'Viewer',user:'viewer',targetUser:'',lastOutput:'',vars:{}};

test('flow code gains donor random/datetime/power with injectable sources', (t)=>{
  if(!code) return t.skip('dist not built');
  assert.equal(code.renderFlowCodeExpression('0 | random(1, 100)',{...ctx,random:()=>0}),'1');
  assert.equal(code.renderFlowCodeExpression('0 | random(1, 100)',{...ctx,random:()=>0.999}),'100');
  assert.throws(()=>code.renderFlowCodeExpression('0 | random(100, 1)',ctx),/random/);
  const at=new Date(2026,11,27,1,2,3).getTime();
  assert.equal(code.renderFlowCodeExpression('"" | datetime("YYYY-MM-DD HH:mm:ss")',{...ctx,nowMs:at}),'2026-12-27 01:02:03');
  assert.equal(code.renderFlowCodeExpression('2 | power(10)',ctx),'1024');
  assert.throws(()=>code.renderFlowCodeExpression('0 | power(-1)',ctx),/not finite/);
});

test('donor core variable nodes import onto set-variable, not execute-code placeholders', (t)=>{
  if(!imp) return t.skip('dist not built');
  const archive={commands:[{id:'c',command:'!roll',actionId:'a'}],actions:[{id:'a',subActions:[
    {type:'Comment',text:'roll then report'},
    {type:'RandomNumber',min:1,max:6,variableName:'roll'},
    {type:'MathOperation',operation:5,operand1:'%roll%',operand2:2,variableName:'squared'},
    {type:'StringOperation',operation:0,input:'rolled',variableName:'shout'},
    {type:'GetDateTime',format:'YYYY',variableName:'year'},
    {type:'GetGlobalVariable',variableName:'missing',destinationVariable:'fallback',defaultValue:'none'},
    {type:'SendChatMessage',message:'{{shout}} {{squared}} {{year}} {{fallback}}'},
  ]}]};
  const {packages,warnings}=imp.importStreamWeaverLegacy(archive,author,now), pkg=packages[0];
  assert.deepEqual(warnings,[]);
  assert.deepEqual(pkg.actions.map(a=>a.type),['wait','set-variable','set-variable','set-variable','set-variable','set-variable','send-chat']);
  assert.match(pkg.actions[1].config.value,/random\(1, 6\)/);
  assert.match(pkg.actions[2].config.value,/vars\.roll \| power\(2\)/);
  // Unsupported donor operations stay explicit migration placeholders.
  const bad=imp.importStreamWeaverLegacy({commands:[{id:'c',command:'!x',actionId:'a'}],actions:[{id:'a',subActions:[{type:'MathOperation',operation:99,operand1:1,operand2:2}]}]},author,now);
  assert.equal(bad.packages[0].actions[0].type,'execute-code');
  assert.match(bad.warnings[0].message,/Math Operation/);
});

test('imported donor variable workflow runs end to end in chat', async (t)=>{
  if(!imp||!idx) return t.skip('dist not built');
  const archive={commands:[{id:'c',command:'!calc',actionId:'a'}],actions:[{id:'a',subActions:[
    {type:'MathOperation',operation:'multiply',operand1:6,operand2:7,variableName:'answer'},
    {type:'StringOperation',operation:'uppercase',input:'answer',variableName:'label'},
    {type:'GetDateTime',format:'YYYY',variableName:'year'},
    {type:'SendChatMessage',message:'{{label}}={{answer}} in {{year}}'},
  ]}]};
  const store=new idx.StreamWeaverFlowPackageStore(':memory:'), sent=[];
  try{
    const pkg=imp.importStreamWeaverLegacy(archive,author,now).packages[0];
    store.saveDraft('tenant',pkg,author); store.approveAndInstall('tenant',pkg.packageId);
    const runtime=new idx.StreamWeaverInstalledFlowConsumer(store,new idx.MemoryStreamWeaverCommandState(),{send:async m=>{sent.push(m.text);return{providerMessageId:'1'}}});
    await runtime.deliver({schemaVersion:1,deliveryId:'d1',consumerId:runtime.id,attempts:1,message:{schemaVersion:1,tenantId:'tenant',provider:'twitch',connectionId:'main',channelId:'chat',messageId:'d1',text:'!calc',occurredAt:now,actor:{providerUserId:'v',canonicalUserId:'v',username:'viewer',roles:['member'],isBot:false},mentions:[]}});
    assert.deepEqual(sent,[`ANSWER=42 in ${new Date().getFullYear()}`]);
  }finally{store.close()}
});
