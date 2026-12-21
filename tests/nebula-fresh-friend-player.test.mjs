import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { createNebulaArcadeLiveHost } from '../apps/nebula-arcade/dist/nebula-arcade-live-server.js';
import { renderNebulaArcadePage, NEBULA_ARCADE_BROWSER_JS } from '../apps/nebula-arcade/dist/nebula-arcade-page.js';
import { renderNebulaControlPage } from '../apps/nebula-arcade/dist/control-page.js';

// Fresh friends hold only their own tenant_usr_* tenant. They are players in
// MT's community pool; moderator/admin still requires a role in the arcade
// tenant itself (owning a personal tenant grants nothing here).
const PRINCIPALS = {
  friend: { actorId: 'usr_friend', username: 'friend', tenantIds: ['tenant_usr_friend'], tenantRoles: { tenant_usr_friend: 'owner' } },
  mt: { actorId: 'usr_mt', username: 'mtman1987', tenantIds: ['spacemountainlive'], tenantRoles: { spacemountainlive: 'owner' } },
};

async function withHost(run) {
  const dir = mkdtempSync(join(tmpdir(), 'nebula-fresh-friend-'));
  const host = createNebulaArcadeLiveHost({
    databasePath: join(dir, 'arcade.sqlite'), tenantId: 'spacemountainlive', channelId: 'room',
    spmtOrigin: 'http://spmt.example', publicOrigin: 'https://arcade.example',
    credential: 'service-credential-that-is-long-enough', host: '127.0.0.1', port: 0,
    fetchImpl: async (url, init) => {
      if (String(url).endsWith('/v1/session')) {
        const who = /spmt_token=(\w+)/.exec(init?.headers?.cookie || '')?.[1];
        return PRINCIPALS[who] ? Response.json(PRINCIPALS[who]) : new Response('no', { status: 401 });
      }
      throw new Error('Unexpected provider access');
    },
  });
  try {
    await host.listen();
    await run(`http://127.0.0.1:${host.server.address().port}`);
  } finally {
    await host.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
const as = (who) => ({ cookie: `spmt_token=${who}` });
const post = (origin, path, who, body) => fetch(origin + path, {
  method: 'POST', headers: { origin, ...as(who), 'content-type': 'application/json' }, body: JSON.stringify(body),
});

test('foreign-tenant friend is a non-moderator player; admin gates stay shut; MT moderator passes', async () => {
  await withHost(async (origin) => {
    const control = '/apps/nebula-arcade?action=control';
    // Signed out still rejected.
    assert.equal((await fetch(origin + control + '&route=state')).status, 403);

    // Friend: control state 200, player, not moderator, no admin payloads.
    const stateResponse = await fetch(origin + control + '&route=state', { headers: as('friend') });
    assert.equal(stateResponse.status, 200);
    const state = await stateResponse.json();
    assert.equal(state.player.userId, 'usr_friend');
    assert.equal(state.player.moderator, false);
    assert.equal(state.settings, undefined);
    assert.equal(state.blacklist, undefined);

    // Friend player writes work (enrollment + Bingo play needs the game
    // running, so MT starts it first below; enrollment is a plain write).
    const enrolled = await post(origin, control + '&route=enrollment', 'friend', { enrolled: true });
    assert.equal(enrolled.status, 200);

    // Friend admin attempts are 403 even claiming admin fields.
    for (const [route, body] of [
      ['running', { gameId: 'bingo', running: true, isAdmin: true, userId: 'usr_mt' }],
      ['settings', { gameId: 'bingo', settings: {} }],
      ['blacklist', { kind: 'player', subject: 'x', blocked: true }],
      ['tag-admin', { action: 'reset-scores' }],
    ]) {
      assert.equal((await post(origin, control + '&route=' + route, 'friend', body)).status, 403, route);
    }
    // Overlay scenes + Tag rotation stay moderator-only for the friend.
    assert.equal((await post(origin, '/v1/nebula/overlay-scenes', 'friend', { id: 'x', name: 'X', gameIds: ['tag'] })).status, 403);
    assert.equal((await post(origin, '/v1/nebula-arcade/tag/rotation', 'friend', {})).status, 403);
    assert.equal((await fetch(origin + '/v1/nebula-arcade/support', { headers: as('friend') })).status, 403);

    // MT (owner of spacemountainlive) is moderator and can start Bingo.
    const mtState = await (await fetch(origin + control + '&route=state', { headers: as('mt') })).json();
    assert.equal(mtState.player.moderator, true);
    assert.ok(mtState.settings);
    assert.equal((await post(origin, control + '&route=running', 'mt', { gameId: 'bingo', running: true })).status, 200);

    // Friend can now play Bingo and join/leave via game-actions; identity is
    // rewritten server-side, so spoofed moderator fields do not stick.
    const play = await post(origin, control + '&route=play', 'friend', { gameId: 'bingo', action: 'card' });
    assert.equal(play.status, 200);
    const joinResponse = await post(origin, '/v1/nebula/game-actions', 'friend',
      { gameId: 'bingo', action: 'join', args: [], userId: 'usr_mt', username: 'mtman1987', isModerator: true, isAdmin: true });
    assert.equal(joinResponse.status, 200);
    const joined = await joinResponse.json();
    assert.equal(joined.action.actorId, 'usr_friend');
    assert.ok(joined.game.players.some((player) => player.username === 'friend' && player.active));
    // Friend still cannot start/stop a game through game-actions.
    assert.equal((await post(origin, '/v1/nebula/game-actions', 'friend',
      { gameId: 'bingo', action: 'stop', args: [], isModerator: true })).status, 403);
    const leaveResponse = await post(origin, '/v1/nebula/game-actions', 'friend', { gameId: 'bingo', action: 'leave', args: [] });
    assert.equal(leaveResponse.status, 200);
    assert.ok(!(await leaveResponse.json()).game.players.some((player) => player.username === 'friend'));

    // Tag console message works for the friend as a plain player.
    const tag = await post(origin, '/v1/nebula-arcade/tag/message', 'friend',
      { messageId: 'friend-1', userId: 'spoof', username: 'spoof', text: 'spmt tag join', roles: ['moderator'] });
    assert.equal(tag.status, 200);
  });
});

test('dead links fixed: shell surface preserved, Preview Studio on Node 1, Join/Leave present, no #open-settings', () => {
  const home = renderNebulaArcadePage({ nonce: 'n', tenantId: 'spacemountainlive', channelId: 'room', shellSurface: true, view: 'home', spmtOrigin: 'https://node1.example' });
  assert.match(home, /view=controls&surface=shell/);

  const detail = renderNebulaArcadePage({ nonce: 'n', tenantId: 'spacemountainlive', channelId: 'room', shellSurface: true, view: 'game', gameId: 'bingo', spmtOrigin: 'https://node1.example' });
  assert.match(detail, /data-game-action="join" data-game-id="bingo"/);
  assert.match(detail, /data-game-action="leave" data-game-id="bingo"/);
  assert.match(detail, /https:\/\/node1\.example\/simulation-rooms/);
  assert.doesNotMatch(detail, /href="\/simulation-rooms"/);
  // Without a known Node 1 origin the Preview Studio link is omitted, not dead.
  const noOrigin = renderNebulaArcadePage({ nonce: 'n', tenantId: 't', channelId: 'room', shellSurface: false, view: 'game', gameId: 'bingo' });
  assert.doesNotMatch(noOrigin, /simulation-rooms/);
  new vm.Script(NEBULA_ARCADE_BROWSER_JS);
  assert.match(NEBULA_ARCADE_BROWSER_JS, /\/v1\/nebula\/game-actions/);
  assert.doesNotMatch(NEBULA_ARCADE_BROWSER_JS, /open-settings/);

  const controls = renderNebulaControlPage('controls', 'quackverse', true);
  for (const view of ['games', 'stats', 'controls', 'mosaic', 'commands']) {
    assert.match(controls, new RegExp(`view=${view}&surface=shell`), view);
  }
  assert.doesNotMatch(renderNebulaControlPage('controls'), /surface=shell/);

  const shell = readFileSync(new URL('../apps/spacemountain/src/shell-ui-base.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(shell, /open-settings/);
  assert.match(shell, /"nebula-arcade": \[[\s\S]*?\?view=games&surface=shell[\s\S]*?\?view=controls&surface=shell[\s\S]*?\?view=stats&surface=shell/);
});
