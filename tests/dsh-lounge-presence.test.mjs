import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  DshDiscordPresenceCache,
  DshLoungePresenceService,
  buildDshLoungeFeatures,
  parseDshLoungeCommand,
  displayNameLoginCandidates,
} from '../apps/discord-stream-hub/dist/lounge-presence.js';
import { DshLoungeStateStore } from '../apps/discord-stream-hub/dist/lounge-state.js';

function tempDb(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-lounge-presence-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'dsh.sqlite');
}

test('command lane parses check-in, raid pile/train, shoutout and online commands', () => {
  assert.deepEqual(parseDshLoungeCommand('!checkin'), { type: 'checkin', group: 'community' });
  assert.deepEqual(parseDshLoungeCommand('spmt checkin partner'), { type: 'checkin', group: 'partner' });
  assert.deepEqual(parseDshLoungeCommand('!crew'), { type: 'checkin', group: 'crew' });
  assert.deepEqual(parseDshLoungeCommand('!mod'), { type: 'checkin', group: 'mod' });
  assert.deepEqual(parseDshLoungeCommand('!raidpile join'), { type: 'raid-pile-join' });
  assert.deepEqual(parseDshLoungeCommand('!pile leave'), { type: 'raid-pile-leave' });
  assert.deepEqual(parseDshLoungeCommand('!raid-pile next'), { type: 'raid-pile-next' });
  assert.deepEqual(parseDshLoungeCommand('!raidtrain'), { type: 'raid-train-next' });
  assert.deepEqual(parseDshLoungeCommand('!so @SomeCreator'), { type: 'shoutout', twitchLogin: 'somecreator' });
  assert.deepEqual(parseDshLoungeCommand('!online'), { type: 'online' });
  assert.equal(parseDshLoungeCommand('hello lounge'), undefined);
  assert.equal(parseDshLoungeCommand('!checkin nonsense'), undefined);
});

test('Discord presence cache reads gateway-shaped presences incl. streaming Twitch URL', () => {
  const cache = new DshDiscordPresenceCache();
  cache.applyGuildCreate({
    id: '111111111111111111',
    members: [
      { nick: 'Creator One', user: { id: '222222222222222222', username: 'creatorone' } },
      { user: { id: '333333333333333333', username: 'lurker', global_name: 'Lurker' } },
    ],
    presences: [
      {
        user: { id: '222222222222222222' },
        status: 'online',
        activities: [{ type: 1, name: 'Twitch', details: 'Cosmic co-op night', url: 'https://twitch.tv/CreatorOne' }],
      },
      { user: { id: '333333333333333333' }, status: 'idle', activities: [{ type: 0, name: 'Nebula Arcade' }] },
      { user: { id: '444444444444444444' }, status: 'offline', activities: [] },
    ],
  });
  const online = cache.online();
  assert.equal(online.length, 2);
  const creator = online.find((member) => member.discordUserId === '222222222222222222');
  assert.equal(creator.displayName, 'Creator One');
  assert.equal(creator.twitchLogin, 'creatorone');
  assert.equal(creator.streamTitle, 'Cosmic co-op night');

  cache.applyPresenceUpdate({ guild_id: '111111111111111111', user: { id: '222222222222222222' }, status: 'offline', activities: [] });
  assert.equal(cache.online().length, 1);

  // Widget fallback shape.
  const applied = cache.applyWidget({
    presence_count: 1,
    members: [{ id: '555555555555555555', username: 'WidgetUser', status: 'online', game: { name: 'Chat Tag' } }],
  });
  assert.equal(applied, 1);
  assert.ok(cache.online().some((member) => member.displayName === 'WidgetUser' && member.activityName === 'Chat Tag'));
});

