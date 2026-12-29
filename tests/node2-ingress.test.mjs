import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createNode2Ingress, isIdentityPath, isNebulaPath } from '../scripts/hostless/node2-ingress.mjs';

test('Node 2 routes Nebula pages, assets and API to its actual runtime', async () => {
  const fake = app => createServer((req, res) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({app, url:req.url, cookie:req.headers.cookie, authorization:req.headers.authorization})); });
  const stream = fake('streamweaver'), nebula = fake('nebula');
  await Promise.all([new Promise(r=>stream.listen(0,'127.0.0.1',r)),new Promise(r=>nebula.listen(0,'127.0.0.1',r))]);
  const ingress = createNode2Ingress({streamweaverPort:stream.address().port,nebulaPort:nebula.address().port});
  await new Promise(r=>ingress.listen(0,'127.0.0.1',r));
  const origin=`http://127.0.0.1:${ingress.address().port}`;
  try {
    for (const path of ['/apps/nebula-arcade?surface=shell','/v1/nebula/game-actions','/v1/nebula-arcade/tag/message','/assets/nebula-arcade/mosaic-overlay.js','/mosaic','/overlay/game-mix/test']) {
      const result=await (await fetch(origin+path,{headers:{cookie:'session=test',authorization:'Bearer test'}})).json();
      assert.equal(result.app,'nebula');assert.equal(result.url,path);assert.equal(result.cookie,'session=test');assert.equal(result.authorization,'Bearer test');
    }
    assert.equal((await (await fetch(origin+'/health/nebula-arcade')).json()).url,'/health/ready');
    assert.equal((await (await fetch(origin+'/apps/streamweaver')).json()).app,'streamweaver');
    assert.equal(isNebulaPath('/v1/onboarding/twitch/callback'),false);
    await new Promise(r=>nebula.close(r));
    assert.equal((await fetch(origin+'/apps/nebula-arcade')).status,503);
  } finally {
    await Promise.all([new Promise(r=>ingress.close(r)),new Promise(r=>stream.close(r))]);
    if(nebula.listening)await new Promise(r=>nebula.close(r));
  }
});
test('Node 2 proxies identity/OAuth paths to the SPMT origin with cookies', async () => {
  const identity = createServer((req, res) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({app:'spmt-identity', url:req.url, cookie:req.headers.cookie})); });
  const stream = createServer((req, res) => { res.end(JSON.stringify({app:'streamweaver'})); });
  await Promise.all([new Promise(r=>identity.listen(0,'127.0.0.1',r)),new Promise(r=>stream.listen(0,'127.0.0.1',r))]);
  const ingress = createNode2Ingress({streamweaverPort:stream.address().port, spmtOrigin:`http://127.0.0.1:${identity.address().port}`});
  await new Promise(r=>ingress.listen(0,'127.0.0.1',r));
  const origin=`http://127.0.0.1:${ingress.address().port}`;
  try {
    assert.equal(isIdentityPath('/v1/identity/twitch-bots'),true);
    assert.equal(isIdentityPath('/v1/identity/providers/twitch/start'),true);
    assert.equal(isIdentityPath('/v1/onboarding/twitch/callback'),false);
    const result=await (await fetch(origin+'/v1/identity/twitch-bots?tenantId=x',{headers:{cookie:'spmt_token=test'}})).json();
    assert.equal(result.app,'spmt-identity');
    assert.equal(result.url,'/v1/identity/twitch-bots?tenantId=x');
    assert.equal(result.cookie,'spmt_token=test');
  } finally {
    await Promise.all([new Promise(r=>ingress.close(r)),new Promise(r=>identity.close(r)),new Promise(r=>stream.close(r))]);
  }
});

