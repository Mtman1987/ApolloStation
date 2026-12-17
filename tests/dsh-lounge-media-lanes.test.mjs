import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  DshLoungeMediaLanes,
  normalizeDiscordCommand,
  normalizeTwitchCommand,
  parseTwitchLogin,
  parseYouTubeVideoId,
} from '../apps/discord-stream-hub/dist/lounge-media-lanes.js';

function fixture(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-lounge-lanes-'));
  let now = '2026-12-16T19:00:00.000Z';
  const lanes = new DshLoungeMediaLanes({
    databasePath: join(dir, 'lanes.sqlite'),
    now: () => now,
    devStore: false,
    commandCredential: 'test-command-credential-123456',
    advanceMinAgeMs: 0,
    ...options,
  });
  t.after(() => { lanes.close(); rmSync(dir, { recursive: true, force: true }); });
  return { lanes, setNow: value => { now = value; } };
}

const discord = (content, author = { id: '111', username: 'viewer' }, extra = {}) =>
  normalizeDiscordCommand({ content, author, ...extra });

test('music !sr queues YouTube embeds, dedupes, and advances', t => {
  const { lanes } = fixture(t);
  const first = lanes.handleCommand(discord('!sr https://www.youtube.com/watch?v=dQw4w9WgXcQ'));
  assert.equal(first.ok, true);
  assert.equal(first.state.music.nowPlaying.videoId, 'dQw4w9WgXcQ');
  const second = lanes.handleCommand(discord('!sr https://youtu.be/abcdefghijk', { id: '222', username: 'two' }));
  assert.equal(second.state.music.queue.length, 1);
  assert.equal(lanes.handleCommand(discord('!sr dQw4w9WgXcQ')).ok, false);
  assert.equal(lanes.handleCommand(discord('!sr some song name')).ok, false);
  const headId = first.state.music.nowPlaying.id;
  const advanced = lanes.advanceMusic('spacemountainlive', headId);
  assert.equal(advanced.music.nowPlaying.videoId, 'abcdefghijk');
  // A non-requester non-mod cannot skip; a mod can.
  assert.equal(lanes.handleCommand(discord('!skip', { id: '999', username: 'rando' })).ok, false);
  assert.equal(lanes.handleCommand({ transport: 'twitch', userId: 'mod1', text: '!skip', isMod: true }).ok, true);
  assert.equal(lanes.view('spacemountainlive').music.nowPlaying, null);
});

test('spotlight !votebump counts distinct votes and swaps at threshold; !bump is mod-only', t => {
  const { lanes, setNow } = fixture(t);
  assert.equal(lanes.handleCommand(discord('!votebump @CreatorOne')).state.spotlight.candidates[0].votes, 1);
  assert.equal(lanes.handleCommand(discord('!votebump creatorone')).ok, false, 'same voter twice');
  lanes.handleCommand(discord('!votebump https://twitch.tv/creatorone', { id: '222', username: 'two' }));
  const winner = lanes.handleCommand(discord('!votebump creatorone', { id: '333', username: 'three' }));
  assert.equal(winner.state.spotlight.current.login, 'creatorone');
  assert.equal(winner.state.spotlight.current.via, 'votebump');
  assert.equal(lanes.handleCommand(discord('!bump othercreator')).ok, false, 'viewer bump refused');
  const bumped = lanes.handleCommand({ transport: 'discord', userId: 'mod', text: '!bump othercreator', isMod: true });
  assert.equal(bumped.state.spotlight.current.login, 'othercreator');
  assert.equal(lanes.handleCommand(discord('!votebump spacemountainlive')).ok, false);
  setNow('2026-12-16T21:00:01.000Z');
  assert.equal(lanes.view('spacemountainlive').spotlight.current, null, 'spotlight expires');
});