test('feature builder feeds creator/partner/event/community cards and excludes the Lounge itself', () => {
  const features = buildDshLoungeFeatures({
    discordOnline: [{ discordUserId: '1', displayName: 'Ada', status: 'online' }],
    liveCreators: [
      { twitchLogin: 'spacemountainlive', displayName: 'SpaceMountainLive' },
      { twitchLogin: 'creatorone', displayName: 'Creator One', title: 'Co-op', gameName: 'Nebula', viewerCount: 12 },
    ],
    piles: [],
    checkins: [{ tenantId: 't', userId: 'u1', displayName: 'Partner Pam', group: 'partner', twitchLogin: 'partnerpam', checkedInAt: '2026-12-16T18:00:00.000Z' }],
    shoutouts: [{ tenantId: 't', twitchLogin: 'quietcreator', requestedBy: 'Ada', createdAt: '2026-12-16T18:00:00.000Z' }],
    raidTrainNext: { id: '2026-12-17-20', tenantId: 't', guildId: 'g', date: '2026-12-17', hour: 20, userId: 'u2', username: 'conductor', displayName: 'Conductor', twitchUsername: 'conductor' },
  });
  const ids = features.map((feature) => feature.id);
  assert.ok(!ids.includes('live:spacemountainlive'));
  assert.ok(ids.includes('live:creatorone'));
  assert.ok(ids.includes('live:quietcreator'));
  assert.ok(ids.includes('checkin:u1'));
  assert.ok(ids.includes('discord-online'));
  assert.ok(ids.includes('raid-train:2026-12-17-20'));
  assert.equal(features.find((feature) => feature.id === 'live:creatorone').url, 'https://twitch.tv/creatorone');
});

test('writer + command lane: check-in, shoutout, raid pile join/next/leave land in lounge state', async (t) => {
  const path = tempDb(t);
  let now = '2026-12-16T18:00:00.000Z';
  const service = new DshLoungePresenceService({ databasePath: path, tenantId: 'spacemountainlive', now: () => now, nebulaOrigin: '' });
  t.after(() => service.close());

  const checkin = service.handleCommand({ userId: 'discord:222', displayName: 'Partner Pam', twitchLogin: 'partnerpam' }, '!partner');
  assert.match(checkin.reply, /Checked in as partner/);
  const duplicate = service.handleCommand({ userId: 'discord:222', displayName: 'Partner Pam', twitchLogin: 'partnerpam' }, '!partner');
  assert.match(duplicate.reply, /already checked in/);

  const shoutout = service.handleCommand({ userId: 'discord:333', displayName: 'Ada' }, '!so quietcreator');
  assert.match(shoutout.reply, /twitch\.tv\/quietcreator/);

  const unlinked = service.handleCommand({ userId: 'discord:444', displayName: 'NoLink' }, '!raidpile join');
  assert.match(unlinked.reply, /link your Twitch/);

  const joined = service.handleCommand({ userId: 'user-1', displayName: 'Creator One', twitchLogin: 'creatorone' }, '!raidpile join');
  assert.match(joined.reply, /joined the Raid Pile/);
  assert.equal(joined.state.pileIds.length, 1);
  assert.ok(joined.state.features.some((feature) => feature.id === 'raid-pile'));
  assert.ok(joined.state.features.some((feature) => feature.id === 'checkin:discord:222'));
  assert.ok(joined.state.features.some((feature) => feature.id === 'live:quietcreator'));

  const status = service.handleCommand({ userId: 'discord:333', displayName: 'Ada' }, '!raidpile');
  assert.match(status.reply, /Raid Pile has 1 creators/);

  const left = service.handleCommand({ userId: 'user-1', displayName: 'Creator One', twitchLogin: 'creatorone' }, '!raidpile leave');
  assert.match(left.reply, /left the Raid Pile/);
  assert.deepEqual(left.state.pileIds, []);

  // State the overlay reads is the same record, via a fresh store handle.
  const lounge = new DshLoungeStateStore(path, () => now);
  t.after(() => lounge.close());
  const view = lounge.view('spacemountainlive');
  assert.ok(view.features.length > 0);
  assert.deepEqual(view.pileIds, []);

  // Sync is idempotent when nothing changed (no updatedAt churn).
  now = '2026-12-16T18:01:00.000Z';
  const first = await service.sync();
  now = '2026-12-16T18:02:00.000Z';
  const second = await service.sync();
  assert.equal(second.changed, false);
  assert.equal(second.state.updatedAt, first.state.updatedAt);
});

