import assert from 'node:assert/strict';
import test from 'node:test';
import { assertNormalizedChatMessageV1, assertSameTenantV1, tenantScopedKeyV1 } from '../packages/contracts/dist/index.js';
import { evaluateNebulaTagProviderReward } from '../apps/nebula-arcade/dist/nebula-tag.js';
import { hearMeOutPlaybackPosition } from '../apps/hearmeout/dist/room-media-browser.js';
import { StreamWeaverKokoroTts, StreamWeaverMeteredKokoroSay } from '../apps/streamweaver/dist/kokoro-tts.js';
import { resolveDshEffectiveSettings } from '../apps/discord-stream-hub/dist/settings.js';

test('Nebula live follow reward passes the shared contract and grants a pass', () => {
  const message = {
    schemaVersion: 1, tenantId: 'tenant-a', provider: 'twitch', connectionId: 'c1', channelId: 'chan',
    messageId: 'm1', text: 'Provider follow', occurredAt: '2026-12-26T12:00:00.000Z',
    actor: { providerUserId: 'u1', username: 'fan', isBot: false, roles: ['member'] }, mentions: [],
    supportEvent: { kind: 'follow', amount: 1 },
  };
  assert.equal(assertNormalizedChatMessageV1(message), message);
  const reward = evaluateNebulaTagProviderReward({ kind: 'follow', amount: 1, channelId: 'chan', userId: 'u1', occurredAt: message.occurredAt });
  assert.equal(reward.grantPass, true);
  assert.equal(reward.kind, 'follow');
});

test('HearMeOut playback position uses the server clock offset', () => {
  const session = { playback: { status: 'playing', position: 30, updatedAt: '2026-12-26T12:00:00.000Z' }, current: { item: { durationSeconds: 600 } } };
  const anchorMs = Date.parse(session.playback.updatedAt);
  // Device clock 60s behind: without offset it joins at the anchor, with it at +45s.
  assert.equal(hearMeOutPlaybackPosition(session, anchorMs - 15_000), 30);
  assert.equal(hearMeOutPlaybackPosition(session, anchorMs - 15_000, 60_000), 75);
});

test('Kokoro metered say charges exactly once per request and refuses unmetered identity', async () => {
  let syntheses = 0;
  const wav = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(40)]);
  const kokoro = new StreamWeaverKokoroTts({
    fetchImpl: async () => { syntheses++; return new Response(wav, { status: 200, headers: { 'content-type': 'audio/wav' } }); },
  });
  const say = new StreamWeaverMeteredKokoroSay(kokoro);
  const charges = [];
  const input = { tenantId: 'tenant-a', billedUserId: 'user-1', requestId: 'req-1', text: 'hello stream', meter: (c) => charges.push(c) };
  const first = await say.say(input);
  const repeat = await say.say(input);
  assert.equal(first.ok, true);
  assert.equal(repeat, first);
  assert.equal(charges.length, 1);
  assert.deepEqual(charges[0], { tenantId: 'tenant-a', billedUserId: 'user-1', meteredResource: 'hosted-worker-minutes', usageQuantity: 1, requestId: 'req-1' });
  assert.equal(syntheses, 1);
  await assert.rejects(() => say.say({ ...input, requestId: 'req-2', billedUserId: '' }), /billed user/);
  await assert.rejects(
    () => say.say({ ...input, requestId: 'req-3', meter: () => { throw new Error('no balance'); } }),
    /no balance/,
  );
  assert.equal(syntheses, 1, 'refused metering never synthesizes');
});

test('DSH effective settings: config until saved, saved wins after', () => {
  const config = { pollIntervalSeconds: 120 };
  assert.deepEqual(resolveDshEffectiveSettings(config, undefined), {
    pollIntervalSeconds: 120, spotlightEnabled: true, groupChannels: {}, revision: 0, pollSource: 'config',
  });
  const unsaved = { pollIntervalSeconds: 60, spotlightEnabled: false, groupChannels: {}, revision: 0 };
  assert.equal(resolveDshEffectiveSettings(config, unsaved).pollIntervalSeconds, 120);
  const saved = { pollIntervalSeconds: 45, spotlightEnabled: false, spotlightChannelId: '123456789', groupChannels: { crew: '987654321' }, revision: 3 };
  assert.deepEqual(resolveDshEffectiveSettings(config, saved), {
    pollIntervalSeconds: 45, spotlightEnabled: false, spotlightChannelId: '123456789',
    groupChannels: { crew: '987654321' }, revision: 3, pollSource: 'saved',
  });
});

test('shared two-tenant isolation guard fails closed and keys cannot collide', () => {
  assert.equal(assertSameTenantV1('tenant-a', 'tenant-a', 'job'), 'tenant-a');
  assert.throws(() => assertSameTenantV1('tenant-a', 'tenant-b', 'job'), /another tenant/);
  assert.throws(() => assertSameTenantV1('tenant-a', '', 'job'), /another tenant/);
  assert.notEqual(tenantScopedKeyV1('a:b', 'c'), tenantScopedKeyV1('a', 'b:c'));
  assert.throws(() => tenantScopedKeyV1('', 'x'), /needs a tenant/);
});