test('movie !wr queues wiring only: search proxy path, playback gated, no stream', t => {
  const { lanes } = fixture(t);
  const result = lanes.handleCommand(discord('!wr The Matrix'));
  assert.equal(result.ok, true);
  const item = result.state.movie.queue[0];
  assert.equal(item.query, 'The Matrix');
  assert.equal(item.searchPath, '/api/movie-night/search?q=The%20Matrix');
  assert.equal(item.playback.enabled, false);
  assert.equal(item.playback.streamPath, null);
  assert.match(item.playback.reason, /one connection/);
  assert.equal(result.state.movie.playbackEnabled, false);
});

test('transport normalization: Discord-shaped and Twitch-shaped payloads, bots ignored', () => {
  assert.equal(normalizeDiscordCommand({ content: '!sr x', author: { id: '1', username: 'bot', bot: true } }), null);
  const mod = normalizeDiscordCommand({
    content: '!bump creator', author: { id: '42', username: 'mod' },
    member: { permissions: String(0x2000) },
  });
  assert.equal(mod.isMod, true);
  const twitch = normalizeTwitchCommand({ username: 'Viewer', message: '!votebump creator', badges: { moderator: '1' } });
  assert.equal(twitch.transport, 'twitch');
  assert.equal(twitch.isMod, true);
  assert.equal(parseYouTubeVideoId('https://www.youtube.com/shorts/abcdefghijk'), 'abcdefghijk');
  assert.equal(parseTwitchLogin('@Some_Creator'), 'some_creator');
  assert.equal(parseTwitchLogin('not a login!!'), null);
});

test('command ingress HTTP requires the shared credential and accepts Discord-shaped payloads', async t => {
  const { lanes } = fixture(t);
  const call = async (headers, body) => {
    let status = 0; let payload = '';
    const request = {
      method: 'POST', headers,
      async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body)); },
    };
    const response = {
      writeHead(code) { status = code; },
      end(bytes) { payload = Buffer.from(bytes).toString('utf8'); },
    };
    const handled = await lanes.handleHttp(request, response, new URL('http://localhost/apps/discord-stream-hub/api/lounge/command'));
    return { handled, status, json: JSON.parse(payload) };
  };
  const body = { transport: 'discord', payload: { content: '!votebump creatorone', author: { id: '111', username: 'viewer' } } };
  assert.equal((await call({}, body)).status, 401);
  const ok = await call({ authorization: 'Bearer test-command-credential-123456' }, body);
  assert.equal(ok.status, 200);
  assert.equal(ok.json.ok, true);
  assert.equal(ok.json.state.spotlight.candidates[0].login, 'creatorone');
});

test('queue state persists in sqlite and mirrors to the dev-store sandbox', async t => {
  const saved = [];
  const backend = {
    enabled: true,
    load: async () => null,
    save: (key, value) => saved.push({ key, value }),
  };
  const { lanes } = fixture(t, { devStore: backend });
  lanes.handleCommand(discord('!sr https://youtu.be/dQw4w9WgXcQ'));
  assert.equal(saved.length, 1);
  assert.equal(saved[0].key, 'lounge-media-lanes:spacemountainlive');
  assert.equal(saved[0].value.music[0].videoId, 'dQw4w9WgXcQ');
  assert.equal(lanes.view('spacemountainlive').commandIngress.configured, true);
});