test('HTTP command lane requires the service credential; presence summary is readable', async (t) => {
  const path = tempDb(t);
  const service = new DshLoungePresenceService({
    databasePath: path,
    tenantId: 'spacemountainlive',
    serviceCredential: 'test-service-credential-0123456789',
    now: () => '2026-12-16T18:00:00.000Z',
  });
  t.after(() => service.close());

  async function call(method, pathname, { headers = {}, body } = {}) {
    const { Readable } = await import('node:stream');
    const request = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []);
    request.method = method;
    request.headers = headers;
    let status; let payload = '';
    const response = {
      writeHead(code) { status = code; },
      end(chunk) { payload = String(chunk ?? ''); },
    };
    const handled = await service.handle(request, response, new URL(`http://localhost${pathname}`));
    return { handled, status, json: payload ? JSON.parse(payload) : undefined };
  }

  const denied = await call('POST', '/api/discord-stream-hub/lounge/command', { body: { actor: { userId: 'u1', displayName: 'Ada' }, text: '!checkin' } });
  assert.equal(denied.status, 401);

  const ok = await call('POST', '/api/discord-stream-hub/lounge/command', {
    headers: { authorization: 'Bearer test-service-credential-0123456789' },
    body: { actor: { userId: 'u1', displayName: 'Ada' }, text: '!checkin crew' },
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.handled, true);
  assert.match(ok.json.reply, /Checked in as crew/);

  const presence = await call('GET', '/api/discord-stream-hub/lounge/presence');
  assert.equal(presence.status, 200);
  assert.equal(presence.json.checkins.length, 1);
  assert.ok(presence.json.features.some((feature) => feature.id === 'checkin:u1'));
});

test('Twitch Helix app-token poll populates liveCreators/creators/avatar/tagStats/top5 (no user OAuth), cached 60s', async (t) => {
  const path = tempDb(t);
  let now = '2026-12-16T20:40:00.000Z';
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const href = String(url);
    calls.push(href);
    if (href.startsWith('https://id.twitch.tv/oauth2/token')) {
      assert.match(String(init.body), /grant_type=client_credentials/);
      return { ok: true, status: 200, json: async () => ({ access_token: 'app-token-test', expires_in: 3600 }) };
    }
    if (href.startsWith('https://api.twitch.tv/helix/streams')) {
      assert.equal(init.headers.authorization, 'Bearer app-token-test');
      assert.match(href, /user_login=creatorone/);
      assert.doesNotMatch(href, /spacemountainlive/);
      return { ok: true, status: 200, json: async () => ({ data: [
        { user_login: 'creatorone', user_name: 'Creator One', title: 'Co-op night', game_name: 'Nebula', viewer_count: 42, thumbnail_url: 'https://static-cdn.jtvnw.net/previews-ttv/live_user_creatorone-{width}x{height}.jpg', started_at: '2026-12-16T20:00:00Z' },
      ] }) };
    }
    if (href.startsWith('https://api.twitch.tv/helix/users')) {
      return { ok: true, status: 200, json: async () => ({ data: [
        { login: 'creatorone', display_name: 'Creator One', profile_image_url: 'https://static-cdn.jtvnw.net/jtv_user_pictures/creatorone-profile_image-300x300.png' },
      ] }) };
    }
    throw new Error('unexpected fetch ' + href);
  };
  const service = new DshLoungePresenceService({
    databasePath: path, tenantId: 'spacemountainlive', now: () => now, fetchImpl,
    twitchClientId: 'test-client-id', twitchClientSecret: 'test-client-secret', nebulaOrigin: '',
    creatorLogins: ['CreatorOne', 'quietcreator', 'spacemountainlive'],
  });
  t.after(() => service.close());
  service.recordChatMessage('Ada', 'hello lounge', 'discord');
  await service.sync();
  const summary = service.summary();
  assert.equal(summary.liveCreators.length, 1);
  assert.equal(summary.creators[0].twitchLogin, 'creatorone');
  assert.equal(summary.creators[0].viewerCount, 42);
  assert.match(summary.creators[0].avatarUrl, /profile_image/);
  assert.equal(summary.creators[0].source, 'twitch-helix');
  assert.equal(summary.tagStats.live, 1);
  assert.equal(summary.top5[0].viewerCount, 42);
  assert.equal(summary.chatFeed[0].text, 'hello lounge');
  assert.equal(summary.twitchHelix.configured, true);
  assert.equal(summary.twitchHelix.trackedLogins, 2);
  assert.equal(summary.twitchHelix.error, null);
  assert.equal(summary.discordOnline, undefined, 'state view ships no discordOnline array');
  assert.equal(summary.discordOnlineCount, 0);
  assert.equal(summary.tag.configured, false);
  assert.equal(summary.xpLeaderboard.timeoutMs, 20000);
  assert.ok(summary.features.some((f) => f.id === 'live:creatorone'));
  const streamCalls = calls.filter((c) => c.includes('/helix/streams')).length;
  now = '2026-12-16T20:40:30.000Z';
  await service.sync();
  assert.equal(calls.filter((c) => c.includes('/helix/streams')).length, streamCalls, '60s cache: no re-poll');
});

