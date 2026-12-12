'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { createRestreamService, acquireProfileLock, isLoopbackHost } = require('../src/server');

const credential = 'r'.repeat(48);

async function withServer(t, control, automationEnabled = false) {
  const app = createRestreamService({ control, credential, automationEnabled });
  const server = createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  return { origin: 'http://127.0.0.1:' + server.address().port, auth: { authorization: 'Bearer ' + credential } };
}

test('login endpoint rejects unauthenticated calls', async t => {
  const control = { login: async () => ({ ok: true, after: { state: 'offline' } }) };
  const { origin } = await withServer(t, control, true);
  const response = await fetch(origin + '/restream/login', { method: 'POST' });
  assert.equal(response.status, 401);
});

test('login remains locked unless automation is explicitly enabled', async t => {
  let calls = 0;
  const control = { login: async () => { calls++; return { ok: true, after: { state: 'offline' } }; } };
  const { origin, auth } = await withServer(t, control, false);
  const response = await fetch(origin + '/restream/login', { method: 'POST', headers: auth });
  assert.equal(response.status, 423);
  assert.equal(calls, 0);
});

test('login reports not configured when the controller has no login routine', async t => {
  const control = { status: async () => ({ state: 'login_required' }) };
  const { origin, auth } = await withServer(t, control, true);
  const response = await fetch(origin + '/restream/login', { method: 'POST', headers: auth });
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { ok: false, error: 'Restream login is not configured' });
});

test('login acknowledges only a completed sign-in', async t => {
  const control = { login: async () => ({ ok: true, action: 'login', after: { state: 'offline' } }) };
  const { origin, auth } = await withServer(t, control, true);
  const response = await fetch(origin + '/restream/login', { method: 'POST', headers: auth });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, action: 'login', state: 'offline' });

  const stillOut = { login: async () => ({ ok: true, action: 'login', after: { state: 'login_required' } }) };
  const second = await withServer(t, stillOut, true);
  const failed = await fetch(second.origin + '/restream/login', { method: 'POST', headers: second.auth });
  assert.equal(failed.status, 409);
});

test('ephemeral profile mode creates its marker only when explicitly opted in', async t => {
  const { mkdtemp, readFile, rm } = require('node:fs/promises');
  const { tmpdir } = require('node:os');
  const { join } = require('node:path');
  const directory = await mkdtemp(join(tmpdir(), 'apollo-restream-ephemeral-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await assert.rejects(acquireProfileLock(directory), /volume marker is missing/);
  const release = await acquireProfileLock(directory, { createMarker: true });
  const marker = await readFile(join(directory, '.restream-profile-volume'), 'utf8');
  assert.match(marker, /ephemeral-profile/);
  await release();
});

test('loopback hosts are recognized for the Hostless composition', () => {
  assert.equal(isLoopbackHost('127.0.0.1'), true);
  assert.equal(isLoopbackHost('localhost'), true);
  assert.equal(isLoopbackHost('::1'), true);
  assert.equal(isLoopbackHost('0.0.0.0'), false);
});
