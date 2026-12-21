import assert from 'node:assert/strict';
import test from 'node:test';
import { generateKeyPairSync, sign } from 'node:crypto';
import { createServer } from 'node:http';
import {
  discordInteractionRoute,
  handleDiscordInteractionsRouter,
  verifyDiscordInteractionSignature,
} from '../apps/spacemountain-web/dist/discord-interactions-router.js';

function signer() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return {
    publicKeyHex: publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex'),
    signed(body, timestamp = String(Math.floor(Date.now() / 1000))) {
      const rawBody = JSON.stringify(body);
      return {
        body: rawBody,
        headers: {
          'content-type': 'application/json',
          'x-signature-timestamp': timestamp,
          'x-signature-ed25519': sign(null, Buffer.from(timestamp + rawBody), privateKey).toString('hex'),
        },
      };
    },
  };
}

test('routing: ping local, HearMeOut commands/components, everything else DSH', () => {
  assert.equal(discordInteractionRoute({ type: 1 }), 'ping');
  for (const name of ['sr', 'wr', 'np', 'songrequest', 'watchrequest', 'nowplaying']) {
    assert.equal(discordInteractionRoute({ type: 2, data: { name } }), 'hearmeout', name);
  }
  for (const custom_id of ['hmo_party_open', 'hmo_watch_control:next:x', 'request_song:room1', 'request_song_modal:room1', 'music_skip_btn', 'music_play_pause_btn', 'room_settings:room1', 'room_close:room1', 'join_queue:room1', 'mute_toggle:room1']) {
    assert.equal(discordInteractionRoute({ type: 3, data: { custom_id } }), 'hearmeout', custom_id);
  }
  for (const custom_id of ['application_start:moderation:123', 'calendar:next:2026-12', 'spmt_onboard', 'check_rank_123', 'partner:refresh:x', 'raid_signup_1']) {
    assert.equal(discordInteractionRoute({ type: 3, data: { custom_id } }), 'discord-stream-hub', custom_id);
  }
  assert.equal(discordInteractionRoute({ type: 2, data: { name: 'rank' } }), 'discord-stream-hub');
  assert.equal(discordInteractionRoute({ type: 5, data: { custom_id: 'application_submit:moderation:123' } }), 'discord-stream-hub');
});

test('signature verification accepts genuine, rejects forged/stale/malformed', () => {
  const crypto = signer();
  const { body, headers } = crypto.signed({ type: 1 });
  const ts = headers['x-signature-timestamp'];
  assert.equal(verifyDiscordInteractionSignature(Buffer.from(body), headers['x-signature-ed25519'], ts, crypto.publicKeyHex), true);
  assert.equal(verifyDiscordInteractionSignature(Buffer.from(body + ' '), headers['x-signature-ed25519'], ts, crypto.publicKeyHex), false);
  assert.equal(verifyDiscordInteractionSignature(Buffer.from(body), '00'.repeat(64), ts, crypto.publicKeyHex), false);
  assert.equal(verifyDiscordInteractionSignature(Buffer.from(body), headers['x-signature-ed25519'], '1770000000', crypto.publicKeyHex), false, 'stale replay');
  assert.equal(verifyDiscordInteractionSignature(Buffer.from(body), 'not-hex', ts, crypto.publicKeyHex), false);
  assert.equal(verifyDiscordInteractionSignature(Buffer.from(body), headers['x-signature-ed25519'], ts, ''), false);
  assert.equal(verifyDiscordInteractionSignature(Buffer.from(body), headers['x-signature-ed25519'], ts, 'zz'), false);
});

test('router answers PING locally, forwards signed body intact, 401 on bad signature, degrades on down upstream', async () => {
  const crypto = signer();
  const seen = [];
  const upstream = (label) => createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      seen.push({ label, path: req.url, signature: req.headers['x-signature-ed25519'], body: Buffer.concat(chunks).toString() });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ type: 4, data: { content: label } }));
    });
  });
  const hmo = upstream('hearmeout'), dsh = upstream('dsh');
  await Promise.all([hmo, dsh].map((s) => new Promise((r) => s.listen(0, '127.0.0.1', r))));
  const options = {
    publicKeyHex: crypto.publicKeyHex,
    hearMeOutOrigin: `http://127.0.0.1:${hmo.address().port}`,
    discordStreamHubOrigin: `http://127.0.0.1:${dsh.address().port}`,
  };
  const router = createServer(async (req, res) => {
    const handled = await handleDiscordInteractionsRouter(req, res, new URL(req.url, 'http://localhost'), options);
    if (!handled) { res.writeHead(404); res.end(); }
  });
  await new Promise((r) => router.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${router.address().port}/api/discord/interactions`;
  const post = (body) => fetch(base, { method: 'POST', ...crypto.signed(body) });
  try {
    const ping = await post({ type: 1 });
    assert.equal(ping.status, 200);
    assert.deepEqual(await ping.json(), { type: 1 });
    assert.equal(seen.length, 0, 'PING never forwarded');

    const sr = await post({ type: 2, data: { name: 'sr', options: [{ name: 'query', value: 'song' }] } });
    assert.equal((await sr.json()).data.content, 'hearmeout');
    assert.equal(seen.at(-1).path, '/api/discord/interactions');
    assert.match(seen.at(-1).signature, /^[0-9a-f]{128}$/, 'signature forwarded for downstream verify');

    const component = await post({ type: 3, data: { custom_id: 'application_start:moderation:123456789' } });
    assert.equal((await component.json()).data.content, 'dsh');
    assert.equal(seen.at(-1).path, '/api/discord-stream-hub/interactions');

    const forged = crypto.signed({ type: 2, data: { name: 'sr' } });
    forged.body = forged.body.replace('"sr"', '"np"');
    const bad = await fetch(base, { method: 'POST', ...forged });
    assert.equal(bad.status, 401);
    assert.equal((await bad.json()).error, 'invalid_signature');

    assert.equal((await fetch(base)).status, 405);

    // Down upstream degrades to an ephemeral Discord reply, not a crash/502.
    await new Promise((r) => hmo.close(r));
    const down = await post({ type: 2, data: { name: 'np' } });
    assert.equal(down.status, 200);
    const downBody = await down.json();
    assert.equal(downBody.type, 4);
    assert.equal(downBody.data.flags, 64);
  } finally {
    router.closeAllConnections(); dsh.closeAllConnections();
    await Promise.allSettled([new Promise((r) => router.close(r)), new Promise((r) => dsh.close(r))]);
  }
});

test('router without a valid public key stays out of the way (legacy forwarding)', async () => {
  const req = { method: 'POST', headers: {} };
  const res = { writeHead() { throw new Error('must not answer'); }, end() {} };
  assert.equal(await handleDiscordInteractionsRouter(req, res, new URL('http://x/api/discord/interactions'), {}), false);
  assert.equal(await handleDiscordInteractionsRouter(req, res, new URL('http://x/api/discord/interactions'), { publicKeyHex: 'nope' }), false);
  assert.equal(await handleDiscordInteractionsRouter(req, res, new URL('http://x/other'), { publicKeyHex: 'a'.repeat(64) }), false);
});