test('mod controls: layout/vol/pause/clear/ignore are mod-gated state', t => {
  const { lanes } = fixture(t);
  const mod = (text) => lanes.handleCommand({ transport: 'discord', userId: 'mod1', displayName: 'Mod', text, isMod: true });
  // Viewers can read, never set.
  assert.match(lanes.handleCommand(discord('!layout')).reply, /layout: default/);
  assert.equal(lanes.handleCommand(discord('!layout spotlight')).ok, false);
  assert.equal(lanes.handleCommand(discord('!vol 10')).ok, false);
  assert.equal(lanes.handleCommand(discord('!pause')).ok, false);
  assert.equal(lanes.handleCommand(discord('!ignore @x')).ok, false);
  assert.equal(mod('!layout spotlight').state.presentation.controls.layout, 'spotlight');
  assert.equal(mod('!layout bogus').ok, false);
  assert.equal(mod('!layout reset').state.presentation.controls.layout, 'default');
  assert.equal(mod('!vol 40').state.presentation.controls.volume.music, 40);
  assert.equal(mod('!vol stella up').state.presentation.controls.volume.stella, 65);
  assert.equal(mod('!vol spotlight mute').state.presentation.controls.volume.spotlight, 0);
  assert.equal(mod('!vol 999').state.presentation.controls.volume.music, 100);
  // Pause holds queue advance; resume releases it.
  lanes.handleCommand(discord('!sr https://youtu.be/dQw4w9WgXcQ'));
  lanes.handleCommand(discord('!sr https://youtu.be/abcdefghijk', { id: '222', username: 'two' }));
  const headId = lanes.view('spacemountainlive').music.nowPlaying.id;
  assert.equal(mod('!pause').state.presentation.controls.paused.music, true);
  assert.equal(lanes.advanceMusic('spacemountainlive', headId).music.nowPlaying.id, headId, 'paused lane does not advance');
  mod('!resume');
  assert.equal(lanes.advanceMusic('spacemountainlive', headId).music.nowPlaying.videoId, 'abcdefghijk');
  assert.equal(mod('!pause all').state.presentation.controls.paused.spotlight, true);
  mod('!resume all');
  // Ignore list blocks request lanes by id and by name; unignore restores.
  assert.equal(mod('!ignore <@999>').ok, true);
  assert.equal(lanes.handleCommand(discord('!sr https://youtu.be/12345678901', { id: '999', username: 'troll' })).ok, false);
  assert.equal(lanes.handleCommand(discord('!votebump creatorone', { id: '999', username: 'troll' })).ok, false);
  assert.match(mod('!ignorelist').reply, /999/);
  mod('!unignore 999');
  assert.equal(lanes.handleCommand(discord('!votebump creatorone', { id: '999', username: 'troll' })).ok, true);
  // Lane-scoped skip/clear.
  mod('!bump creatorone');
  assert.equal(lanes.handleCommand(discord('!skip spotlight')).ok, false, 'viewer lane skip refused');
  assert.equal(mod('!skip spotlight').state.spotlight.current, null);
  assert.equal(mod('!clear votes').state.spotlight.candidates.length, 0);
  assert.equal(mod('!clear all').state.music.nowPlaying, null);
});

test('BRB presentation: mod !brb/!back flip the fallback card state, viewers cannot', t => {
  const { lanes } = fixture(t);
  assert.equal(lanes.view('spacemountainlive').presentation.brb.active, false);
  assert.equal(lanes.handleCommand(discord('!brb')).ok, false, 'viewer brb refused');
  const brb = lanes.handleCommand({ transport: 'twitch', userId: 'mod1', displayName: 'ModOne', text: '!brb grabbing coffee', isMod: true });
  assert.equal(brb.ok, true);
  assert.equal(brb.state.presentation.brb.active, true);
  assert.equal(brb.state.presentation.brb.message, 'grabbing coffee');
  assert.equal(brb.state.presentation.brb.by, 'ModOne');
  assert.equal(brb.state.presentation.brb.since, '2026-12-16T19:00:00.000Z');
  // Music lane is untouched by BRB.
  lanes.handleCommand(discord('!sr https://youtu.be/dQw4w9WgXcQ'));
  assert.equal(lanes.view('spacemountainlive').presentation.brb.active, true);
  assert.equal(lanes.handleCommand(discord('!back')).ok, false, 'viewer back refused');
  const back = lanes.handleCommand({ transport: 'discord', userId: 'mod', text: '!back', isMod: true });
  assert.equal(back.ok, true);
  assert.equal(back.state.presentation.brb.active, false);
  assert.equal(back.state.music.nowPlaying.videoId, 'dQw4w9WgXcQ');
});
