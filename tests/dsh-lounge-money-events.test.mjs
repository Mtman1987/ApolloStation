import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  DshLoungeMoneyEvents,
  normalizeEventSubCard,
  normalizeStreamElementsTip,
  parseMoneyTestCommand,
  verifyEventSubSignature,
} from '../apps/discord-stream-hub/dist/lounge-money-events.js';

function fixture(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-lounge-money-'));
  let now = '2026-12-16T19:00:00.000Z';
  const reactions = [];
  const money = new DshLoungeMoneyEvents({
    databasePath: join(dir, 'money.sqlite'),
    now: () => now,
    timers: false,
    commandCredential: 'test-command-credential-123456',
    onEvent: (tenantId, card) => reactions.push({ tenantId, card }),
    ...options,
  });
  t.after(() => { money.close(); rmSync(dir, { recursive: true, force: true }); });
  return { money, reactions, setNow: value => { now = value; } };
}

function fakeHttp() {
  const out = { status: 0, headers: {}, body: '' };
  return {
    out,
    response: {
      writeHead(status, headers) { out.status = status; out.headers = headers; },
      end(body) { out.body = Buffer.isBuffer(body) ? body.toString() : String(body ?? ''); },
    },
  };
}
const fakeRequest = (body, headers = {}, method = 'POST') => ({
  method,
  headers,
  async *[Symbol.asyncIterator]() { yield Buffer.from(body); },
});

test('gates are OFF by default: no ad call, no SE poll, EventSub 503', async t => {
  let fetchCalls = 0;
  const { money } = fixture(t, { fetchImpl: async () => { fetchCalls += 1; throw new Error('must not fetch gated-off'); } });
  const view = money.view('spacemountainlive');
  assert.equal(view.gates.eventSub.enabled, false);
  assert.equal(view.gates.ads.enabled, false);
  assert.equal(view.gates.ads.requiredScope, 'channel:manage:ads');
  assert.equal(view.gates.streamElements.enabled, false);
  assert.equal(view.current, null);
  assert.deepEqual(await money.runAdsScheduler(), { fired: false, reason: 'ads_gated_off' });
  assert.equal((await money.pollStreamElementsTips()).reason, 'streamelements_gated_off');
  const { out, response } = fakeHttp();
  const handled = await money.handleHttp(fakeRequest('{}'), response, new URL('http://x/api/discord-stream-hub/lounge/eventsub'));
  assert.equal(handled, true);
  assert.equal(out.status, 503);
  assert.match(out.body, /eventsub_gated_off/);
  assert.equal(fetchCalls, 0, 'gated lanes never call Twitch/StreamElements');
});

test('EventSub signature verification + challenge + cheer card + dedupe', async t => {
  const secret = 'test-eventsub-secret-123';
  const { money, reactions } = fixture(t, { eventSubEnabled: true, eventSubSecret: secret });
  const sign = (id, ts, body) => 'sha256=' + createHmac('sha256', secret).update(id + ts + body).digest('hex');
  assert.equal(verifyEventSubSignature(secret, 'm1', 'ts', '{}', sign('m1', 'ts', '{}')), true);
  assert.equal(verifyEventSubSignature(secret, 'm1', 'ts', '{}', sign('m1', 'ts', '{"x":1}')), false);

  const ts = new Date().toISOString();
  // Challenge echo.
  let body = JSON.stringify({ challenge: 'challenge-abc', subscription: { type: 'channel.cheer' } });
  let http = fakeHttp();
  await money.handleHttp(fakeRequest(body, {
    'twitch-eventsub-message-id': 'msg-challenge',
    'twitch-eventsub-message-timestamp': ts,
    'twitch-eventsub-message-signature': sign('msg-challenge', ts, body),
    'twitch-eventsub-message-type': 'webhook_callback_verification',
  }), http.response, new URL('http://x/api/discord-stream-hub/lounge/eventsub'));
  assert.equal(http.out.status, 200);
  assert.equal(http.out.body, 'challenge-abc');

  // Cheer notification -> card + bits tally + Stella hook; replay deduped.
  body = JSON.stringify({
    subscription: { type: 'channel.cheer' },
    event: { user_name: 'CheerFan', bits: 500, is_anonymous: false, message: 'Cheer500 go Lounge!' },
  });
  const headers = {
    'twitch-eventsub-message-id': 'msg-cheer-1',
    'twitch-eventsub-message-timestamp': ts,
    'twitch-eventsub-message-signature': sign('msg-cheer-1', ts, body),
    'twitch-eventsub-message-type': 'notification',
  };
  http = fakeHttp();
  await money.handleHttp(fakeRequest(body, headers), http.response, new URL('http://x/api/discord-stream-hub/lounge/eventsub'));
  assert.equal(http.out.status, 200);
  assert.match(http.out.body, /"accepted":true/);
  const view = money.view('spacemountainlive');
  assert.equal(view.current.kind, 'cheer');
  assert.match(view.current.title, /CheerFan cheered 500 bits/);
  assert.deepEqual(view.bitsLeaderboard, [{ actor: 'CheerFan', bits: 500 }]);
  assert.equal(reactions.length, 1);
  http = fakeHttp();
  await money.handleHttp(fakeRequest(body, headers), http.response, new URL('http://x/api/discord-stream-hub/lounge/eventsub'));
  assert.match(http.out.body, /"duplicate":true/);
  assert.equal(money.view('spacemountainlive').bitsLeaderboard[0].bits, 500, 'no double-count on replay');

  // Bad signature refused.
  http = fakeHttp();
  await money.handleHttp(fakeRequest(body, { ...headers, 'twitch-eventsub-message-id': 'msg-bad', 'twitch-eventsub-message-signature': 'sha256=deadbeef' }),
    http.response, new URL('http://x/api/discord-stream-hub/lounge/eventsub'));
  assert.equal(http.out.status, 403);
});

