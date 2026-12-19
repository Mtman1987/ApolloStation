import assert from 'node:assert/strict';
import test from 'node:test';
import {createServer} from 'node:http';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import { DshLoungeProgramScheduler, dshLoungeBroadcastClock, dshLoungeAutoSpotlight, DSH_LOUNGE_AUTO_SPOTLIGHT_SECONDS, DSH_LOUNGE_RECOMMENDED_RESTART_HOURS } from '../apps/discord-stream-hub/dist/lounge-program.js';
import {DshLoungeOverlayWeb} from '../apps/discord-stream-hub/dist/lounge-overlay.js';

const base={schemaVersion:1,tenantId:'tenant',channel:{providerUserId:'system:spacemountainlive',twitchLogin:'spacemountainlive',displayName:'SpaceMountainLive'},mode:'lounge',headline:'Community Lounge',features:[{id:'live',kind:'creator',title:'Live Now',detail:'Creator is live'},{id:'event',kind:'event',title:'Event',detail:'Tonight'},{id:'game',kind:'nebula',title:'Nebula',detail:'Play now'}],raidReturnPending:false,pileIds:[],updatedAt:'2026-09-17T00:00:00.000Z'};

test('Lounge clock defaults below Restream 24 hour maintenance recommendation',()=>{
 const clock=dshLoungeBroadcastClock('2026-09-17T00:00:00.000Z','2026-09-17T23:40:00.000Z');
 assert.equal(clock.targetHours,DSH_LOUNGE_RECOMMENDED_RESTART_HOURS);assert.equal(clock.warning,true);assert.equal(clock.due,false);
 assert.equal(dshLoungeBroadcastClock('2026-09-17T00:00:00.000Z','2026-09-17T23:46:00.000Z').due,true);
});

test('Raid and maintenance states override the ordinary Lounge rotation',()=>{
 const scheduler=new DshLoungeProgramScheduler();
 const normal=scheduler.select(base,'2026-09-17T01:00:00.000Z');assert.equal(normal.priority,'normal');
 const raid=scheduler.select({...base,mode:'raid-pile',headline:'Raid Pile incoming'},'2026-09-17T01:00:00.000Z');assert.equal(raid.priority,'raid');assert.equal(raid.mode,'raid-pile');
 const clock=dshLoungeBroadcastClock('2026-09-16T00:00:00.000Z','2026-09-17T01:00:00.000Z');
 const maintenance=scheduler.select(base,'2026-09-17T01:00:00.000Z',clock);assert.equal(maintenance.priority,'maintenance');assert.equal(maintenance.mode,'maintenance');
});


test('Lounge main panel embeds Spotlight via Twitch player and music via YouTube, placeholders when idle',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'dsh-lounge-overlay-')),overlay=new DshLoungeOverlayWeb(join(dir,'state.sqlite')),server=createServer(async(req,res)=>{const url=new URL(req.url,'http://local');if(!await overlay.handle(req,res,url)){res.writeHead(404);res.end();}});
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(async()=>{overlay.close();await new Promise(resolve=>server.close(resolve));rmSync(dir,{recursive:true,force:true})});
 const base='http://127.0.0.1:'+server.address().port,response=await fetch(base+'/apps/discord-stream-hub/overlay/lounge?tenant=tenant'),html=await response.text();
 assert.equal(response.status,200);
 // Wave 1C: Twitch/YouTube serve their own embeds; no HearMeOut capture iframes.
 assert.match(html,/id="spotlightFrame"/);assert.match(html,/player\.twitch\.tv/);assert.match(html,/id="spotlightPlaceholder"/);
 assert.match(html,/id="musicPlaceholder"/);assert.match(html,/youtube\.com\/iframe_api/);
 assert.doesNotMatch(html,/src="\/spotlight-media\/player"|src="\/lounge-media\/player"|src="\/watch\?/);
 assert.doesNotMatch(html,/streamweaver-new\.fly\.dev|spotlight-lab\/player|new Twitch\.Player/);
 const state=await (await fetch(base+'/apps/discord-stream-hub/api/lounge/state?tenant=tenant')).json();
 assert.equal(state.media.music.nowPlaying,null);assert.equal(state.media.spotlight.current,null);
 assert.equal(state.media.movie.playbackEnabled,false);
});
test('Lounge presentation layer: avatar video, status strip, marquee, BRB card (Wave 2B)',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'dsh-lounge-overlay-2b-')),overlay=new DshLoungeOverlayWeb(join(dir,'state.sqlite')),server=createServer(async(req,res)=>{const url=new URL(req.url,'http://local');if(!await overlay.handle(req,res,url)){res.writeHead(404);res.end();}});
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(async()=>{overlay.close();await new Promise(resolve=>server.close(resolve));rmSync(dir,{recursive:true,force:true})});
 const base='http://127.0.0.1:'+server.address().port,html=await (await fetch(base+'/apps/discord-stream-hub/overlay/lounge?tenant=spacemountainlive')).text();
 // Donor idle/talking clips are CDN-referenced, never copied onto the node.
 assert.match(html,/id="stellaVideo"/);assert.match(html,/cdn\.jsdelivr\.net\/gh\/Mtman1987\/streamweaver@main\/public\/avatars/);
 assert.match(html,/id="stripHost"/);assert.match(html,/id="liveLabel"/);
 assert.match(html,/id="marqueeTrack"/);assert.match(html,/POWERED BY/);
 assert.match(html,/id="brbCard"/);assert.match(html,/BE RIGHT BACK/);
 assert.match(html,/gesture-wave/);
 const state=await (await fetch(base+'/apps/discord-stream-hub/api/lounge/state?tenant=spacemountainlive')).json();
 assert.equal(state.media.presentation.brb.active,false);
 assert.equal(state.host.persistent,'idle');
});

