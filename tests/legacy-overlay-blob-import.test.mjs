import test from 'node:test';
import assert from 'node:assert/strict';
import {applyLegacyOverlayImport,createOverlayScene,importLegacyOverlayWorkspaceBlob,normalizeOverlayScenes,rollbackLegacyOverlayImport} from '../apps/spacemountain/dist/overlay-scenes.js';

// Donor shape: spmt-live overlay_workspaces.layout / WorkspaceOverlayLayoutV1.
// x/y are percentages; width/height are pixels on the 960x540 donor canvas.
const blob={
  enabled:true,
  widgets:[
    {id:'chat-tag-overlay',title:'ChatTag Overlay',kind:'chat',url:'https://chat-tag-new.fly.dev/overlay',visible:true,locked:false,interactive:false,x:72,y:66,width:360,height:220,opacity:1},
    {id:'dock-slot-1',title:'Dock 1',kind:'embed',url:'https://example.invalid/dock',visible:true,locked:true,interactive:true,interactionMode:'hybrid',hoverReveal:true,rotation:0,zIndex:5,parallaxEnabled:true,parallaxDepth:8,groupId:null,x:1,y:67,width:420,height:280,opacity:0.92},
    {id:'community-lounge-alerts',title:'SpaceMountain Alerts',kind:'alert',visible:true,locked:true,interactive:false,x:23,y:10,width:520,height:220,opacity:1,zIndex:290,durationMs:6500,accepts:['follow','raid'],role:'default-alerts'},
  ],
  workflows:[{id:'chat-tag-overlay',trigger:'ChatTag event',condition:'Player tagged',action:'Show overlay widget',destination:'ChatTag Overlay',enabled:true}],
};
const now='2027-01-02T00:00:00.000Z';

test('a real legacy blob imports disabled and validated as a versioned scene',()=>{
  const scene=importLegacyOverlayWorkspaceBlob(JSON.stringify(blob),{now});
  assert.equal(scene.schemaVersion,1);
  assert.match(scene.id,/^legacy-overlay-[0-9a-f]{8}$/);
  assert.equal(scene.canvasWidth,960);assert.equal(scene.canvasHeight,540);
  assert.deepEqual(scene.sources.map(s=>s.id),['chat-tag-overlay','dock-slot-1','community-lounge-alerts']);
  assert.deepEqual(scene.sources.map(s=>s.kind),['widget','widget','alert']);
  assert.ok(scene.sources.every(s=>s.visible===false&&s.config.legacyVisible===true));
  const chat=scene.sources[0];
  assert.equal(chat.x,72);assert.equal(chat.y,66);
  assert.equal(chat.width,37.5);assert.equal(chat.height,40.7407);
  assert.equal(chat.config.url,'https://chat-tag-new.fly.dev/overlay');
  assert.equal(chat.config.legacyKind,'chat');
  const dock=scene.sources[1];
  assert.equal(dock.interactive,true);assert.equal(dock.parallax,8);
  assert.equal(dock.config.interactionMode,'hybrid');assert.equal(dock.config.hoverReveal,true);
  const alerts=scene.sources[2];
  assert.deepEqual(alerts.config.legacyFields,{durationMs:6500,accepts:['follow','raid'],role:'default-alerts'});
  assert.equal(scene.legacyImport.source,'overlay-workspaces');
  assert.equal(scene.legacyImport.legacyEnabled,true);
  assert.deepEqual(scene.legacyImport.workflows,blob.workflows);
  assert.deepEqual(normalizeOverlayScenes([scene]),[scene]);
});

test('import patch appends without touching active outputs and re-import is a no-op',()=>{
  const existing=createOverlayScene('Live',now);
  const first=applyLegacyOverlayImport([existing],blob,{now});
  assert.equal(first.imported,true);
  assert.deepEqual(Object.keys(first.patch),['overlayScenes']);
  assert.equal(first.scenes.length,2);
  assert.equal(first.scenes[0].id,existing.id);
  const again=applyLegacyOverlayImport(first.scenes,blob,{now});
  assert.equal(again.imported,false);
  assert.equal(again.scenes.length,2);
  assert.throws(()=>applyLegacyOverlayImport(first.scenes,{...blob,enabled:false},{now,sceneId:first.scene.id}),/different content/);
});

test('rollback removes only the imported scene and nulls pointers naming it',()=>{
  const existing=createOverlayScene('Live',now);
  const {scenes,scene}=applyLegacyOverlayImport([existing],blob,{now});
  const {patch}=rollbackLegacyOverlayImport({overlayScenes:scenes,activePublicOverlaySceneId:existing.id,activePersonalOverlaySceneId:scene.id,activeOverlaySceneId:scene.id},scene.id);
  assert.deepEqual(patch.overlayScenes.map(s=>s.id),[existing.id]);
  assert.equal(patch.activePersonalOverlaySceneId,null);
  assert.equal(patch.activeOverlaySceneId,null);
  assert.equal('activePublicOverlaySceneId' in patch,false);
  assert.throws(()=>rollbackLegacyOverlayImport({overlayScenes:scenes},existing.id),/not created by legacy import/);
  assert.throws(()=>rollbackLegacyOverlayImport({overlayScenes:scenes},'missing'),/not found/);
});

test('invalid blobs are refused plainly instead of partially imported',()=>{
  assert.throws(()=>importLegacyOverlayWorkspaceBlob('{nope'),/not valid JSON/);
  assert.throws(()=>importLegacyOverlayWorkspaceBlob({enabled:'yes',widgets:[]}),/enabled is invalid/);
  assert.throws(()=>importLegacyOverlayWorkspaceBlob({enabled:true}),/widgets are invalid/);
  assert.throws(()=>importLegacyOverlayWorkspaceBlob({enabled:true,widgets:[{id:'a',kind:'mystery',x:0,y:0,width:100,height:100}]}),/kind is invalid/);
  assert.throws(()=>importLegacyOverlayWorkspaceBlob({enabled:true,widgets:[{id:'a',kind:'chat',url:'javascript:alert(1)',x:0,y:0,width:100,height:100}]}),/url is invalid/);
  assert.throws(()=>importLegacyOverlayWorkspaceBlob({enabled:true,widgets:[
    {id:'a',kind:'chat',x:0,y:0,width:100,height:100},
    {id:'a',kind:'chat',x:0,y:0,width:100,height:100},
  ]}),/IDs must be unique/);
  assert.throws(()=>importLegacyOverlayWorkspaceBlob({enabled:true,widgets:[{id:'a',kind:'chat',x:101,y:0,width:100,height:100}]}),/widget x is invalid/);
  assert.throws(()=>importLegacyOverlayWorkspaceBlob('x'.repeat(100001)),/too large/);
});
