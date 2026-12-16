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
  const service = new DshLoungePresenceService({ databasePath: path, tenantId: 'spacemountainlive', now: () => now });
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