test('Twitch Helix failure degrades to empty liveCreators, never throws', async (t) => {
  const path = tempDb(t);
  const service = new DshLoungePresenceService({
    databasePath: path, tenantId: 'spacemountainlive', now: () => '2026-12-16T20:40:00.000Z',
    fetchImpl: async () => { throw new Error('network down'); }, nebulaOrigin: '',
    twitchClientId: 'test-client-id', twitchClientSecret: 'test-client-secret',
    creatorLogins: ['creatorone'],
  });
  t.after(() => service.close());
  await service.sync();
  const summary = service.summary();
  assert.deepEqual(summary.liveCreators, []);
  assert.equal(summary.tagStats.live, 0);
  assert.match(summary.twitchHelix.error, /network down/);
});

test('Discord display names yield Twitch login candidates for the community list', () => {
  assert.ok(displayNameLoginCandidates('Kyouya_66').includes('kyouya_66'));
  assert.ok(displayNameLoginCandidates('AryaEragonSkyBluStar').includes('aryaeragonskyblustar'));
  assert.ok(displayNameLoginCandidates('~   Zinkybaby \u{1F31F}').includes('zinkybaby'));
  assert.deepEqual(displayNameLoginCandidates('ab'), []);
});

test('creator attribution keeps Discord-handle matches, labeled; seed/streaming win', async (t) => {
  const path = tempDb(t);
  const service = new DshLoungePresenceService({
    databasePath: path, tenantId: 'spacemountainlive', now: () => '2026-12-17T15:00:00.000Z',
    creatorLogins: ['seedcreator'],
  });
  t.after(() => service.close());
  // Seed the presence cache through the public gateway-shaped payload.
  const cache = service['cache'];
  cache.applyGuildCreate({
    id: '111111111111111111',
    members: [
      { user: { id: '222222222222222222', username: 'impakt' } },
      { user: { id: '333333333333333333', username: 'seedcreator' } },
      { user: { id: '444444444444444444', username: 'streamerx' } },
    ],
    presences: [
      { user: { id: '222222222222222222' }, status: 'online', activities: [] },
      { user: { id: '333333333333333333' }, status: 'online', activities: [] },
      { user: { id: '444444444444444444' }, status: 'online', activities: [{ type: 1, name: 'Twitch', url: 'https://twitch.tv/streamerx' }] },
    ],
  });
  const attribution = service.creatorAttribution();
  assert.equal(attribution.get('impakt'), 'discord-handle', 'real handle match kept, labeled');
  assert.equal(attribution.get('seedcreator'), 'seed', 'seed beats handle match');
  assert.equal(attribution.get('streamerx'), 'streaming', 'streaming URL beats handle match');
  assert.ok(service.creatorLogins().includes('impakt'));
});

