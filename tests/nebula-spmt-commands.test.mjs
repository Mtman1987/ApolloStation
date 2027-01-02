import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import vm from 'node:vm';
import {NebulaArcadeProviderRuntime,NEBULA_ARCADE_GAMES,parseNebulaMessage,nebulaGuideReplies,SqliteNebulaArcadeActivityStore,SqliteNebulaGameInputStore,SqliteNebulaGameRuntimeStore,SqliteNebulaTagExperienceStore,isNebulaChannelOptedOut,NEBULA_ACTIVITY_JS,NebulaControlSurface,manifest as nebulaManifest} from '../apps/nebula-arcade/dist/index.js';
import {NEBULA_WIDGET_STAGE_JS} from '../apps/nebula-arcade/dist/game-widgets.js';
import {createNebulaArcadeSandboxHost} from '../apps/nebula-arcade/dist/nebula-arcade-sandbox-server.js';
const epoch=Date.UTC(2026,8,5,12),ids=['tag','quackverse','bingo','chatgarden','wordchain','wordstorm'];
function setup(gameIds=ids,xpReads={}){
 const dir=mkdtempSync(join(tmpdir(),'nebula-spmt-')),path=join(dir,'arcade.sqlite'),sent=[];
 const config={schemaVersion:1,revision:'test',tenants:[{tenantId:'tenant-a',pinUserId:'owner',channels:['chat-a','chat-b'].map(channelId=>({provider:'twitch',connectionId:'tw',channelId,stateChannelId:channelId,enabledGameIds:gameIds}))}]};
 const options={databasePath:path,config,publicOrigin:'https://spmt.example',client:{publishEvent:async()=>({}),awardXp:async()=>({}),getXpWallet:xpReads.getXpWallet??(async(tenantId,userId)=>({tenantId,userId,spendableXp:777,currentXp:777,lifetimeXp:999,totalXp:999,rank:2,level:4})),getXpLeaderboard:xpReads.getXpLeaderboard??(async tenantId=>[{tenantId,userId:'bob',displayName:'Bob',spendableXp:5,currentXp:5,lifetimeXp:1234,totalXp:1234,rank:1,level:4},{tenantId,userId:'alice',displayName:'Alice',spendableXp:777,currentXp:777,lifetimeXp:999,totalXp:999,rank:2,level:4}])},egress:{send:async item=>{sent.push(item);return{providerMessageId:String(sent.length)}}}};
 let runtime=new NebulaArcadeProviderRuntime(options),serial=0;
 const activity=new SqliteNebulaArcadeActivityStore(path),feed=new SqliteNebulaGameInputStore(path),games=new SqliteNebulaGameRuntimeStore(path);
 return {path,sent,activity,feed,games,async send(text,{user='alice',channel='chat-a',at=epoch,roles=['member'],sourceChannelId,isBot=false,canonical=true}={}){const id=String(++serial);await runtime.consumers[0].deliver({schemaVersion:1,deliveryId:id,consumerId:'nebula.arcade.provider-ingress',attempt:1,message:{schemaVersion:1,tenantId:'tenant-a',provider:'twitch',connectionId:'tw',channelId:channel,messageId:id,text,occurredAt:new Date(at).toISOString(),...(sourceChannelId?{sourceChannelId}:{}),actor:{providerUserId:user,...(canonical?{canonicalUserId:user}:{}),username:user,displayName:user,roles,isBot},mentions:[]}})},restart(){runtime.close();runtime=new NebulaArcadeProviderRuntime(options)},close(){runtime.close();activity.close();feed.close();games.close();rmSync(dir,{recursive:true,force:true})}};
}
test('only a complete leading spmt token enters Nebula; compact and spaced names share guides',()=>{
 for(const text of ['!join','!accept','!pack','!spmt join','orange is my favorite','spmtpack','try spmt help'])assert.equal(parseNebulaMessage(text),null,text);
 assert.deepEqual(parseNebulaMessage('spmt join'),{body:'join',gameId:undefined,command:'join',args:[]});
 assert.deepEqual(parseNebulaMessage('SPMT word chain join'),parseNebulaMessage('spmt word chain join'));
 assert.deepEqual(nebulaGuideReplies('SPMT help',['wordchain'],'https://spmt.example'),nebulaGuideReplies('spmt help',['wordchain'],'https://spmt.example'));
 for(const game of NEBULA_ARCADE_GAMES)for(const name of [game.id,game.name,game.name.replaceAll(' ','-'),game.name.replaceAll(' ','_')])for(const command of ['help','rules','commands','join'])assert.equal(parseNebulaMessage(`SPMT ${name} ${command}`).gameId,game.id);
 for(const name of ['tag','chattag','chat tag','chat-tag'])assert.deepEqual(nebulaGuideReplies(`spmt ${name} rules`,[], 'https://spmt.example'),nebulaGuideReplies('spmt tag rules',[],'https://spmt.example'));
 assert.deepEqual(parseNebulaMessage('@spmt join'),{body:'join',gameId:'tag',command:'join',args:[]});
 assert.deepEqual(parseNebulaMessage('@spmt tag @alice'),{body:'tag @alice',gameId:'tag',command:'tag',args:['@alice']});
 assert.equal(parseNebulaMessage('spmt tag @alice').command,'tag');
});
test('global help and rules list active games and link the full guide',()=>{
 const help=nebulaGuideReplies('spmt help',['wordchain','quackverse'],'https://spmt.example');assert.equal(help.length,4);assert.ok(help.some(line=>/^Word Chain:/.test(line)));assert.match(help.join(" "),/spmt join/);assert.match(help.at(-1),/https:\/\/spmt.example\/apps\/nebula-arcade\?view=commands/);assert.deepEqual(help,nebulaGuideReplies('spmt commands',['wordchain','quackverse'],'https://spmt.example'));assert.doesNotMatch(help.join(' '),/Tag:/);
});
test('ordinary chat updates presence without playing or waking the box; prefixed joined answers play',async()=>{
 const s=setup();try{await s.send('spmt word chain join');const n=s.feed.list('tenant-a').length;
 for(const text of ['!pack','!join','!accept','orange is the new black'])await s.send(text,{at:epoch+31000});
 assert.equal(s.feed.list('tenant-a').length,n);assert.equal(s.activity.snapshot('tenant-a','chat-a',['wordchain'],ids,epoch+31000).visible,false);
 await s.send('spmt orange',{at:epoch+32000});assert.deepEqual(s.feed.list('tenant-a').at(-1).gameIds,['chatgarden','wordchain','wordstorm']);
 await s.send('spmt pack',{at:epoch+33000});assert.deepEqual(s.feed.list('tenant-a').at(-1).gameIds,['quackverse']);
 await s.send('spmt',{at:epoch+34000});assert.equal(s.activity.snapshot('tenant-a','chat-a',[],ids,epoch+63999).visible,true);assert.equal(s.activity.snapshot('tenant-a','chat-a',[],ids,epoch+64000).visible,false);
 await s.send('spmt',{at:epoch+70000,isBot:true});assert.equal(s.activity.snapshot('tenant-a','chat-a',[],ids,epoch+70000).visible,false);
 }finally{s.close()}
});
test('one enrollment survives restart across chats; leaving the pool removes membership everywhere',async()=>{
 const s=setup();try{for(const user of ['alice','bob','carol'])await s.send('spmt wordchain join',{user});
 assert.equal(s.activity.snapshot('tenant-a','chat-a',['wordchain'],ids,epoch).games[0].players,3);
 const n=s.feed.list('tenant-a').length;await s.send('spmt orange',{user:'stranger'});assert.equal(s.feed.list('tenant-a').length,n);
 s.restart();await s.send('spmt orange',{channel:'chat-b'});assert.equal(s.feed.list('tenant-a').length,n+1);assert.equal(s.activity.snapshot('tenant-a','chat-b',['wordchain'],ids,epoch).games[0].players,1);
 await s.send('spmt wordchain leave');await s.send('spmt orange');assert.equal(s.feed.list('tenant-a').at(-1).gameIds.includes('wordchain'),false);
 await s.send('spmt leave');assert.match(s.sent.at(-1).text,/left.*pool/i);s.restart();const after=s.feed.list('tenant-a').length;await s.send('spmt orange',{channel:'chat-b'});assert.equal(s.feed.list('tenant-a').length,after);
 assert.equal(s.activity.snapshot('tenant-a','chat-a',['wordchain'],ids,epoch).games[0].players,2);assert.equal(s.activity.snapshot('tenant-a','chat-b',['wordchain'],ids,epoch).games[0].players,0);
 }finally{s.close()}
});
test('bare numbered reply selects a pending start/stop choice',async()=>{
 const s=setup(['wordchain','wordstorm']);try{await s.send('spmt stop',{roles:['moderator']});assert.match(s.sent.at(-1).text,/1 for Word Chain/);await s.send('1',{roles:['moderator'],at:epoch+1000});assert.match(s.sent.at(-1).text,/Word Chain accepted stop/i);s.sent.length=0;await s.send('spmt wordchain join');assert.match(s.sent.at(-1).text,/not active|stopped/i);
 }finally{s.close()}
});
test('global guides bypass Tag and stopped games are excluded without falling into another game',async()=>{
 const s=setup();try{await s.send('spmt help');assert.ok(s.sent.some(item=>/Word Chain:/.test(item.text)));assert.ok(s.sent.every(item=>item.text.length<=440));await s.send('spmt chat garden stop',{roles:['moderator']});s.sent.length=0;await s.send('spmt rules');assert.doesNotMatch(s.sent.map(item=>item.text).join(' '),/Chat Garden:/);const n=s.feed.list('tenant-a').length;await s.send('spmt grow');assert.match(s.sent.at(-1).text,/not active/);assert.equal(s.feed.list('tenant-a').length,n);
 }finally{s.close()}
});
test('channel opt-out blocks all twenty games, help and activity durably',async()=>{
 const all=NEBULA_ARCADE_GAMES.map(g=>g.id),s=setup(all);try{await s.send('spmt optout',{roles:['moderator']});assert.match(s.sent.at(-1).text,/opted out/i);s.restart();const n=s.sent.length;for(const id of all)await s.send(`spmt ${id} join`);for(const cmd of ['help','commands','rules','orange','pack'])await s.send(`spmt ${cmd}`);assert.equal(s.sent.length,n);assert.deepEqual(s.feed.list('tenant-a'),[]);assert.equal(s.activity.snapshot('tenant-a','chat-a',[],all,epoch).visible,false);await s.send('spmt wordchain join',{channel:'chat-b'});assert.equal(s.feed.list('tenant-a').length,1);
 }finally{s.close()}
});
test('opt-out works without Tag and shared-chat source opt-outs do not disable the destination',async()=>{
 const s=setup(['wordchain']);try{await s.send('spmt optout');assert.doesNotMatch(s.sent.at(-1).text,/channel has opted out/i);await s.send('spmt optout',{roles:['moderator'],sourceChannelId:'source-a'});const policy=new SqliteNebulaTagExperienceStore(s.path);try{assert.equal(isNebulaChannelOptedOut(policy,'tenant-a','source-a'),true);assert.equal(isNebulaChannelOptedOut(policy,'tenant-a','chat-a'),false);assert.equal(isNebulaChannelOptedOut(policy,'tenant-b','source-a'),false)}finally{policy.close()}
 await s.send('spmt wordchain join',{sourceChannelId:'source-a'});assert.equal(s.feed.list('tenant-a').length,0);await s.send('spmt wordchain join');assert.equal(s.feed.list('tenant-a').length,1);
 }finally{s.close()}
});
test('HTTP guides expose all games, optional activity mixes persist, and opted-out actions are blocked',async()=>{
 const s=setup();const host=createNebulaArcadeSandboxHost({databasePath:s.path,tenantId:'tenant-a',channelId:'chat-a',host:'127.0.0.1',port:0});try{await host.listen();const origin=`http://127.0.0.1:${host.server.address().port}`;for(const view of ['rules','commands']){const html=await(await fetch(`${origin}/apps/nebula-arcade?view=${view}`)).text();for(const game of NEBULA_ARCADE_GAMES)assert.match(html,new RegExp(`id="${game.id}"`))}
 for(const [id,activityBox]of [['public',true],['personal',false]]){const r=await fetch(`${origin}/v1/nebula/game-mixes`,{method:'POST',headers:{origin,'content-type':'application/json'},body:JSON.stringify({id,name:id,activityBox,gameIds:['wordchain','chatgarden']})});assert.equal(r.status,200);assert.equal((await r.json()).mix.activityBox,activityBox);const page=await(await fetch(`${origin}/overlay/game-mix/${id}`)).text();assert.equal(page.includes('<aside id="nebula-activity"'),activityBox)}
 await s.send('spmt wordchain join',{at:Date.now()});const state=await(await fetch(`${origin}/v1/nebula/game-mix-state?mix=public`)).json();assert.equal(state.activity.games.find(g=>g.id==='wordchain').players,1);new vm.Script(await(await fetch(`${origin}/assets/nebula-game-mix.js`)).text());
 await s.send('spmt wordchain stop',{roles:['moderator'],at:Date.now()+1});await s.send('spmt chatgarden stop',{roles:['moderator'],at:Date.now()+2});const stopped=await(await fetch(`${origin}/v1/nebula/game-mix-state?mix=public`)).json();assert.deepEqual(stopped.visibleGameIds,[]);
 await s.send('spmt optout',{roles:['moderator']});for(const game of NEBULA_ARCADE_GAMES){const r=await fetch(`${origin}/v1/nebula/game-actions`,{method:'POST',headers:{origin,'content-type':'application/json'},body:JSON.stringify({gameId:game.id,action:'join',username:'alice'})});assert.equal(r.status,403,game.id)}
 }finally{await host.close();s.close()}
});
test('activity box expires without another poll and restarts its timer on another spmt',()=>{
 let now=0,task;const box={hidden:true,querySelector:()=>({replaceChildren(){}})};const window={};vm.runInNewContext(NEBULA_ACTIVITY_JS,{window,document:{getElementById:()=>box},Date:{now:()=>now},clearTimeout(){task=undefined},setTimeout(fn,delay){task={fn,delay}}});window.renderNebulaActivity({remainingMs:30000,games:[]});assert.equal(box.hidden,false);now=25000;window.renderNebulaActivity({remainingMs:30000,games:[]});assert.equal(task.delay,30000);now=55000;task.fn();assert.equal(box.hidden,true);
});
test('Bingo overlay stays hidden until SPMT Bingo activity, then auto-hides after 30 seconds',()=>{
 const listeners={},frames=[{dataset:{game:'bingo'},contentWindow:{postMessage(){}},hidden:false}],parent={postMessage(){}},selector={value:'auto',addEventListener(){}},output={dataset:{},textContent:''};let timer;
 vm.runInNewContext(NEBULA_WIDGET_STAGE_JS,{window:{parent,addEventListener(type,fn){listeners[type]=fn}},document:{body:{dataset:{simulation:'true'}},querySelectorAll:()=>frames,getElementById:id=>id==='game-select'?selector:output},location:{origin:'https://spmt.example'},setTimeout(fn,delay){timer={fn,delay};return 1},clearTimeout(){timer=undefined}});
 listeners.message({source:frames[0].contentWindow,data:{type:'spmt.nebula.ready'}});assert.equal(frames[0].hidden,true);
 listeners.message({source:parent,origin:'https://spmt.example',data:{type:'spmt.simulation.arcade',inputs:[{id:'b1',gameIds:['bingo'],message:'spmt bingo card'}],tabletop:{bingo:{phrases:[]}}}});assert.equal(frames[0].hidden,false);assert.equal(timer.delay,30000);timer.fn();assert.equal(frames[0].hidden,true);
});
test('Word Chain widget bridge accepts only SPMT-prefixed answers and strips the prefix',()=>{
 const delivered=[],listeners={},frame={dataset:{game:'wordchain'},contentWindow:{postMessage(value){delivered.push(value)}},hidden:true};const parent={postMessage(){}},selector={value:'auto',addEventListener(){}},output={dataset:{},textContent:''};vm.runInNewContext(NEBULA_WIDGET_STAGE_JS,{window:{parent,addEventListener(type,fn){listeners[type]=fn}},document:{body:{dataset:{simulation:'true'}},querySelectorAll:()=>[frame],getElementById:id=>id==='game-select'?selector:output},location:{origin:'https://spmt.example'},setTimeout(){},clearTimeout(){}});
 listeners.message({source:frame.contentWindow,data:{type:'spmt.nebula.ready'}});
 listeners.message({source:parent,origin:'https://spmt.example',data:{type:'spmt.simulation.arcade',inputs:['spmt orange','spmt word chain elephant','!pack','orange is my favorite'].map((message,index)=>({id:String(index),gameIds:['wordchain'],message}))}});assert.deepEqual(delivered.map(item=>item.input.message),['orange','elephant']);
});


