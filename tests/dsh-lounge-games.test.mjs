import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { DshLoungeGames, parseLoungePaint, LOUNGE_ACTIVE_GAME_IDLE_EXPIRY_MS } from '../apps/discord-stream-hub/dist/lounge-games.js';
import { DshLoungeMediaLanes, normalizeDiscordCommand } from '../apps/discord-stream-hub/dist/lounge-media-lanes.js';
import { DshLoungeOverlayWeb } from '../apps/discord-stream-hub/dist/lounge-overlay.js';

function fixture(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-lounge-games-'));
  const games = new DshLoungeGames({
    databasePath: join(dir, 'games.sqlite'),
    now: () => '2026-12-16T19:30:00.000Z',
    devStore: false,
    nebulaOrigin: 'https://apollo-node-2.hostless.app',
    mosaicCredential: 'test-mosaic-credential-123456',
    fetchImpl: async () => new Response(JSON.stringify({ handled: true, reply: 'Mosaic queued.', generated: true }), { status: 200, headers: { 'content-type': 'application/json' } }),
    ...options,
  });
  t.after(() => { games.close(); rmSync(dir, { recursive: true, force: true }); });
  return games;
}

const discord = (content, author = { id: '111', username: 'viewer' }, extra = {}) =>
  normalizeDiscordCommand({ content, author, ...extra });

test('spmt <game> grammar reuses the Nebula catalog and puts the game on screen', async t => {
  const games = fixture(t);
  const joined = await games.handleCommand(discord('spmt bingo join'));
  assert.equal(joined.handled, true);
  assert.equal(joined.ok, true);
  assert.equal(joined.games.activeGame.id, 'bingo');
  assert.match(joined.games.activeGame.embedUrl, /apps\/nebula-arcade\?surface=standalone&view=game&game=bingo/);
  assert.equal(joined.games.players.length, 1);
  assert.equal(joined.games.catalog.length, 21, '20 Nebula games + Cosmic Mosaic');
  // A viewer in another game does not yank the screen; a mod switch does.
  const other = await games.handleCommand(discord('spmt wordstorm join', { id: '222', username: 'two' }));
  assert.equal(other.games.activeGame.id, 'bingo');
  assert.equal((await games.handleCommand(discord('!game wordstorm', { id: '222', username: 'two' }))).ok, false);
  const switched = await games.handleCommand({ transport: 'twitch', userId: 'mod1', text: '!game word storm', isMod: true });
  assert.equal(switched.games.activeGame.id, 'wordstorm');
  const listed = await games.handleCommand(discord('!games'));
  assert.match(listed.reply, /Cosmic Mosaic/);
  assert.match(listed.reply, /Word Storm/);
  const left = await games.handleCommand(discord('spmt bingo leave'));
  assert.equal(left.games.players.filter(p => p.gameId === 'bingo').length, 0);
  assert.equal((await games.handleCommand(discord('!sr https://youtu.be/dQw4w9WgXcQ'))).handled, false, 'media commands are not games');
});