test('Top5 = real SPMT XP leaderboard when reachable; honest live-viewers fallback otherwise', async (t) => {
  const path = tempDb(t);
  const service = new DshLoungePresenceService({
    databasePath: path, tenantId: 'spacemountainlive', now: () => '2026-12-17T15:00:00.000Z',
    xpLeaderboard: async () => [
      { userId: 'u1', displayName: 'Ada', lifetimeXp: 12000, spendableXp: 300, level: 9, rank: 1 },
      { userId: 'u2', displayName: 'Ben', lifetimeXp: 8000, spendableXp: 100, level: 7, rank: 2 },
      { userId: 'u3', displayName: 'Zero', lifetimeXp: 0 },
    ],
  });
  t.after(() => service.close());
  await service.refreshXpTop5(true);
  const summary = service.summary();
  assert.equal(summary.top5Source, 'spmt-xp');
  assert.deepEqual(summary.top5.map((r) => [r.displayName, r.points, r.source]), [
    ['Ada', 12000, 'spmt-xp'],
    ['Ben', 8000, 'spmt-xp'],
  ]);
  assert.equal(summary.xpLeaderboard.error, null);

  const path2 = tempDb(t);
  const bare = new DshLoungePresenceService({ databasePath: path2, tenantId: 'spacemountainlive', now: () => '2026-12-17T15:00:00.000Z' });
  t.after(() => bare.close());
  const bareSummary = bare.summary();
  assert.equal(bareSummary.top5Source, 'live-viewers');
  assert.deepEqual(bareSummary.top5, []);
});

test('ChatTag stats honest: null IT without tag provider, real IT with one', async (t) => {
  const path = tempDb(t);
  const bare = new DshLoungePresenceService({ databasePath: path, tenantId: 'spacemountainlive', now: () => '2026-12-17T15:00:00.000Z', nebulaOrigin: '' });
  t.after(() => bare.close());
  assert.deepEqual(bare.summary().tagStats, {
    live: 0, online: 0, players: 0, playersSource: 'discord-online',
    itName: null, itSince: null, itMinutes: null, itSource: 'unavailable',
  });

  const path2 = tempDb(t);
  const tagged = new DshLoungePresenceService({
    databasePath: path2, tenantId: 'spacemountainlive', now: () => '2026-12-17T15:00:00.000Z',
    tagState: () => ({ itName: 'Ada', itSince: '2026-12-17T14:42:00.000Z', players: 37 }),
  });
  t.after(() => tagged.close());
  const stats = tagged.summary().tagStats;
  assert.equal(stats.itName, 'Ada');
  assert.equal(stats.itMinutes, 18);
  assert.equal(stats.players, 37);
  assert.equal(stats.playersSource, 'nebula-tag');
  assert.equal(stats.itSource, 'nebula-tag');
});

test('chat feed ingress is transport-agnostic (Twitch-ready) and dedupes double delivery', async (t) => {
  const path = tempDb(t);
  const service = new DshLoungePresenceService({ databasePath: path, tenantId: 'spacemountainlive', now: () => '2026-12-17T15:00:00.000Z' });
  t.after(() => service.close());
  await service.handleIngress({ transport: 'twitch', userId: 't1', displayName: 'TwitchFan', text: 'hello from twitch' });
  await service.handleIngress({ transport: 'discord', userId: 'd1', displayName: 'DiscordFan', text: '!checkin' });
  service.recordChatMessage('DiscordFan', '!checkin', 'discord');
  const feed = service.summary().chatFeed;
  assert.deepEqual(feed.map((m) => [m.displayName, m.source]), [
    ['TwitchFan', 'twitch'],
    ['DiscordFan', 'discord'],
  ]);
});

test('chat ring persists in sqlite across restart, capped at 30 and pruned after 24h', async (t) => {
  const path = tempDb(t);
  let now = '2026-12-17T15:00:00.000Z';
  const first = new DshLoungePresenceService({ databasePath: path, tenantId: 'spacemountainlive', now: () => now, nebulaOrigin: '' });
  for (let i = 0; i < 35; i++) first.recordChatMessage('Ada', `message ${i}`, 'discord');
  assert.equal(first.summary().chatFeed.length, 30);
  first.close();

  now = '2026-12-17T16:00:00.000Z';
  const reopened = new DshLoungePresenceService({ databasePath: path, tenantId: 'spacemountainlive', now: () => now, nebulaOrigin: '' });
  const feed = reopened.summary().chatFeed;
  assert.equal(feed.length, 30, 'newest 30 reload after restart');
  assert.equal(feed[0].text, 'message 5');
  assert.equal(feed[29].text, 'message 34');
  reopened.close();

  now = '2026-12-18T15:00:01.000Z';
  const stale = new DshLoungePresenceService({ databasePath: path, tenantId: 'spacemountainlive', now: () => now, nebulaOrigin: '' });
  t.after(() => stale.close());
  assert.deepEqual(stale.summary().chatFeed, [], 'messages older than 24h are pruned on load');
});