test('EventSub normalizers cover sub/gift/follow/raid/ad-break', () => {
  const now = '2026-12-16T19:00:00.000Z';
  assert.equal(normalizeEventSubCard('channel.subscribe', { user_name: 'Subby', tier: '1000' }, now).kind, 'subscribe');
  assert.equal(normalizeEventSubCard('channel.subscription.gift', { user_name: 'Gifter', total: 5 }, now).amount, 5);
  assert.equal(normalizeEventSubCard('channel.follow', { user_name: 'NewFan' }, now).kind, 'follow');
  assert.equal(normalizeEventSubCard('channel.raid', { from_broadcaster_user_name: 'Creator', viewers: 42 }, now).amount, 42);
  const brk = normalizeEventSubCard('channel.ad_break.begin', { duration_seconds: 90 }, now);
  assert.equal(brk.kind, 'ad-break');
  assert.equal(brk.expiresAt, '2026-12-16T19:01:30.000Z');
  assert.equal(normalizeEventSubCard('channel.unknown', {}, now), null);
});

test('Discord test cards: cheer/tip/break preview, bitsleader, no ad fired', async t => {
  let fetchCalls = 0;
  const { money, reactions } = fixture(t, { fetchImpl: async () => { fetchCalls += 1; throw new Error('no fetch'); } });
  assert.deepEqual(parseMoneyTestCommand('!testevent cheer 250'), { action: 'cheer', amount: 250 });
  assert.equal(parseMoneyTestCommand('!testevent bogus'), null);
  const cheer = money.handleTestCommand('spacemountainlive', 'MT', '!testevent cheer 250');
  assert.equal(cheer.ok, true);
  assert.equal(cheer.state.current.test, true);
  assert.match(money.handleTestCommand('spacemountainlive', 'MT', '!bitsleader').reply, /MT 250/);
  const tip = money.handleTestCommand('spacemountainlive', 'MT', '!testevent tip 5');
  assert.equal(tip.state.current.kind, 'tip');
  const brk = money.handleTestCommand('spacemountainlive', 'MT', '!testevent break 30');
  assert.equal(brk.state.break.active, true);
  assert.equal(brk.state.break.test, true);
  assert.equal(fetchCalls, 0, 'test break card never triggers a live ad');
  assert.equal(reactions.length, 3, 'Stella hook fires for test cards too');

  // HTTP test ingress requires the shared command credential.
  let http = fakeHttp();
  await money.handleHttp(fakeRequest(JSON.stringify({ transport: 'discord', payload: { content: '!testevent follow', author: { id: '1', username: 'MT' } } })),
    http.response, new URL('http://x/api/discord-stream-hub/lounge/money/test'));
  assert.equal(http.out.status, 401);
  http = fakeHttp();
  await money.handleHttp(fakeRequest(
    JSON.stringify({ transport: 'discord', payload: { content: '!testevent follow', author: { id: '1', username: 'MT' } } }),
    { authorization: 'Bearer test-command-credential-123456' },
  ), http.response, new URL('http://x/api/discord-stream-hub/lounge/money/test'));
  assert.equal(http.out.status, 200);
  assert.match(http.out.body, /MT followed/);
});

test('ads scheduler fires only when fully gated on and interval due', async t => {
  const calls = [];
  const { money, setNow } = fixture(t, {
    adsEnabled: true, channelToken: 'channel-token', twitchClientId: 'client-id', broadcasterId: '12345',
    adsIntervalMinutes: 30, adsLengthSeconds: 90,
    fetchImpl: async (url, init) => { calls.push({ url, init }); return { ok: true, status: 200, json: async () => ({ data: [] }) }; },
  });
  assert.deepEqual(await money.runAdsScheduler(), { fired: true, reason: 'commercial_started' });
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /helix\/channels\/commercial/);
  assert.deepEqual(JSON.parse(calls[0].init.body), { broadcaster_id: '12345', length: 90 });
  assert.equal(money.view('spacemountainlive').break.active, true);
  // Inside the break / interval: no second ad.
  assert.equal((await money.runAdsScheduler()).fired, false);
  setNow('2026-12-16T19:10:00.000Z');
  assert.equal((await money.runAdsScheduler()).reason, 'interval_not_due');
  setNow('2026-12-16T19:31:00.000Z');
  assert.equal((await money.runAdsScheduler()).fired, true);
  assert.equal(calls.length, 2);
});

test('StreamElements poller seeds old tips, cards only new ones', async t => {
  let docs = [{ _id: 'tip-old', donation: { username: 'OldTipper', amount: 3, currency: 'USD', message: 'old' } }];
  const { money } = fixture(t, {
    streamElementsEnabled: true, streamElementsToken: 'se-token', streamElementsChannelId: 'chan1',
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ docs }) }),
  });
  assert.deepEqual(await money.pollStreamElementsTips(), { polled: true, newTips: 0, reason: 'seeded' });
  assert.equal(money.view('spacemountainlive').current, null, 'old tips do not replay');
  docs = [
    { _id: 'tip-new', donation: { username: 'TipFan', amount: 10, currency: 'USD', message: 'keep it lit' } },
    ...docs,
  ];
  assert.deepEqual(await money.pollStreamElementsTips(), { polled: true, newTips: 1, reason: 'ok' });
  const view = money.view('spacemountainlive');
  assert.equal(view.current.kind, 'tip');
  assert.match(view.current.title, /TipFan tipped 10 USD/);
  assert.equal(normalizeStreamElementsTip({ donation: { amount: 0 } }, view.updatedAt), null);
});