test('program rotates only slots with a real matching feature, never invented headlines',()=>{
 const scheduler=new DshLoungeProgramScheduler();
 // base has creator + event (+ nebula, which no slot maps to): only
 // live-creators (75s) and events (60s) may rotate, in that order.
 const seen=new Set();
 for(let s=0;s<135;s++){
  const sel=scheduler.select(base,new Date(Date.parse('2026-09-17T01:00:00.000Z')+s*1000).toISOString());
  seen.add(sel.slot.id);
  assert.ok(sel.feature,'every rotated slot carries its real feature');
  assert.equal(sel.headline,sel.slot.title);
 }
 assert.deepEqual([...seen].sort(),['events','live-creators']);
 // A lone creator does not back raid-pile/partners/message/stella slots.
 const lone={...base,features:[base.features[0]]};
 for(let s=0;s<300;s+=15){
  const sel=scheduler.select(lone,new Date(Date.parse('2026-09-17T01:00:00.000Z')+s*1000).toISOString());
  assert.equal(sel.slot.id,'live-creators');assert.equal(sel.feature.id,'live');
 }
 // The pile feature backs raid-pile, not message-board; other messages
 // back message-board, not stella-chat.
 const pile={...base,features:[{id:'raid-pile',kind:'message',title:'Raid Pile: 2 creators'}]};
 assert.equal(scheduler.select(pile,'2026-09-17T01:00:00.000Z').slot.id,'raid-pile');
 const msg={...base,features:[{id:'checkins',kind:'message',title:'3 check-ins in the Lounge'}]};
 assert.equal(scheduler.select(msg,'2026-09-17T01:00:00.000Z').slot.id,'message-board');
});

test('program with no matching feature falls back to the state headline, no slot',()=>{
 const scheduler=new DshLoungeProgramScheduler();
 const empty=scheduler.select({...base,features:[]},'2026-09-17T01:00:00.000Z');
 assert.equal(empty.headline,'Community Lounge');assert.equal(empty.slot,undefined);
 assert.equal(empty.feature,undefined);assert.equal(empty.index,undefined);assert.equal(empty.endsAt,undefined);
 // A real feature no slot maps to (nebula) still surfaces, uninvented.
 const nebula=scheduler.select({...base,features:[base.features[2]]},'2026-09-17T01:00:00.000Z');
 assert.equal(nebula.headline,'Community Lounge');assert.equal(nebula.slot,undefined);
 assert.equal(nebula.feature.id,'game');
});

test('auto-spotlight picks only real live creators, muted and rotating, when main is idle',()=>{
 const live=(login,title)=>({id:'live:'+login,kind:'creator',title:title??(login+' is LIVE'),url:'https://twitch.tv/'+login});
 const state={...base,features:[
  live('creatorone'),live('creatortwo'),
  live('shouted','Shoutout: shouted'),
  {id:'checkin:1',kind:'partner',title:'Partner checked in',url:'https://twitch.tv/checkedin'},
  live('spacemountainlive'),
  live('creatorone'),
 ]};
 const t0='2026-09-17T01:00:00.000Z';
 const first=dshLoungeAutoSpotlight(state,t0);
 assert.equal(first.muted,true);assert.ok(['creatorone','creatortwo'].includes(first.twitchLogin));
 assert.equal(first.url,'https://twitch.tv/'+first.twitchLogin);
 const next=dshLoungeAutoSpotlight(state,new Date(Date.parse(t0)+DSH_LOUNGE_AUTO_SPOTLIGHT_SECONDS*1000).toISOString());
 assert.notEqual(next.twitchLogin,first.twitchLogin,'rotates to the other live creator');
 assert.equal(dshLoungeAutoSpotlight(state,t0,false),undefined,'not idle: no auto-spotlight');
 assert.equal(dshLoungeAutoSpotlight({...base,features:[]},t0),undefined,'nobody live: none invented');
});