test('Nebula tag/state poll feeds tagStats and keeps last good on failure', async (t) => {
  const path = tempDb(t);
  let fail = false;
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push(String(url));
    assert.ok(init.signal instanceof AbortSignal, 'tag poll carries the 5s timeout signal');
    if (fail) throw new Error('node 2 unreachable');
    return { ok: true, status: 200, json: async () => ({ state: {
      currentItUserId: 'u2',
      players: [{ userId: 'u1', displayName: 'Ada' }, { userId: 'u2', displayName: 'Ben' }],
      lastTagAt: '2026-12-17T14:42:00.000Z',
    } }) };
  };
  const service = new DshLoungePresenceService({
    databasePath: path, tenantId: 'spacemountainlive', now: () => '2026-12-17T15:00:00.000Z',
    fetchImpl, nebulaOrigin: 'https://apollo-node-2.hostless.app',
  });
  t.after(() => service.close());
  await service.refreshTagState();
  assert.deepEqual(calls, ['https://apollo-node-2.hostless.app/v1/nebula-arcade/tag/state']);
  let summary = service.summary();
  assert.equal(summary.tagStats.itName, 'Ben', 'IT resolved from roster by currentItUserId');
  assert.equal(summary.tagStats.itMinutes, 18);
  assert.equal(summary.tagStats.players, 2);
  assert.equal(summary.tagStats.playersSource, 'nebula-tag');
  assert.equal(summary.tagStats.itSource, 'nebula-tag');
  assert.deepEqual(
    [summary.tag.configured, summary.tag.fetchedAt, summary.tag.error, summary.tag.playersSource],
    [true, '2026-12-17T15:00:00.000Z', null, 'nebula-tag'],
  );
  await service.refreshTagState();
  assert.equal(calls.length, 1, '60s cache window: no re-poll');

  fail = true;
  await service.refreshTagState(true);
  summary = service.summary();
  assert.equal(summary.tagStats.itName, 'Ben', 'last good tag state survives a Node 2 failure');
  assert.equal(summary.tagStats.players, 2);
  assert.match(summary.tag.error, /node 2 unreachable/);
});

test('XP fetch failure diagnostics name the step and cause (20s timeout)', async (t) => {
  const path = tempDb(t);
  const timeout = new Error('The operation was aborted due to timeout');
  timeout.name = 'TimeoutError';
  const service = new DshLoungePresenceService({
    databasePath: path, tenantId: 'spacemountainlive', now: () => '2026-12-17T15:00:00.000Z',
    xpOrigin: 'https://spmt.example', xpCredential: 'test-credential', nebulaOrigin: '',
    fetchImpl: async (url, init = {}) => {
      assert.ok(init.signal instanceof AbortSignal);
      if (String(url).endsWith('/v1/auth/service-token')) {
        return { ok: true, status: 200, json: async () => ({ accessToken: 'xp-token-test' }) };
      }
      throw timeout;
    },
  });
  t.after(() => service.close());
  await service.refreshXpTop5(true);
  const summary = service.summary();
  assert.equal(summary.top5Source, 'live-viewers', 'honest fallback while XP is down');
  assert.equal(summary.xpLeaderboard.step, 'leaderboard');
  assert.match(summary.xpLeaderboard.error, /^leaderboard: TimeoutError:/);
  assert.equal(summary.xpLeaderboard.timeoutMs, 20000);

  const path2 = tempDb(t);
  const tokenDown = new DshLoungePresenceService({
    databasePath: path2, tenantId: 'spacemountainlive', now: () => '2026-12-17T15:00:00.000Z',
    xpOrigin: 'https://spmt.example', xpCredential: 'test-credential', nebulaOrigin: '',
    fetchImpl: async () => { throw new Error('connect refused'); },
  });
  t.after(() => tokenDown.close());
  await tokenDown.refreshXpTop5(true);
  assert.equal(tokenDown.summary().xpLeaderboard.step, 'service-token');
  assert.match(tokenDown.summary().xpLeaderboard.error, /^service-token: connect refused/);
});