test('!mosaic theme and paint forward to Nebula Node 2 and activate the mosaic card', async t => {
  const forwarded = [];
  const games = fixture(t, {
    fetchImpl: async (input, init) => {
      forwarded.push({ url: String(input), body: JSON.parse(init.body), auth: init.headers.authorization });
      return new Response(JSON.stringify({ handled: true, reply: 'Mosaic "red dragon" queued at position 1. Artwork generated and installed.', generated: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });
  const themed = await games.handleCommand(discord('!mosaic red dragon'));
  assert.equal(themed.ok, true);
  assert.match(themed.reply, /Artwork generated/);
  assert.equal(themed.games.activeGame.id, 'mosaic');
  assert.equal(themed.games.activeGame.embedUrl, 'https://apollo-node-2.hostless.app/mosaic');
  assert.equal(themed.games.mosaic.lastTheme, 'red dragon');
  assert.equal(themed.games.mosaic.lastForwardOk, true);
  assert.equal(forwarded[0].url, 'https://apollo-node-2.hostless.app/v1/nebula/mosaic/command');
  assert.equal(forwarded[0].body.text, '!mosaic red dragon');
  assert.equal(forwarded[0].auth, 'Bearer test-mosaic-credential-123456');

  const painted = await games.handleCommand(discord('spmt D12Y'));
  assert.equal(painted.ok, true);
  assert.equal(forwarded[1].body.text, '!mosaic paint D12 y');
  assert.equal(painted.games.mosaic.lastPaint, 'D12 y');
  assert.deepEqual(parseLoungePaint('spmt paint D12 yellow'), { coordinate: 'D12', color: 'yellow' });
  assert.equal(parseLoungePaint('spmt bingo join'), null);
});

test('mosaic degrades to a recorded request when Node 2 is unreachable', async t => {
  const games = fixture(t, { fetchImpl: async () => { throw new Error('connect ECONNREFUSED'); } });
  const result = await games.handleCommand(discord('!mosaic sleepy owl'));
  assert.equal(result.ok, true);
  assert.match(result.reply, /recorded/);
  assert.equal(result.games.mosaic.lastForwardOk, false);
  assert.equal(result.games.activeGame.id, 'mosaic');
});

test('games state persists in sqlite and mirrors to the dev-store sandbox', async t => {
  const saved = [];
  const games = fixture(t, {
    devStore: { enabled: true, load: async () => null, save: (key, value) => saved.push({ key, value }) },
  });
  await games.handleCommand(discord('spmt petrace join'));
  assert.equal(saved.at(-1).key, 'lounge-games:spacemountainlive');
  assert.equal(saved.at(-1).value.activeGame.id, 'petrace');
  assert.equal(games.view('spacemountainlive').activeGame.id, 'petrace');
});

test('command ingress delegates spmt/!mosaic to games without regressing media lanes', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-lounge-ingress-'));
  const overlay = new DshLoungeOverlayWeb(join(dir, 'state.sqlite'));
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://local');
    if (!await overlay.handle(req, res, url)) { res.writeHead(404); res.end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { overlay.close(); await new Promise(resolve => server.close(resolve)); rmSync(dir, { recursive: true, force: true }); });
  const base = 'http://127.0.0.1:' + server.address().port;
  const html = await (await fetch(base + '/apps/discord-stream-hub/overlay/lounge?tenant=spacemountainlive')).text();
  assert.match(html, /id="gameFrame"/);
  assert.match(html, /id="gamePill"/);
  assert.match(html, /applyGames/);
  const state = await (await fetch(base + '/apps/discord-stream-hub/api/lounge/state?tenant=spacemountainlive')).json();
  assert.equal(state.games.activeGame, null);
  assert.equal(state.games.catalog.length, 21);
  assert.equal(state.media.music.nowPlaying, null, 'media lanes untouched');
  const gamesState = await (await fetch(base + '/apps/discord-stream-hub/api/lounge/games?tenant=spacemountainlive')).json();
  assert.equal(gamesState.games.mosaic.generation, 'pollinations-free');
});

test('media lanes still handle their own commands with a delegate attached', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-lounge-delegate-'));
  const lanes = new DshLoungeMediaLanes({ databasePath: join(dir, 'lanes.sqlite'), devStore: false, commandCredential: 'test-command-credential-123456' });
  const games = new DshLoungeGames({ databasePath: join(dir, 'games.sqlite'), devStore: false, fetchImpl: async () => { throw new Error('offline'); } });
  lanes.setCommandDelegate(command => games.handleCommand(command));
  t.after(() => { lanes.close(); games.close(); rmSync(dir, { recursive: true, force: true }); });
  assert.equal(lanes.handleCommand(discord('!votebump creatorone')).ok, true);
  assert.equal(lanes.handleCommand(discord('spmt bingo join')).handled, false, 'sync media path leaves spmt for the delegate');
});

test('active game expires after 4h without action on the view path, stale actions filtered', async t => {
  assert.equal(LOUNGE_ACTIVE_GAME_IDLE_EXPIRY_MS, 4 * 60 * 60 * 1000);
  let now = '2026-12-16T19:30:00.000Z';
  const games = fixture(t, { now: () => now });
  const at = (iso) => { now = iso; };
  await games.handleCommand(discord('spmt bingo join'));
  assert.equal(games.view('spacemountainlive').activeGame.lastActionAt, '2026-12-16T19:30:00.000Z');
  at('2026-12-16T23:29:59.000Z');
  assert.equal(games.view('spacemountainlive').activeGame.id, 'bingo', 'still on screen just inside 4h');
  at('2026-12-16T23:30:00.000Z');
  const expired = games.view('spacemountainlive');
  assert.equal(expired.activeGame, null, 'expired at 4h idle');
  assert.equal(expired.players.filter(p => p.gameId === 'bingo').length, 0, 'stale roster pruned');
  assert.deepEqual(expired.recentActions, [], 'stale actions do not reach the chat rail');
  at('2026-12-16T20:00:00.000Z');
  assert.equal(games.view('spacemountainlive').activeGame, null, 'expiry persisted, not just filtered');
});

test('actions for the active game refresh expiry; other games do not', async t => {
  let now = '2026-12-16T19:30:00.000Z';
  const games = fixture(t, { now: () => now });
  await games.handleCommand(discord('spmt bingo join'));
  now = '2026-12-16T22:30:00.000Z';
  await games.handleCommand(discord('spmt bingo join', { id: '222', username: 'two' }));
  now = '2026-12-17T02:29:00.000Z';
  assert.equal(games.view('spacemountainlive').activeGame.id, 'bingo', 'refreshed action keeps it alive');
  now = '2026-12-17T02:30:00.000Z';
  assert.equal(games.view('spacemountainlive').activeGame, null);

  now = '2026-12-17T03:00:00.000Z';
  await games.handleCommand(discord('spmt bingo join'));
  now = '2026-12-17T06:00:00.000Z';
  const other = await games.handleCommand(discord('spmt wordstorm join', { id: '222', username: 'two' }));
  assert.equal(other.games.activeGame.id, 'bingo', 'viewer game does not yank the screen');
  now = '2026-12-17T07:00:01.000Z';
  const view = games.view('spacemountainlive');
  assert.equal(view.activeGame, null, 'other-game activity does not refresh the screen game');
  assert.deepEqual(view.recentActions.map(a => a.gameId), ['wordstorm'], 'only fresh actions remain');
});

test('command path expires a stale game before acting on it', async t => {
  let now = '2026-12-16T19:30:00.000Z';
  const games = fixture(t, { now: () => now });
  await games.handleCommand(discord('spmt bingo join'));
  now = '2026-12-17T00:30:00.000Z';
  const listed = await games.handleCommand(discord('!games'));
  assert.doesNotMatch(listed.reply, /On screen now/, 'stale game is not reported on screen');
  assert.equal(listed.games.activeGame, null);
  const switched = await games.handleCommand(discord('!game wordstorm', { id: '222', username: 'two' }));
  assert.equal(switched.ok, true, 'non-mod can start a game once the stale one expired');
  assert.equal(switched.games.activeGame.id, 'wordstorm');
});

test('legacy active game without lastActionAt expires from its last recorded action', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-lounge-games-legacy-'));
  const dbPath = join(dir, 'games.sqlite');
  const games = new DshLoungeGames({ databasePath: dbPath, now: () => '2026-12-18T12:00:00.000Z', devStore: false, fetchImpl: async () => { throw new Error('offline'); } });
  t.after(() => { games.close(); rmSync(dir, { recursive: true, force: true }); });
  await games.handleCommand(discord('spmt bingo join'));
  const db = new DatabaseSync(dbPath);
  const rewrite = (mutate) => {
    const row = db.prepare('SELECT body FROM dsh_lounge_games WHERE tenant_id=?').get('spacemountainlive');
    const body = JSON.parse(row.body); mutate(body);
    db.prepare('UPDATE dsh_lounge_games SET body=? WHERE tenant_id=?').run(JSON.stringify(body), 'spacemountainlive');
  };
  // Dec 16 verify-game shape: old `since`, no lastActionAt, fresh action.
  rewrite(body => { delete body.activeGame.lastActionAt; body.activeGame.since = '2026-12-16T19:40:00.000Z'; body.recentActions[0].at = '2026-12-18T11:00:00.000Z'; });
  assert.equal(games.view('spacemountainlive').activeGame.id, 'bingo', 'fresh recorded action keeps legacy game');
  rewrite(body => { body.recentActions[0].at = '2026-12-16T19:40:00.000Z'; });
  assert.equal(games.view('spacemountainlive').activeGame, null, 'legacy game idle since Dec 16 expires');
  db.close();
});