test('Node 2 sends bare browser app navigations into the Apollo shell and proxies core SPMT lanes', async () => {
  const { isCoreSpmtPath, shellRedirectAppId } = await import('../scripts/hostless/node2-ingress.mjs');
  assert.equal(shellRedirectAppId('/apps/streamweaver', new URLSearchParams(), 'text/html'), 'streamweaver');
  assert.equal(shellRedirectAppId('/apps/streamweaver', new URLSearchParams('surface=shell'), 'text/html'), null);
  assert.equal(shellRedirectAppId('/apps/streamweaver', new URLSearchParams('surface=standalone'), 'text/html'), null);
  assert.equal(shellRedirectAppId('/apps/streamweaver', new URLSearchParams(), '*/*'), null);
  assert.equal(shellRedirectAppId('/apps/discord-stream-hub/overlay/lounge', new URLSearchParams(), 'text/html'), null);
  assert.equal(isCoreSpmtPath('/v1/workspace/profile'), true);
  assert.equal(isCoreSpmtPath('/v1/overlay/tenant-outputs'), true);
  assert.equal(isCoreSpmtPath('/v1/identity/twitch-bots'), true);
  assert.equal(isCoreSpmtPath('/v1/assistant/streams'), false);
  assert.equal(isCoreSpmtPath('/v1/commlink/channels'), true);
  assert.equal(isCoreSpmtPath('/apps/discord-stream-hub/api/control/checkin-members'), true);
  assert.equal(isCoreSpmtPath('/api/discord-stream-hub/control'), true);
  assert.equal(isCoreSpmtPath('/assets/product/streamweaver-background.webp'), true);
  assert.equal(isCoreSpmtPath('/apps/streamweaver/api/control'), false);
  const spmt = createServer((req, res) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ app: 'spmt', url: req.url })); });
  const stream = createServer((req, res) => { res.end(JSON.stringify({ app: 'streamweaver' })); });
  await Promise.all([new Promise(r => spmt.listen(0, '127.0.0.1', r)), new Promise(r => stream.listen(0, '127.0.0.1', r))]);
  const ingress = createNode2Ingress({ streamweaverPort: stream.address().port, spmtOrigin: `http://127.0.0.1:${spmt.address().port}`, shellOrigin: 'https://shell.example' });
  await new Promise(r => ingress.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${ingress.address().port}`;
  try {
    const nav = await fetch(origin + '/apps/streamweaver?view=integrations', { headers: { accept: 'text/html' }, redirect: 'manual' });
    assert.equal(nav.status, 302);
    assert.equal(nav.headers.get('location'), 'https://shell.example/?app=streamweaver&view=integrations');
    const frame = await (await fetch(origin + '/apps/streamweaver?surface=shell', { headers: { accept: 'text/html' } })).json();
    assert.equal(frame.app, 'streamweaver');
    const rootNav = await fetch(origin + '/', { headers: { accept: 'text/html' }, redirect: 'manual' });
    assert.equal(rootNav.status, 302);
    assert.equal(rootNav.headers.get('location'), 'https://shell.example/?app=streamweaver');
    const rootTool = await (await fetch(origin + '/', { headers: { accept: '*/*' } })).json();
    assert.equal(rootTool.app, 'streamweaver');
    const profile = await (await fetch(origin + '/v1/workspace/profile')).json();
    assert.equal(profile.app, 'spmt');
  } finally {
    await Promise.all([new Promise(r => ingress.close(r)), new Promise(r => spmt.close(r)), new Promise(r => stream.close(r))]);
  }
});

test('Node 2 health probe fails fast when the upstream is wedged', async () => {
  const wedged = createServer(() => { /* never replies */ });
  await new Promise(r => wedged.listen(0, '127.0.0.1', r));
  const ingress = createNode2Ingress({ streamweaverPort: wedged.address().port, healthUpstreamTimeoutMs: 50 });
  await new Promise(r => ingress.listen(0, '127.0.0.1', r));
  try {
    const started = Date.now();
    const result = await fetch(`http://127.0.0.1:${ingress.address().port}/health/ready`);
    assert.equal(result.status, 503);
    assert.equal((await result.json()).error, 'app_unavailable');
    assert.ok(Date.now() - started < 5000, 'health probe must not hang on a wedged upstream');
  } finally {
    ingress.closeAllConnections?.();
    await new Promise(r => ingress.close(r));
    wedged.closeAllConnections?.();
    await new Promise(r => wedged.close(r));
  }
});
