import assert from 'node:assert/strict';
import test from 'node:test';
import {createServer} from 'node:http';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import { DshLoungeProgramScheduler, dshLoungeBroadcastClock, DSH_LOUNGE_RECOMMENDED_RESTART_HOURS } from '../apps/discord-stream-hub/dist/lounge-program.js';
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
