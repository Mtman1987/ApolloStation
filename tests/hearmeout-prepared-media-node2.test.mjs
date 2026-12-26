import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mediaBinary } from '../scripts/test-media-binaries.mjs';
import { createPreparedMediaHandler } from '../services/hearmeout-voice/prepared-media.mjs';
import { HearMeOutPreparedMedia, preparedHearMeOutEnvironment } from '../apps/hearmeout/dist/prepared-media.js';

const id = 'abcdefghijk';
const authorization = 'Bearer fixture-worker-credential-1234';

test('donor prepared-media routes serve on Node 2 loopback and feed the Apollo adapter', { timeout: 40000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'hmo-prepared-node2-'));
  let server;
  try {
    const handler = createPreparedMediaHandler({
      cacheDir: join(root, 'music'),
      hlsDir: join(root, 'watch-hls'),
      legacySrc: new URL('../apps/hearmeout/legacy-worker/src', import.meta.url).pathname,
      ffmpegBinary: mediaBinary('ffmpeg'),
    });
    server = createServer(async (req, res) => {
      if (req.headers.authorization !== authorization) { res.writeHead(401); res.end(); return; }
      const handled = await handler(req, res, new URL(req.url, 'http://127.0.0.1'));
      if (!handled) { res.writeHead(404); res.end(); }
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    const headers = { authorization };

    // Cold: donor 409, nothing invented.
    const cold = await fetch(`${origin}/watch/youtube/browser/${id}/prepare`, { method: 'POST', headers });
    assert.equal(cold.status, 409);
    assert.match((await cold.json()).error, /uploaded before playback/);
    assert.deepEqual(await (await fetch(`${origin}/watch/youtube/browser/${id}`, { headers })).json(),
      { audio: false, video: false, hls: false });

    // Upload real donor-shaped browser audio, prepare, read HLS.
    execFileSync(mediaBinary('ffmpeg'), ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi',
      '-i', 'sine=frequency=440:sample_rate=44100', '-t', '3', '-c:a', 'aac', join(root, 'audio.m4a')], { timeout: 30000 });
    const audio = await readFile(join(root, 'audio.m4a'));
    const upload = await fetch(`${origin}/watch/youtube/browser/${id}/audio`,
      { method: 'POST', headers: { ...headers, 'content-type': 'application/octet-stream' }, body: audio });
    assert.deepEqual(await upload.json(), { ok: true, bytes: audio.length });

    const prepared = new HearMeOutPreparedMedia({ origin, authorization, tenantId: 'owner-tenant' });
    const resolved = await prepared.upstream(id);
    assert.equal(resolved.videoUrl, `${origin}/watch/youtube/hls/${id}/index.m3u8`);
    const manifest = await (await fetch(resolved.videoUrl, { headers })).text();
    assert.match(manifest, /^#EXTM3U/);
    const segment = manifest.split('\n').find((line) => line.trim().endsWith('.ts')).trim();
    const ranged = await fetch(`${origin}/watch/youtube/hls/${id}/${segment}`,
      { headers: { ...headers, range: 'bytes=0-99' } });
    assert.equal(ranged.status, 206);
    assert.equal((await ranged.arrayBuffer()).byteLength, 100);

    // Env binding: loopback accepted, retired Fly rejected.
    const configured = preparedHearMeOutEnvironment({
      HEARMEOUT_PREPARED_MEDIA_ENABLED: '1', HEARMEOUT_VOICE_BRIDGE_ORIGIN: origin,
      HEARMEOUT_VOICE_BRIDGE_AUTHORIZATION: authorization, HEARMEOUT_MEDIA_TENANT_ID: 'owner-tenant',
    });
    assert.equal(configured.origin, origin);
    assert.throws(() => preparedHearMeOutEnvironment({
      HEARMEOUT_PREPARED_MEDIA_ENABLED: '1', HEARMEOUT_VOICE_BRIDGE_ORIGIN: 'https://hmo-dj-worker.fly.dev',
      HEARMEOUT_VOICE_BRIDGE_AUTHORIZATION: authorization, HEARMEOUT_MEDIA_TENANT_ID: 'owner-tenant',
    }), /incomplete/);
  } finally {
    server?.close();
    await rm(root, { recursive: true, force: true });
  }
});
