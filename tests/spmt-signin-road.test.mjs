import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createSpmtService} from '../apps/spmt-service/dist/index.js';

// The SPMT sign-in road, brought home (foundation Part 2, MT's geography
// ruling, main chat 2026-12-28 ~21:11 CST): Apollo IS the two node
// addresses; no sign-in road points off-system at the retired SPMT
// deployment, whose authorize endpoint answers 404. The start → authorize
// → callback exchange is served by this authority itself (its own
// /v1/oauth/authorize + data.exchangeCode), the bridge sign-in validates
// pasted tokens in-process, and the donor-cookie resume validates the
// Apollo token it now holds in-process. These tests walk the whole loop.
const PUBLIC_BASE='https://apollo-node-1.hostless.app';

async function boot(){
  const dir=mkdtempSync(join(tmpdir(),'apollo-signin-road-'));
  const spmt=createSpmtService({databasePath:join(dir,'spmt.sqlite'),webhookKey:Buffer.alloc(32,11),host:'127.0.0.1',port:0,runtimeMode:'production',publicBaseUrl:PUBLIC_BASE,fetchImpl:async()=>{throw new Error('the sign-in road must not contact external services');}});
  await spmt.listen();
  const owner=spmt.data.getProfileByUsername('mtman1987');
  assert.ok(owner,'production boot must ensure the owner profile');
  return {dir,spmt,owner,origin:`http://127.0.0.1:${spmt.server.address().port}`};
}

async function shutdown({dir,spmt}){
  try{spmt.server.closeAllConnections?.();}catch{}
  await Promise.race([spmt.close(),new Promise((resolve)=>setTimeout(resolve,5000))]);
  rmSync(dir,{recursive:true,force:true});
}

function cookieValue(setCookie,name){
  const raw=Array.isArray(setCookie)?setCookie.join('\n'):setCookie??'';
  const match=raw.match(new RegExp(`${name}=([^;\\n]+)`));
  return match?match[1]:undefined;
}

async function doorCookie(origin){
  const response=await fetch(origin+'/v1/auth/dev-door',{method:'POST',redirect:'manual',headers:{origin:PUBLIC_BASE,'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams({name:'Admin',password:'admin'}).toString()});
  assert.equal(response.status,303);
  const token=cookieValue(response.headers.get('set-cookie'),'spmt_token');
  assert.ok(token,'the door must set the browser session cookie');
  return `spmt_token=${token}`;
}

test('spmt start without a session returns to the sign-in surface with the reason named',{timeout:90000},async()=>{
  const ctx=await boot();
  try{
    const response=await fetch(ctx.origin+'/v1/auth/spmt/start',{redirect:'manual'});
    assert.equal(response.status,302);
    assert.equal(response.headers.get('location'),PUBLIC_BASE+'/?spmtError=session_required');
  }finally{ await shutdown(ctx); }
});

test('the full spmt exchange completes on the node addresses and opens a session',{timeout:90000},async()=>{
  const ctx=await boot();
  try{
    const session=await doorCookie(ctx.origin);
    const start=await fetch(ctx.origin+'/v1/auth/spmt/start',{redirect:'manual',headers:{cookie:session}});
    assert.equal(start.status,302);
    const authorizeUrl=new URL(start.headers.get('location'));
    assert.equal(authorizeUrl.origin,PUBLIC_BASE);
    assert.equal(authorizeUrl.pathname,'/v1/oauth/authorize');
    assert.equal(authorizeUrl.searchParams.get('client_id'),'apollo-node-1');
    assert.equal(authorizeUrl.searchParams.get('redirect_uri'),PUBLIC_BASE+'/v1/auth/spmt/callback');
    assert.equal(authorizeUrl.searchParams.get('code_challenge_method'),'S256');
    const pending=cookieValue(start.headers.get('set-cookie'),'spmt_oauth_pending');
    assert.ok(pending,'start must set the pending cookie');
    const cookies=`${session}; spmt_oauth_pending=${pending}`;
    const authorize=await fetch(ctx.origin+authorizeUrl.pathname+authorizeUrl.search,{redirect:'manual',headers:{cookie:cookies}});
    assert.equal(authorize.status,302);
    const callbackUrl=new URL(authorize.headers.get('location'));
    assert.equal(callbackUrl.origin,PUBLIC_BASE);
    assert.equal(callbackUrl.pathname,'/v1/auth/spmt/callback');
    assert.ok(callbackUrl.searchParams.get('code'),'authorize must issue a code');
    const callback=await fetch(ctx.origin+callbackUrl.pathname+callbackUrl.search,{redirect:'manual',headers:{cookie:cookies}});
    assert.equal(callback.status,302);
    assert.equal(callback.headers.get('location'),PUBLIC_BASE+'/');
    const fresh=cookieValue(callback.headers.get('set-cookie'),'spmt_token');
    assert.ok(fresh,'callback must set a fresh browser session cookie');
    const me=await fetch(ctx.origin+'/v1/session',{headers:{cookie:`spmt_token=${fresh}`}});
    assert.equal(me.status,200);
    assert.equal((await me.json()).actorId,ctx.owner.userId);
  }finally{ await shutdown(ctx); }
});

test('bridge-login validates an Apollo token in-process and refuses a garbage one',{timeout:90000},async()=>{
  const ctx=await boot();
  try{
    const issued=ctx.spmt.auth.issueHumanSession({userId:ctx.owner.userId,scopes:['identity:read'],tenantIds:ctx.owner.tenantIds});
    const ok=await fetch(ctx.origin+'/v1/auth/session/bridge-login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({bridgeJson:JSON.stringify({token:issued.accessToken})})});
    assert.equal(ok.status,200);
    const body=await ok.json();
    assert.equal(body.authenticated,true);
    assert.equal(body.profile.userId,ctx.owner.userId);
    assert.ok(cookieValue(ok.headers.get('set-cookie'),'spmt_token'),'bridge-login must set the browser session cookie');
    const bad=await fetch(ctx.origin+'/v1/auth/session/bridge-login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({bridgeJson:JSON.stringify({token:'not-a-real-token'})})});
    assert.equal(bad.status,401);
    await bad.text();
  }finally{ await shutdown(ctx); }
});

test('the donor-cookie resume validates its Apollo token in-process',{timeout:90000},async()=>{
  const ctx=await boot();
  try{
    const issued=ctx.spmt.auth.issueHumanSession({userId:ctx.owner.userId,scopes:['identity:read'],tenantIds:ctx.owner.tenantIds});
    const resumed=await fetch(ctx.origin+'/v1/session',{headers:{cookie:`spmt_donor_session=${encodeURIComponent(issued.accessToken)}`}});
    assert.equal(resumed.status,200);
    assert.equal((await resumed.json()).actorId,ctx.owner.userId);
    assert.ok(cookieValue(resumed.headers.get('set-cookie'),'spmt_token'),'resume must set the browser session cookie');
  }finally{ await shutdown(ctx); }
});
