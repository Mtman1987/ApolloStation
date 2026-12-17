'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { classify, sessionStateFromEnv, loginBackoffMs } = require('../src/lounge-keeper');

test('session seed: base64 storageState, restream cookies only', () => {
  const state = { cookies: [
    { name: 'a', value: '1', domain: '.restream.io' },
    { name: 'b', value: '2', domain: 'studio.restream.io' },
    { name: 'c', value: '3', domain: '.example.com' },
  ], origins: [] };
  const env = { RESTREAM_SESSION_STATE: Buffer.from(JSON.stringify(state)).toString('base64') };
  const seeded = sessionStateFromEnv(env);
  assert.deepEqual(seeded.cookies.map(c => c.name), ['a', 'b']);
});

test('session seed: absent/garbage/no-restream-cookies -> null (login fallback)', () => {
  assert.equal(sessionStateFromEnv({}), null);
  assert.equal(sessionStateFromEnv({ RESTREAM_SESSION_STATE: '!!!' }), null);
  const other = Buffer.from(JSON.stringify({ cookies: [{ name: 'x', value: 'y', domain: '.example.com' }] })).toString('base64');
  assert.equal(sessionStateFromEnv({ RESTREAM_SESSION_STATE: other }), null);
});

test('login backoff grows and caps at 30 minutes', () => {
  assert.equal(loginBackoffMs(1), 120000);
  assert.ok(loginBackoffMs(3) > loginBackoffMs(2));
  assert.equal(loginBackoffMs(20), 30 * 60000);
});

test('classify studio states', () => {
  assert.equal(classify(['GO LIVE'], 'https://studio.restream.io/x'), 'offline');
  assert.equal(classify(['END'], 'https://studio.restream.io/x'), 'live');
  assert.equal(classify([], 'https://restream.io/login'), 'login_required');
});

test('classify room-blocked and disabled go-live (runner WebRTC risk)', () => {
  assert.equal(classify(['GO LIVE'], 'https://studio.restream.io/x', 'Unable to connect to the room'), 'room_blocked');
  assert.equal(classify(['GO LIVE (disabled)'], 'https://studio.restream.io/x'), 'go_live_disabled');
});
test('session seed: non-restream origins dropped', () => {
  const state = { cookies: [{ name: 'a', value: '1', domain: '.restream.io' }],
    origins: [{ origin: 'https://studio.restream.io', localStorage: [] }, { origin: 'https://example.com', localStorage: [{ name: 'x', value: 'y' }] }] };
  const seeded = sessionStateFromEnv({ RESTREAM_SESSION_STATE: Buffer.from(JSON.stringify(state)).toString('base64') });
  assert.deepEqual(seeded.origins.map(o => o.origin), ['https://studio.restream.io']);
});
