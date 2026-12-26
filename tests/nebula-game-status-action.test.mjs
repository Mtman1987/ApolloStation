import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createNebulaArcadeSandboxHost } from '../apps/nebula-arcade/dist/nebula-arcade-sandbox-server.js';
import { NEBULA_ARCADE_GAMES, validateNebulaGameAction } from '../apps/nebula-arcade/dist/index.js';

test('status gate accepts every hub game with no args and rejects args', () => {
  assert.equal(NEBULA_ARCADE_GAMES.length, 20);
  for (const game of NEBULA_ARCADE_GAMES) {
    if (game.id !== 'quackverse') assert.ok(game.commands.includes('status'), `${game.id} hub advertises status`);
    assert.deepEqual(validateNebulaGameAction(game.id, 'status', []), { action: 'status', args: [] }, game.id);
    // tag/bingo/quackverse status-with-args was already accepted before this slice.
    if (!['tag', 'bingo', 'quackverse'].includes(game.id)) assert.throws(() => validateNebulaGameAction(game.id, 'status', ['extra']), /Unsupported/, game.id);
  }
});

test('HTTP status returns stats without joining the caller', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'nebula-status-'));
  const host = createNebulaArcadeSandboxHost({ databasePath: join(dir, 'games.db'), tenantId: 'tenant-a', channelId: 'channel-a', port: 0, host: '127.0.0.1' });
  try {
    await host.listen();
    const origin = `http://127.0.0.1:${host.server.address().port}`;
    const post = async (body) => {
      const response = await fetch(`${origin}/v1/nebula/game-actions`, { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ channel: 'channel-a', ...body }) });
      return { status: response.status, body: await response.json() };
    };
    assert.equal((await post({ gameId: 'pixelbattle', action: 'start', username: 'owner', isModerator: true })).status, 200);
    const before = await post({ gameId: 'pixelbattle', action: 'status', username: 'lurker' });
    assert.equal(before.status, 200);
    assert.equal(before.body.game.players.length, 0, 'status must not join the caller');
    assert.equal((await post({ gameId: 'pixelbattle', action: 'join', username: 'player-one' })).status, 200);
    const after = await post({ gameId: 'pixelbattle', action: 'status', username: 'lurker' });
    assert.equal(after.status, 200);
    assert.deepEqual(after.body.game.players.map((player) => player.username), ['player-one']);
  } finally {
    await host.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
