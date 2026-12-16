'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createLoungeWatchdog } = require('../src/watchdog');

const credential = 'w'.repeat(48);

function fakeService(script) {
  const calls = [];
  let index = 0;
  const fetchImpl = async (url, options = {}) => {
    const path = new URL(url).pathname;
    calls.push([options.method || 'GET', path, options.headers?.authorization]);
    const step = script[Math.min(index, script.length - 1)];
    index++;
    if (step instanceof Error) throw step;
    return { ok: step.ok !== false, status: step.status || 200, json: async () => step.body || {} };
  };
  return { calls, fetchImpl };
}

const silentLog = { info: () => {}, warn: () => {} };

test('watchdog requires the dedicated credential and an origin', () => {
  assert.throws(() => createLoungeWatchdog({ origin: 'http://127.0.0.1:3018', credential: 'short' }), /dedicated restream-control credential/);
  assert.throws(() => createLoungeWatchdog({ credential }), /requires the restream-control origin/);
});

test('active mode: offline state presses Go Live through the service contract', async () => {
  const service = fakeService([{ body: { state: 'offline' } }, { body: { ok: true, state: 'live' } }]);
  const watchdog = createLoungeWatchdog({ origin: 'http://127.0.0.1:3018/', credential, mode: 'active', fetchImpl: service.fetchImpl, log: silentLog });
  await watchdog.tick();
  assert.deepEqual(service.calls.map(([m, p]) => [m, p]), [['GET', '/restream/status'], ['POST', '/restream/start']]);
  assert.equal(service.calls[0][2], 'Bearer ' + credential);
});

test('active mode: login_required state runs the vaulted login routine', async () => {
  const service = fakeService([{ body: { state: 'login_required' } }, { body: { ok: true, state: 'offline' } }]);
  const watchdog = createLoungeWatchdog({ origin: 'http://127.0.0.1:3018', credential, mode: 'active', fetchImpl: service.fetchImpl, log: silentLog });
  await watchdog.tick();
  assert.deepEqual(service.calls.map(([m, p]) => [m, p]), [['GET', '/restream/status'], ['POST', '/restream/login']]);
});

test('live state does nothing beyond the status check', async () => {
  const service = fakeService([{ body: { state: 'live' } }]);
  const watchdog = createLoungeWatchdog({ origin: 'http://127.0.0.1:3018', credential, mode: 'active', fetchImpl: service.fetchImpl, log: silentLog });
  await watchdog.tick();
  assert.deepEqual(service.calls.map(([m, p]) => [m, p]), [['GET', '/restream/status']]);
});

test('failures back off for 30s instead of crashing or hammering', async () => {
  let clock = 1000000;
  const warnings = [];
  const service = fakeService([new Error('connection refused'), { body: { state: 'live' } }]);
  const watchdog = createLoungeWatchdog({
    origin: 'http://127.0.0.1:3018', credential, fetchImpl: service.fetchImpl,
    log: { info: () => {}, warn: (...args) => warnings.push(args) }, now: () => clock,
  });
  await watchdog.tick();
  assert.equal(service.calls.length, 1);
  assert.equal(warnings.length, 1);
  await watchdog.tick();
  assert.equal(service.calls.length, 1, 'backoff suppresses immediate retries');
  clock += 30001;
  await watchdog.tick();
  assert.equal(service.calls.length, 2, 'checks resume after the backoff');
});

test('monitor is the default and never POSTs, whatever the state', async () => {
  for (const state of ['offline', 'login_required', 'live', 'unknown']) {
    const service = fakeService([{ body: { state, automationEnabled: false } }]);
    const seen = [];
    const watchdog = createLoungeWatchdog({
      origin: 'http://127.0.0.1:3018', credential,
      fetchImpl: service.fetchImpl, log: silentLog, onStatus: (s) => seen.push(s),
    });
    assert.equal(watchdog.mode, 'monitor');
    await watchdog.tick();
    assert.deepEqual(service.calls.map(([m, p]) => [m, p]), [['GET', '/restream/status']], state);
    assert.equal(seen[0].mode, 'monitor');
    assert.equal(seen[0].state, state);
  }
});

test('any non-active mode value stays monitor (safe default)', async () => {
  const service = fakeService([{ body: { state: 'offline' } }]);
  const watchdog = createLoungeWatchdog({
    origin: 'http://127.0.0.1:3018', credential, mode: 'ACTIVE-please',
    fetchImpl: service.fetchImpl, log: silentLog,
  });
  assert.equal(watchdog.mode, 'monitor');
  await watchdog.tick();
  assert.equal(service.calls.length, 1);
});