test('advertised continuation-game verbs preserve their payloads for the game input feed',async()=>{
 const s=setup(['chatgarden','colorsymphony','emojirain','memorylane','phraseguess','rhythmpulse','wordchain','wordstorm']);
 try{
  for(const game of ['wordchain','wordstorm','chatgarden','colorsymphony','emojirain','memorylane','phraseguess','rhythmpulse'])await s.send(`spmt ${game} join`);
  const before=s.feed.list('tenant-a').length;
  for(const command of ['spmt wordchain chain orange','spmt wordstorm storm galaxy','spmt chatgarden garden rose','spmt colorsymphony symphony blue','spmt emojirain rain 🎉','spmt memorylane memory summer camp','spmt phraseguess phrase open sesame','spmt rhythmpulse rhythm heartbeat'])await s.send(command);
  const inputs=s.feed.list('tenant-a').slice(before);
  assert.equal(inputs.length,8);
  assert.deepEqual(inputs.map(input=>input.gameIds[0]),['wordchain','wordstorm','chatgarden','colorsymphony','emojirain','memorylane','phraseguess','rhythmpulse']);
  assert.ok(inputs.every(input=>!/^Unsupported /.test(input.message)));
 }finally{s.close()}
});
test('continuation widget aliases are stripped while preserving the submitted game payload',()=>{
 const delivered=[],listeners={},frames=['wordchain','wordstorm','chatgarden','colorsymphony','emojirain','memorylane','phraseguess','rhythmpulse'].map(game=>({dataset:{game},contentWindow:{postMessage(value){delivered.push({game,...value})}},hidden:true}));
 const parent={postMessage(){}},selector={value:'auto',addEventListener(){}},output={dataset:{},textContent:''};
 vm.runInNewContext(NEBULA_WIDGET_STAGE_JS,{window:{parent,addEventListener(type,fn){listeners[type]=fn}},document:{body:{dataset:{simulation:'true'}},querySelectorAll:()=>frames,getElementById:id=>id==='game-select'?selector:output},location:{origin:'https://spmt.example'},setTimeout(){},clearTimeout(){}});
 for(const frame of frames)listeners.message({source:frame.contentWindow,data:{type:'spmt.nebula.ready'}});
 const commands=['spmt wordchain chain orange','spmt wordstorm storm galaxy','spmt chatgarden garden rose','spmt colorsymphony symphony blue','spmt emojirain rain 🎉','spmt memorylane memory summer camp','spmt phraseguess phrase open sesame','spmt rhythmpulse rhythm heartbeat'];
 listeners.message({source:parent,origin:'https://spmt.example',data:{type:'spmt.simulation.arcade',inputs:commands.map((message,index)=>({id:String(index),gameIds:[['wordchain','wordstorm','chatgarden','colorsymphony','emojirain','memorylane','phraseguess','rhythmpulse'][index]],message}))}});
 assert.deepEqual(delivered.map(item=>item.input.message),['orange','galaxy','rose','blue','🎉','summer camp','open sesame','heartbeat']);
});

