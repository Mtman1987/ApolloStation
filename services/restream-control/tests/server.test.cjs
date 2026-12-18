'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { createRestreamService } = require('../src/server');

const credential = 'r'.repeat(48);

async function withServer(t, control, automationEnabled = false) {
  const app = createRestreamService({ control, credential, automationEnabled });
  const server = createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  return { origin: 'http://127.0.0.1:' + server.address().port, auth: { authorization: 'Bearer ' + credential } };
}

test('health check is minimal and does not start or inspect the browser', async t => {
  const control = { status: async () => { throw new Error('must not be called'); } };
  const { origin } = await withServer(t, control);
  const response = await fetch(origin + '/healthz');
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, service: 'restream-control' });
});

test('Restream routes reject missing and incorrect credentials', async t => {
  const control = { status: async () => ({ state: 'offline' }) };
  const { origin } = await withServer(t, control);
  for (const headers of [{}, { authorization: 'Bearer wrong' }]) {
    const response = await fetch(origin + '/restream/status', { headers });
    assert.equal(response.status, 401);
  }
});

test('status is sanitized and omits browser URL, title and profile path', async t => {
  const control = { status: async () => ({
    configured: true, state: 'login_required', profileDir: '/secret/profile',
    url: 'https://app.restream.io/channel?token=secret', title: 'private tab',
    recognized: { start: [], stop: [] }, error: null,
  }) };
  // Automation enabled: monitor/disabled status never inspects the
  // browser (#769), so sanitization is exercised on the armed path.
  const { origin, auth } = await withServer(t, control, true);
  const response = await fetch(origin + '/restream/status', { headers: auth });
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.deepEqual(body, {
    configured: true, automationEnabled: true, state: 'login_required',
    recognized: { start: [], stop: [] }, optimization: null, error: null,
  });
  assert.equal(JSON.stringify(body).includes('/secret/profile'), false);
  assert.equal(JSON.stringify(body).includes('token=secret'), false);
});

test('start remains locked unless automation is explicitly enabled', async t => {
  let calls = 0;
  const control = { controlledStart: async () => { calls++; return { ok: true, after: { state: 'live' } }; } };
  const { origin, auth } = await withServer(t, control, false);
  const response = await fetch(origin + '/restream/start', { method: 'POST', headers: auth });
  assert.equal(response.status, 423);
  assert.equal(calls, 0);
});

test('start acknowledges only a verified live transition', async t => {
  const control = { controlledStart: async () => ({ ok: true, after: { state: 'live' } }) };
  const { origin, auth } = await withServer(t, control, true);
  const response = await fetch(origin + '/restream/start', { method: 'POST', headers: auth });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, action: 'controlled-start', state: 'live' });
});

test('reset bounds hold time and acknowledges only a verified live transition', async t => {
  let received;
  const control = { controlledReset: async options => { received = options.holdMs; return { ok: true, after: { state: 'live' } }; } };
  const { origin, auth } = await withServer(t, control, true);
  const bad = await fetch(origin + '/restream/reset', { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ holdMs: 999999 }) });
  assert.equal(bad.status, 400);
  const good = await fetch(origin + '/restream/reset', { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ holdMs: 7000 }) });
  assert.equal(good.status, 200);
  assert.equal(received, 7000);
});

