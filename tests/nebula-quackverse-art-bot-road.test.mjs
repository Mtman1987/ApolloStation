import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createNebulaArcadeLiveHost } from '../apps/nebula-arcade/dist/nebula-arcade-live-server.js';

// Donor bot road: the Quackverse art bot (scripts/quackverse-art-rebuild.mjs)
// writes with the route's own x-bot-secret and no browser session. The live
// server's blanket session gate exempts /api/quackverse/art so the route's
// own secret check is the gate for that road, while every other Nebula
// write path keeps the session gate.
async function withHost(run) {
  const dir = mkdtempSync(join(tmpdir(), 'nebula-quackverse-art-'));
  const host = createNebulaArcadeLiveHost({
    databasePath: join(dir, 'arcade.sqlite'), tenantId: 'spacemountainlive', channelId: 'room',
    spmtOrigin: 'http://spmt.example', publicOrigin: 'https://arcade.example',
    credential: 'service-credential-that-is-long-enough', host: '127.0.0.1', port: 0,
    fetchImpl: async (url) => {
      if (String(url).endsWith('/v1/session')) return new Response('no', { status: 401 });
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

test('quackverse art bot road reaches the route secret check; other writes keep the session gate', async () => {
  await withHost(async (origin) => {
    // No session, no bot secret: the route itself refuses with its own 401,
    // not the live server's blanket 403 sign-in gate.
    const postArt = await fetch(origin + '/api/quackverse/art', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ cardId: 1, variant: 'all' }),
    });
    assert.equal(postArt.status, 401);
    assert.equal((await postArt.json()).error, 'x-bot-secret authorization failed');

    // A wrong bot secret is still refused by the route's own check.
    const wrongSecret = await fetch(origin + '/api/quackverse/art', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-bot-secret': 'not-the-secret' }, body: JSON.stringify({ cardId: 1, variant: 'all' }),
    });
    assert.equal(wrongSecret.status, 401);
    assert.equal((await wrongSecret.json()).error, 'x-bot-secret authorization failed');

    // DELETE rides the same road and meets the same route check.
    const deleteArt = await fetch(origin + '/api/quackverse/art', {
      method: 'DELETE', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ cardId: 1, variant: 'all' }),
    });
    assert.equal(deleteArt.status, 401);
    assert.equal((await deleteArt.json()).error, 'x-bot-secret authorization failed');

    // The read road is untouched.
    const manifest = await fetch(origin + '/api/quackverse/art');
    assert.equal(manifest.status, 200);
    assert.equal(typeof (await manifest.json()).cards, 'object');

    // An unrelated Nebula write path without a session still gets the
    // blanket sign-in refusal.
    const gated = await fetch(origin + '/v1/nebula/game-actions', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ gameId: 'bingo', action: 'join', args: [] }),
    });
    assert.equal(gated.status, 403);
    assert.equal((await gated.json()).message, 'Sign in to Nebula Arcade');
  });
});
