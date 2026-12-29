import assert from 'node:assert/strict';
import test from 'node:test';
import {request as httpRequest} from 'node:http';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createSpmtService} from '../apps/spmt-service/dist/index.js';
import {createSpaceMountainWebHost} from '../apps/spacemountain-web/dist/server.js';
import {createIntegratedSpaceMountainWebHost} from '../apps/spacemountain-web/dist/integrated-server.js';

// The development entrance (MT's order, main chat 2026-12-28 ~21:11 CST):
// one hard-coded name-and-password pair opens a FULL session as the owner
// (mtman1987) through the existing session machinery, added alongside the
// existing authentication. These tests walk both roads a browser takes:
// straight at the authority (the static entrance page's form) and through
// the shell's own origin (the gate card's form, via the web host proxy).
// In production mode the service boot itself ensures the owner's profile
// (ensureOwnerSandboxTenant, with a random password nobody holds), so the
// door always resolves that pre-existing profile — the tests assert the
// session's actor is exactly that profile and that the door creates none.
const DOOR_ORIGIN='https://apollo-node-1.hostless.app';

async function boot(){
  const dir=mkdtempSync(join(tmpdir(),'apollo-dev-door-'));
  const spmt=createSpmtService({databasePath:join(dir,'spmt.sqlite'),webhookKey:Buffer.alloc(32,7),host:'127.0.0.1',port:0,runtimeMode:'production',fetchImpl:async()=>{throw new Error('the dev door must not contact external services');}});
  await spmt.listen();
  const owner=spmt.data.getProfileByUsername('mtman1987');
  assert.ok(owner,'production boot must ensure the owner profile');
  const web=createSpaceMountainWebHost({spmtOrigin:`http://127.0.0.1:${spmt.server.address().port}`,host:'127.0.0.1',port:0});
  await web.listen();
  return {dir,spmt,web,owner,serviceOrigin:`http://127.0.0.1:${spmt.server.address().port}`,webOrigin:`http://127.0.0.1:${web.server.address().port}`};
}

async function shutdown({dir,spmt,web}){
  try{web.server.closeAllConnections?.();}catch{}
  try{spmt.server.closeAllConnections?.();}catch{}
  await Promise.race([web.close(),new Promise((resolve)=>setTimeout(resolve,5000))]);
  await Promise.race([spmt.close(),new Promise((resolve)=>setTimeout(resolve,5000))]);
  rmSync(dir,{recursive:true,force:true});
}

async function postDoor(base,fields,originHeader=DOOR_ORIGIN){
  return fetch(base+'/v1/auth/dev-door',{method:'POST',redirect:'manual',headers:{origin:originHeader,'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams(fields).toString()});
}

async function assertDoorOpens(base,spmt,owner){
  const response=await postDoor(base,{name:'Admin',password:'admin'});
  assert.equal(response.status,303);
  assert.equal(response.headers.get('location'),'https://apollo-node-1.hostless.app/');
  const header=response.headers.get('set-cookie');
  assert.match(header,/HttpOnly/);
  assert.match(header,/Max-Age=34560000/);
  const cookie=header.split(';')[0];
  const token=decodeURIComponent(cookie.slice('spmt_token='.length));
  assert.equal(spmt.auth.isBrowserSession(token),true);
  assert.equal(spmt.auth.authenticateAccessToken(token)?.actorId,owner.userId);
  const session=await fetch(base+'/v1/session',{headers:{cookie}});
  assert.equal(session.status,200);
  assert.equal((await session.json()).actorId,owner.userId);
}

// The shell road, simulated the way production actually runs: the page is
// served from the Node 1 public origin, so the browser's Origin and Host
// are that origin (the web host's same-origin mutation guard requires the
// pair to match, and the authority's allowlist requires the public origin).
// Raw http because fetch will not set a Host header.
function postDoorViaWeb(webOrigin,fields){
  return new Promise((resolve,reject)=>{
    const url=new URL(webOrigin+'/v1/auth/dev-door');
    const body=new URLSearchParams(fields).toString();
    const req=httpRequest({hostname:url.hostname,port:url.port,path:url.pathname,method:'POST',headers:{host:'apollo-node-1.hostless.app',origin:DOOR_ORIGIN,'content-type':'application/x-www-form-urlencoded','content-length':Buffer.byteLength(body)}},(res)=>{
      const chunks=[];res.on('data',(chunk)=>chunks.push(chunk));res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,body:Buffer.concat(chunks).toString()}));
    });
    req.on('error',reject);req.end(body);
  });
}