test('profile lock requires the mounted-volume marker and prevents duplicate owners', async t => {
  const { mkdtemp, writeFile, readFile, rm } = require('node:fs/promises');
  const { tmpdir } = require('node:os');
  const { join } = require('node:path');
  const { acquireProfileLock } = require('../src/server');
  const directory = await mkdtemp(join(tmpdir(), 'apollo-restream-profile-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await assert.rejects(acquireProfileLock(directory), /volume marker is missing/);
  await writeFile(join(directory, '.restream-profile-volume'), 'persistent-volume\n', { mode: 0o600 });
  const release = await acquireProfileLock(directory);
  await assert.rejects(acquireProfileLock(directory), /already owned/);
  const lock = JSON.parse(await readFile(join(directory, '.restream-control.lock'), 'utf8'));
  assert.equal(lock.pid, process.pid);
  await release();
  const nextRelease = await acquireProfileLock(directory);
  await nextRelease();
});

test('browser controller rejects non-Restream destinations and temporary profile fallback', () => {
  const { allowedRestreamHost, createRestreamControl } = require('../src/restream-control');
  assert.equal(allowedRestreamHost('https://app.restream.io/channel'), true);
  assert.equal(allowedRestreamHost('https://accounts.restream.io/login'), true);
  assert.equal(allowedRestreamHost('https://restream.io.evil.example/'), false);
  assert.equal(allowedRestreamHost('https://example.com/'), false);
  assert.equal(allowedRestreamHost('http://app.restream.io/channel'), false);
  assert.equal(allowedRestreamHost('https://user:pass@app.restream.io/channel'), false);
  assert.throws(() => createRestreamControl({ chromiumPath: '/usr/bin/chromium', chromium: {}, profileDir: '' }), /explicit absolute persistent-volume path/);
});

test('browser controller launches a persistent Playwright context and stays on Restream', async t => {
  const { createRestreamControl } = require('../src/restream-control');
  const { mkdtemp, rm } = require('node:fs/promises');
  const { tmpdir } = require('node:os');
  const { join } = require('node:path');
  const profileDir = await mkdtemp(join(tmpdir(), 'apollo-playwright-profile-'));
  t.after(() => rm(profileDir, { recursive: true, force: true }));
  const calls = [];
  let currentUrl = 'about:blank';
  const page = {
    isClosed: () => false,
    url: () => currentUrl,
    goto: async url => { currentUrl = url; },
    setViewportSize: async size => calls.push(['viewport', size]),
    frames: () => [{ evaluate: async () => [{ index: 0, label: 'Go Live' }] }],
    title: async () => 'Restream',
  };
  const context = {
    pages: () => [page],
    newPage: async () => page,
    on: (event, listener) => calls.push(['event', event, typeof listener]),
    close: async () => calls.push(['close']),
  };
  const chromium = {
    launchPersistentContext: async (directory, options) => {
      calls.push(['launch', directory, options]);
      return context;
    },
  };
  const { EventEmitter } = require('node:events');
  const spawnImpl = () => {
    const display = new EventEmitter();
    display.pid = 123;
    display.exitCode = null;
    display.signalCode = null;
    display.stdio = [null, null, new EventEmitter(), new EventEmitter()];
    display.kill = () => { display.exitCode = 0; display.emit('close'); };
    setImmediate(() => display.stdio[3].emit('data', Buffer.from('99\n')));
    return display;
  };
  const control = createRestreamControl({ chromiumPath: '/usr/bin/chromium', chromium, profileDir, spawnImpl });
  const status = await control.status();
  assert.equal(status.state, 'offline', status.error || 'Playwright browser status did not resolve');
  assert.equal(status.url, 'https://studio.restream.io/');
  const launch = calls.find(call => call[0] === 'launch');
  assert.equal(launch[1], profileDir);
  assert.equal(launch[2].executablePath, '/usr/bin/chromium');
  assert.equal(typeof launch[2].headless, 'boolean'); // headed on Xvfb when present, headless on Hostless
  assert.deepEqual(launch[2].viewport, null);
  await control.close();
});

test('legacy idle-media cleanup only detaches proven-idle tracks', () => {
  const { MEDIA_OBSERVER, IDLE_MEDIA_CLEANUP, OPTIMIZE_INTERVAL_MS } = require('../src/restream-control');
  // Observer wraps, never replaces behavior: originals still run.
  assert.match(MEDIA_OBSERVER, /__spmtControllerMedia/);
  assert.match(MEDIA_OBSERVER, /getUserMedia/);
  assert.match(MEDIA_OBSERVER, /RTCPeerConnection/);
  assert.match(MEDIA_OBSERVER, /AudioContext/);
  // Track replacement with the legacy safety guards intact: disconnected
  // 1280x720 canvas, static + uniform grey proof, replaceTrack(null)
  // before stop; receivers/contexts quieted only with no outgoing audio.
  assert.match(IDLE_MEDIA_CLEANUP, /replaceTrack\(null\)/);
  assert.match(IDLE_MEDIA_CLEANUP, /canvas\.isConnected/);
  assert.match(IDLE_MEDIA_CLEANUP, /settings\.width !== 1280/);
  assert.match(IDLE_MEDIA_CLEANUP, /uniform \/ \(last\.length \/ 4\) < 0\.9/);
  assert.match(IDLE_MEDIA_CLEANUP, /activeOutgoingAudio === 0/);
  assert.match(IDLE_MEDIA_CLEANUP, /fake\|dummy/);
  assert.equal(OPTIMIZE_INTERVAL_MS, 60000);
});

test('verified-live start installs the observer and shrinks the hold', async t => {
  const { createRestreamControl } = require('../src/restream-control');
  const { mkdtemp, rm } = require('node:fs/promises');
  const { tmpdir } = require('node:os');
  const { join } = require('node:path');
  const profileDir = await mkdtemp(join(tmpdir(), 'apollo-restream-hold-'));
  t.after(() => rm(profileDir, { recursive: true, force: true }));
  const previous = process.env.RESTREAM_AUTOMATION_ENABLED;
  process.env.RESTREAM_AUTOMATION_ENABLED = 'true';
  t.after(() => { if (previous === undefined) delete process.env.RESTREAM_AUTOMATION_ENABLED; else process.env.RESTREAM_AUTOMATION_ENABLED = previous; });
  const calls = [];
  let currentUrl = 'about:blank';
  const page = {
    isClosed: () => false,
    url: () => currentUrl,
    goto: async url => { currentUrl = url; },
    setViewportSize: async size => calls.push(['viewport', size]),
    frames: () => [{ evaluate: async () => [{ index: 0, label: 'End Stream' }] }],
    evaluate: async source => {
      calls.push(['evaluate', String(source).includes('replaceTrack(null)')]);
      return { observerActive: true, cameraDisabled: true, microphoneMuted: true, fakeTracksStopped: 2, greyCanvasesStopped: 1, detachedEndedAudioSenders: 1, localAudioReceiversDisabled: 1, suspendedAudioContexts: 1, activeOutgoingAudio: 0, outgoingLiveVideoTracks: 0 };
    },
    title: async () => 'Restream Studio',
  };
  const context = {
    pages: () => [page],
    newPage: async () => page,
    addInitScript: async script => calls.push(['initScript', script.content.includes('__spmtControllerMedia')]),
    on: () => {},
    close: async () => {},
  };
  const chromium = { launchPersistentContext: async () => context };
  const { EventEmitter } = require('node:events');
  const spawnImpl = () => {
    const display = new EventEmitter();
    display.pid = 123; display.exitCode = null; display.signalCode = null;
    display.stdio = [null, null, new EventEmitter(), new EventEmitter()];
    display.kill = () => { display.exitCode = 0; display.emit('close'); };
    setImmediate(() => display.stdio[3].emit('data', Buffer.from('99\n')));
    return display;
  };
  const control = createRestreamControl({ chromiumPath: process.execPath, chromium, profileDir, spawnImpl });
  const result = await control.controlledStart();
  assert.equal(result.ok, true);
  assert.equal(result.alreadyLive, true);
  assert.equal(result.optimization.idleMediaCleanup.greyCanvasesStopped, 1);
  assert.deepEqual(calls.filter(call => call[0] === 'initScript'), [['initScript', true]]);
  assert.deepEqual(calls.filter(call => call[0] === 'evaluate'), [['evaluate', true]]);
  assert.ok(calls.some(call => call[0] === 'viewport' && call[1].width === 320 && call[1].height === 180));
  const status = await control.status();
  assert.equal(status.optimization.idleMediaCleanup.fakeTracksStopped, 2);
  await control.close();
});

test('Node 2 arming is monitor by default and active only when explicit', async () => {
  const { readFile } = require('node:fs/promises');
  const { join } = require('node:path');
  const root = join(__dirname, '..', '..', '..');
  const startNode = await readFile(join(root, 'scripts/hostless/start-node.mjs'), 'utf8');
  assert.match(startNode, /RESTREAM_WATCHDOG_MODE === "active" && process\.env\.RESTREAM_AUTOMATION_ENABLED === "true"/);
  assert.doesNotMatch(startNode, /RESTREAM_AUTOMATION_ENABLED !== "false"/);
  const envSync = await readFile(join(root, '.github/workflows/hostless-env-sync.yml'), 'utf8');
  assert.match(envSync, /restream_watchdog_mode:[\s\S]*?default: monitor/);
});
