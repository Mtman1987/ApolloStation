import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startHearMeOutWebServerFromEnvironment } from '../apps/hearmeout/dist/web-server-v3.js';

// Regression for the 2026-12-26 Node 2 outage. PR #926 wired the prepared-
// media enable flag and the broadcast cache path into the web environment.
// On Hostless there is no ffmpeg: the broadcast encoder's binary check
// failed the first boot attempt, the degrade-retry stripped the voice-bridge
// variables, and the prepared-media binding then threw on the stripped
// environment — the retry died, the supervisor restarted it, and HearMeOut
// answered 503 app_unavailable in a loop. Prepared media and the broadcast
// encoder are optional capabilities of this server, never conditions of its
// existence: with either unavailable the server must still boot and serve
// its normal routes, and the affected routes answer for themselves.

async function bootAndProbe(environment) {
  const host = await startHearMeOutWebServerFromEnvironment(environment);
  try {
    const origin = `http://127.0.0.1:${host.server.address().port}`;
    const health = await fetch(`${origin}/health/ready`);
    assert.equal(health.status, 200);
    const healthBody = await health.json();
    assert.equal(healthBody.appId, 'hearmeout');
    assert.equal(healthBody.state, 'ready');
    // A normal API route answers its own sign-in refusal once the server is
    // actually listening, instead of the request dying with the boot.
    const rooms = await fetch(`${origin}/api/hearmeout/rooms`);
    assert.equal(rooms.status, 401);
    assert.match((await rooms.json()).message, /Sign in to SpaceMountain before using Hear Me Out/);
    const provision = await fetch(`${origin}/api/hearmeout/crew-table/provision`, { method: 'POST' });
    assert.equal(provision.status, 401);
  } finally {
    await host.close();
  }
}

async function withSpmtStub(run) {
  const dir = await mkdtemp(join(tmpdir(), 'hmo-boot-degraded-'));
  // SPMT session stub: every session lookup is refused, so API routes must
  // answer their normal sign-in refusal once the server is up.
  const spmt = createServer((request, response) => {
    response.writeHead(401, { 'content-type': 'application/json' });
    response.end('{}');
  });
  await new Promise((resolve) => spmt.listen(0, '127.0.0.1', resolve));
  try {
    await run(dir, `http://127.0.0.1:${spmt.address().port}`);
  } finally {
    spmt.close();
    await rm(dir, { recursive: true, force: true });
  }
}

test('HearMeOut boots with ffmpeg absent and the prepared-media binding incomplete', { timeout: 30000 }, async () => {
  await withSpmtStub(async (dir, spmtOrigin) => {
    await bootAndProbe({
      SPMT_ORIGIN: spmtOrigin,
      HEARMEOUT_ROOM_DATABASE_PATH: join(dir, 'rooms.db'),
      PORT: '0',
      HOST: '127.0.0.1',
      // Enabled but incomplete (no bridge origin/authorization): exactly
      // the shape the boot degrade-retry produces after stripping the
      // bridge, and the shape that used to throw at boot.
      HEARMEOUT_PREPARED_MEDIA_ENABLED: '1',
      HEARMEOUT_MEDIA_TENANT_ID: 'owner-tenant',
      // Broadcast configured, but its binaries do not exist on this machine.
      HEARMEOUT_BROADCAST_CACHE_PATH: join(dir, 'broadcast-cache'),
      HEARMEOUT_FFMPEG_BINARY: join(dir, 'no-ffmpeg'),
      HEARMEOUT_FFPROBE_BINARY: join(dir, 'no-ffprobe'),
    });
  });
});

test('HearMeOut degrade-retry survives stripping the bridge from a prepared-media boot', { timeout: 30000 }, async () => {
  await withSpmtStub(async (dir, spmtOrigin) => {
    await bootAndProbe({
      SPMT_ORIGIN: spmtOrigin,
      HEARMEOUT_ROOM_DATABASE_PATH: join(dir, 'rooms.db'),
      PORT: '0',
      HOST: '127.0.0.1',
      // Origin without authorization fails the first boot attempt on the
      // "configured together" check; the retry strips both variables,
      // which is what used to make the prepared-media binding throw and
      // kill the process on Node 2.
      HEARMEOUT_VOICE_BRIDGE_ORIGIN: 'http://127.0.0.1:3215',
      HEARMEOUT_PREPARED_MEDIA_ENABLED: '1',
      HEARMEOUT_MEDIA_TENANT_ID: 'owner-tenant',
      HEARMEOUT_BROADCAST_CACHE_PATH: join(dir, 'broadcast-cache'),
      HEARMEOUT_FFMPEG_BINARY: join(dir, 'no-ffmpeg'),
      HEARMEOUT_FFPROBE_BINARY: join(dir, 'no-ffprobe'),
    });
  });
});