async function assertDoorOpensViaWeb(webOrigin,spmt,owner){
  const response=await postDoorViaWeb(webOrigin,{name:'Admin',password:'admin'});
  assert.equal(response.status,303);
  assert.equal(response.headers.location,'https://apollo-node-1.hostless.app/');
  const header=Array.isArray(response.headers['set-cookie'])?response.headers['set-cookie'][0]:response.headers['set-cookie'];
  assert.match(header,/HttpOnly/);
  assert.match(header,/Max-Age=34560000/);
  const cookie=header.split(';')[0];
  const token=decodeURIComponent(cookie.slice('spmt_token='.length));
  assert.equal(spmt.auth.isBrowserSession(token),true);
  assert.equal(spmt.auth.authenticateAccessToken(token)?.actorId,owner.userId);
  const session=await fetch(webOrigin+'/v1/session',{headers:{cookie}});
  assert.equal(session.status,200);
  assert.equal((await session.json()).actorId,owner.userId);
}

test('dev door opens a full session as MT directly at the authority',{timeout:90000},async()=>{
  const ctx=await boot();
  try{ await assertDoorOpens(ctx.serviceOrigin,ctx.spmt,ctx.owner); }
  finally{ await shutdown(ctx); }
});

test('dev door opens a full session as MT through the shell origin proxy',{timeout:90000},async()=>{
  const ctx=await boot();
  try{ await assertDoorOpensViaWeb(ctx.webOrigin,ctx.spmt,ctx.owner); }
  finally{ await shutdown(ctx); }
});

test('dev door refuses a wrong pair and a foreign origin, issuing no session',{timeout:90000},async()=>{
  const ctx=await boot();
  try{
    const wrongPassword=await postDoor(ctx.serviceOrigin,{name:'Admin',password:'not-the-password'});
    assert.equal(wrongPassword.status,303);
    assert.match(wrongPassword.headers.get('location'),/devDoorError=1/);
    assert.equal(wrongPassword.headers.get('set-cookie'),null);
    const wrongName=await postDoor(ctx.serviceOrigin,{name:'SomebodyElse',password:'admin'});
    assert.equal(wrongName.status,303);
    assert.match(wrongName.headers.get('location'),/devDoorError=1/);
    assert.equal(wrongName.headers.get('set-cookie'),null);
    const foreign=await postDoor(ctx.serviceOrigin,{name:'Admin',password:'admin'},'https://evil.example');
    assert.equal(foreign.status,403);
    assert.equal(foreign.headers.get('set-cookie'),null);
  }finally{ await shutdown(ctx); }
});

// Raw post with full control of the Origin header (fetch manages its own):
// originValue undefined sends no Origin header at all; 'null' sends the
// opaque origin an in-app browser can produce for a form post.
function postDoorRaw(base,fields,originValue){
  return new Promise((resolve,reject)=>{
    const url=new URL(base+'/v1/auth/dev-door');
    const body=new URLSearchParams(fields).toString();
    const headers={'content-type':'application/x-www-form-urlencoded','content-length':Buffer.byteLength(body)};
    if(originValue!==undefined)headers.origin=originValue;
    const req=httpRequest({hostname:url.hostname,port:url.port,path:url.pathname,method:'POST',headers},(res)=>{
      const chunks=[];res.on('data',(chunk)=>chunks.push(chunk));res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,body:Buffer.concat(chunks).toString()}));
    });
    req.on('error',reject);req.end(body);
  });
}

