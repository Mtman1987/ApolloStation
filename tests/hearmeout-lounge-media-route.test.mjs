import assert from 'node:assert/strict';
import { test } from 'node:test';
import { handleLoungeMediaRoute, loungeMediaSession } from '../apps/hearmeout/dist/lounge-media-route.js';
import { HEARMEOUT_DONOR_DEFAULT_ORIGIN, configuredDonorOrigin } from '../apps/hearmeout/dist/donor-origin.js';

const session = {
  roomId: 'system-spacemountainlive-lounge',
  current: { requestId: 'r1', requestedBy: { userId: 'u1' }, item: { itemId: 'i1', type: 'movie', title: 'Heat', source: 'iptv', playbackUrl: '/api/watch/xtream/hls/vod-1/index.m3u8' } },
  queue: [],
  playback: { status: 'playing', position: 12, updatedAt: '2026-12-26T16:00:00.000Z', muted: false, volume: 80 },
};

function fakeExchange(method, body) {
  const request = (async function* () { if (body) yield Buffer.from(JSON.stringify(body)); })();
  request.method = method;
  request.headers = {};
  const out = { status: 0, body: '' };
  const response = {
    writeHead(status) { out.status = status; },
    end(text) { out.body = text; },
  };
  return { request, response, out };
}

test('donor default origin is Apollo Node 2, not retired Fly', () => {
  assert.equal(HEARMEOUT_DONOR_DEFAULT_ORIGIN, 'https://apollo-node-2.hostless.app');
  assert.equal(configuredDonorOrigin({}), 'https://apollo-node-2.hostless.app');
});

test('lounge media session maps to bridge wire shape', () => {
  const mapped = loungeMediaSession(session);
  assert.equal(mapped.id, 'system-spacemountainlive-lounge');
  assert.equal(mapped.current.item.id, 'i1');
  assert.equal(mapped.current.item.playbackUrl, '/api/watch/xtream/hls/vod-1/index.m3u8');
  assert.equal(mapped.playback.status, 'playing');
  assert.equal(typeof mapped.playback.updatedAt, 'number');
});

test('route requires authorization and serves read/control', async () => {
  const denied = fakeExchange('GET');
  await handleLoungeMediaRoute(denied.request, denied.response, {
    authorize: async () => { throw Object.assign(Error('no'), { status: 401 }); },
    read: () => session,
    control: () => session,
  });
  assert.equal(denied.out.status, 401);

  const read = fakeExchange('GET');
  await handleLoungeMediaRoute(read.request, read.response, { authorize: async () => {}, read: () => session, control: () => session });
  assert.equal(read.out.status, 200);
  assert.equal(JSON.parse(read.out.body).session.current.requestId, 'r1');

  let controlled = null;
  const skip = fakeExchange('POST', { action: 'skip', expectedRequestId: 'r1' });
  await handleLoungeMediaRoute(skip.request, skip.response, {
    authorize: async () => {},
    read: () => session,
    control: (action, expected) => { controlled = [action, expected]; return { ...session, current: null }; },
  });
  assert.equal(skip.out.status, 200);
  assert.deepEqual(controlled, ['skip', 'r1']);

  const pause = fakeExchange('POST', { action: 'pause' });
  await handleLoungeMediaRoute(pause.request, pause.response, { authorize: async () => {}, read: () => session, control: () => session });
  assert.equal(pause.out.status, 409);
});
