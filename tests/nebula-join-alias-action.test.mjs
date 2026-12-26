import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createNebulaArcadeSandboxHost } from '../apps/nebula-arcade/dist/nebula-arcade-sandbox-server.js';
import { validateNebulaGameAction } from '../apps/nebula-arcade/dist/index.js';

// Donor hub join-alias words (game-hub JOIN_ALIASES) minus pack/quackpack/card,
// which the gate already accepted before this slice.
const ALIASES = {
  chaosmode: ['chaos'], chatgarden: ['garden', 'grow'], chatwars: ['wars'],
  chickenroyale: ['chicken', 'hatch'], colorsymphony: ['symphony', 'harmony'],
  colorwars: ['colors'], dancingparade: ['parade'], emojirain: ['rain'],
  emojitower: ['tower'], memorylane: ['memory'], petrace: ['pet', 'race'],
  phraseguess: ['phrase'], pixelbattle: ['pixel'], rhythmpulse: ['rhythm'],
  treasurehunt: ['treasure'], wordchain: ['chain'], wordstorm: ['storm'],
};

test('join-alias gate accepts each hub word for its own game only, no args', () => {
  for (const [game, words] of Object.entries(ALIASES)) {
    for (const word of words) {
      assert.deepEqual(validateNebulaGameAction(game, word, []), { action: word, args: [] }, `${game} ${word}`);
      assert.throws(() => validateNebulaGameAction(game, word, ['extra']), /Unsupported/, `${game} ${word} with args`);
      // The same word is not a join alias for a different game.
      const other = game === 'wordstorm' ? 'chatgarden' : 'wordstorm';
      assert.throws(() => validateNebulaGameAction(other, word, []), /Unsupported/, `${word} on ${other}`);
    }
  }
  // launch is chickenroyale's start alias and must normalize to start.
  assert.deepEqual(validateNebulaGameAction('chickenroyale', 'launch', []), { action: 'start', args: [] });
  assert.throws(() => validateNebulaGameAction('chickenroyale', 'launch', ['extra']), /Unsupported/);
  assert.throws(() => validateNebulaGameAction('tag', 'launch', []), /Unsupported/);
});

test('HTTP join alias joins the caller; launch still needs moderator control', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'nebula-alias-'));
  const host = createNebulaArcadeSandboxHost({ databasePath: join(dir, 'games.db'), tenantId: 'tenant-a', channelId: 'channel-a', port: 0, host: '127.0.0.1' });
  try {
    await host.listen();
    const origin = `http://127.0.0.1:${host.server.address().port}`;
    const post = async (body) => {
      const response = await fetch(`${origin}/v1/nebula/game-actions`, { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ channel: 'channel-a', ...body }) });
      return { status: response.status, body: await response.json() };
    };
    assert.equal((await post({ gameId: 'chatgarden', action: 'start', username: 'owner', isModerator: true })).status, 200);
    const joined = await post({ gameId: 'chatgarden', action: 'garden', username: 'player-one' });
    assert.equal(joined.status, 200);
    assert.deepEqual(joined.body.game.players.map((player) => player.username), ['player-one']);
    // launch normalizes to start, so a plain member cannot start chickenroyale with it.
    assert.equal((await post({ gameId: 'chickenroyale', action: 'launch', username: 'player-one' })).status, 403);
    assert.equal((await post({ gameId: 'chickenroyale', action: 'launch', username: 'owner', isModerator: true })).status, 200);
    const hatched = await post({ gameId: 'chickenroyale', action: 'hatch', username: 'player-two' });
    assert.equal(hatched.status, 200);
    assert.deepEqual(hatched.body.game.players.map((player) => player.username), ['player-two']);
  } finally {
    await host.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
