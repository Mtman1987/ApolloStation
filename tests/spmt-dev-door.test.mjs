import assert from 'node:assert/strict';
import test from 'node:test';
import {request as httpRequest} from 'node:http';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createSpmtService} from '../apps/spmt-service/dist/index.js';
import {createSpaceMountainWebHost} from '../apps/spacemountain-web/dist/server.js';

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