test('points and leaderboard read the canonical SPMT XP projection, never local Game Points',async()=>{
 const calls=[];
 const s=setup(ids,{getXpWallet:async(tenantId,userId)=>{calls.push(['wallet',tenantId,userId]);return{tenantId,userId,spendableXp:777,currentXp:777,lifetimeXp:999,totalXp:999,rank:2,level:4}},getXpLeaderboard:async(tenantId,limit)=>{calls.push(['leaderboard',tenantId,limit]);return[{tenantId,userId:'bob',displayName:'Bob',spendableXp:5,currentXp:5,lifetimeXp:1234,totalXp:1234,rank:1,level:4},{tenantId,userId:'alice',displayName:'Alice',spendableXp:777,currentXp:777,lifetimeXp:999,totalXp:999,rank:2,level:4}]}});
 try{
  await s.send('spmt wordchain join');
  const state=s.games.get('tenant-a');state.players['spmt:alice'].gamePointsBalance=31337;state.players['spmt:alice'].lifetimeEarned=31337;s.games.put('tenant-a',state);
  await s.send('spmt points');assert.match(s.sent.at(-1).text,/777 SPMT XP · lifetime 999 · rank #2 · level 4/);assert.doesNotMatch(s.sent.at(-1).text,/31337|Game Points/);
  await s.send('spmt leaderboard');assert.match(s.sent.at(-1).text,/1\. Bob: 1234 XP \| 2\. Alice: 999 XP/);assert.doesNotMatch(s.sent.at(-1).text,/31337|GP/);
  assert.deepEqual(calls,[['wallet','tenant-a','alice'],['leaderboard','tenant-a',5]]);
  await s.send('spmt score');assert.doesNotMatch(s.sent.at(-1).text,/SPMT XP/);
 }finally{s.close()}
});
test('unlinked identity and failed canonical reads are plainly unavailable with no local fallback',async()=>{
 const s=setup(ids,{getXpWallet:async()=>{throw new Error('projection down')},getXpLeaderboard:async()=>{throw new Error('projection down')}});
 try{
  await s.send('spmt wordchain join');
  const state=s.games.get('tenant-a');state.players['spmt:alice'].gamePointsBalance=4242;s.games.put('tenant-a',state);
  await s.send('spmt points',{canonical:false});assert.match(s.sent.at(-1).text,/unavailable until this chat identity is linked/);assert.doesNotMatch(s.sent.at(-1).text,/4242/);
  await s.send('spmt points');assert.match(s.sent.at(-1).text,/SPMT XP is unavailable right now/);assert.doesNotMatch(s.sent.at(-1).text,/4242/);
  await s.send('spmt pleader');assert.match(s.sent.at(-1).text,/SPMT XP leaderboard is unavailable right now/);assert.doesNotMatch(s.sent.at(-1).text,/4242/);
 }finally{s.close()}
});
test('control profile wallet is the canonical SPMT projection or plainly null, and xp:read is declared',async()=>{
 assert.ok(nebulaManifest.requiredScopes.includes('xp:read'));
 const dir=mkdtempSync(join(tmpdir(),'nebula-xp-control-')),path=join(dir,'arcade.sqlite');
 try{
  const player={userId:'alice',username:'alice',displayName:'Alice',moderator:false};
  const withClient=new NebulaControlSurface({databasePath:path,tenantId:'tenant-a',channelId:'chat-a',client:{getXpWallet:async(tenantId,userId)=>({tenantId,userId,spendableXp:777,currentXp:777,lifetimeXp:999,totalXp:999,rank:2,level:4})}});
  const state=await withClient.handle('GET','state',{},player);
  assert.equal(state.wallet.spendableXp,777);assert.equal(state.wallet.lifetimeXp,999);assert.equal(state.wallet.source,'spmt-projection');assert.equal(state.wallet.gamePointsBalance,undefined);
  const noClient=new NebulaControlSurface({databasePath:path,tenantId:'tenant-a',channelId:'chat-a'});
  assert.equal((await noClient.handle('GET','state',{},player)).wallet,null);withClient.close();noClient.close();
 }finally{rmSync(dir,{recursive:true,force:true})}
});