test('dev door admits an absent or opaque origin at the authority, still refusing a named foreign origin',{timeout:90000},async()=>{
  const ctx=await boot();
  try{
    for(const originValue of [undefined,'null']){
      const response=await postDoorRaw(ctx.serviceOrigin,{name:'Admin',password:'admin'},originValue);
      assert.equal(response.status,303,`origin ${String(originValue)} must open the door`);
      assert.equal(response.headers.location,'https://apollo-node-1.hostless.app/');
      const header=Array.isArray(response.headers['set-cookie'])?response.headers['set-cookie'][0]:response.headers['set-cookie'];
      assert.match(header,/HttpOnly/);
      const token=decodeURIComponent(header.split(';')[0].slice('spmt_token='.length));
      assert.equal(ctx.spmt.auth.authenticateAccessToken(token)?.actorId,ctx.owner.userId);
    }
    const foreign=await postDoorRaw(ctx.serviceOrigin,{name:'Admin',password:'admin'},'https://evil.example');
    assert.equal(foreign.status,403);
    assert.equal(foreign.headers['set-cookie'],undefined);
  }finally{ await shutdown(ctx); }
});

// Production's actual front door is the INTEGRATED host (start-node.mjs
// launches integrated-server.js, not the plain web host): its cross-origin
// guard refused the audit's door post outright (cross_origin_request,
// 2026-12-28 ~22:18 CST) because the entrance exception named only the
// browser sign-in, and its generic API proxy rewrites Origin to the
// loopback service origin, which the authority's allowlist refuses. This
// test walks the door through that host exactly as the audit did.
test('dev door opens through the integrated ingress from the entrance origins and an opaque origin',{timeout:90000},async()=>{
  const ctx=await boot();
  const ingress=createIntegratedSpaceMountainWebHost({spmtOrigin:ctx.serviceOrigin,host:'127.0.0.1',port:0});
  await ingress.listen();
  const ingressOrigin=`http://127.0.0.1:${ingress.server.address().port}`;
  try{
    for(const originValue of ['https://spacemountain.live','https://spmt.live','https://apollo-node-1.hostless.app','null']){
      const response=await postDoorRaw(ingressOrigin,{name:'Admin',password:'admin'},originValue);
      assert.equal(response.status,303,`origin ${originValue} must open the door through the integrated ingress`);
      const header=Array.isArray(response.headers['set-cookie'])?response.headers['set-cookie'][0]:response.headers['set-cookie'];
      assert.match(header,/HttpOnly/);
      const cookie=header.split(';')[0];
      const token=decodeURIComponent(cookie.slice('spmt_token='.length));
      assert.equal(ctx.spmt.auth.authenticateAccessToken(token)?.actorId,ctx.owner.userId);
      const session=await fetch(ingressOrigin+'/v1/session',{headers:{cookie}});
      assert.equal(session.status,200);
      assert.equal((await session.json()).actorId,ctx.owner.userId);
    }
    const foreign=await postDoorRaw(ingressOrigin,{name:'Admin',password:'admin'},'https://evil.example');
    assert.equal(foreign.status,403);
    assert.match(foreign.body,/cross_origin_request/);
    assert.equal(foreign.headers['set-cookie'],undefined);
  }finally{
    try{ingress.server.closeAllConnections?.();}catch{}
    await Promise.race([ingress.close(),new Promise((resolve)=>setTimeout(resolve,5000))]);
    await shutdown(ctx);
  }
});

test('dev door resolves the pre-existing owner profile and creates nothing',{timeout:90000},async()=>{
  const ctx=await boot();
  try{
    const before=ctx.spmt.data.getProfileByUsername('mtman1987');
    await assertDoorOpens(ctx.serviceOrigin,ctx.spmt,ctx.owner);
    const after=ctx.spmt.data.getProfileByUsername('mtman1987');
    assert.equal(after.userId,before.userId);
    assert.equal(after.createdAt,before.createdAt);
  }finally{ await shutdown(ctx); }
});
