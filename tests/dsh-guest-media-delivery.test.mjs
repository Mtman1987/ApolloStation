import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteDshLiveMonitor, DshLiveRuntime } from '../apps/discord-stream-hub/dist/live-monitor.js';
import { SqliteDshDiscordMessageStore, DshDiscordLivePublisher } from '../apps/discord-stream-hub/dist/discord-live-publisher.js';
import { buildDshGuestShoutout, dshGuestMediaDue } from '../apps/discord-stream-hub/dist/guest-shoutouts.js';

const tenant = 'tenant-a', guild = '12345', channel = '23456';
const base = Date.parse('2026-09-13T12:00:00Z'), at = minutes => new Date(base + minutes * 60000).toISOString();
const stream = { twitchLogin: 'visitor', twitchStreamId: 'stream1', displayName: 'Visitor', title: 'Guest stream', gameName: 'Puzzle', viewerCount: 5, thumbnailUrl: 'https://cdn.example/{width}x{height}.jpg', startedAt: at(0) };

function fixture(t, media, banners) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-guest-media-')), path = join(dir, 'state.sqlite');
  const monitor = new SqliteDshLiveMonitor(path), messages = new SqliteDshDiscordMessageStore(path);
  const calls = []; let minute = 0, seq = 40000;
  const api = {
    async createMessage(_tenant, ch, payload) { calls.push({ action: 'create', channel: ch, payload }); return String(seq++); },
    async editMessage(_tenant, ch, id, payload) { calls.push({ action: 'edit', channel: ch, id, payload }); },
    async deleteMessage(_tenant, ch, id) { calls.push({ action: 'delete', channel: ch, id }); },
  };
  const runtime = new DshLiveRuntime(monitor, new DshDiscordLivePublisher(api, messages, { getBranding: () => ({ communityMemberName: 'Crew' }) }, media, () => at(minute), monitor.guests, banners));
  t.after(() => { monitor.close(); messages.close(); rmSync(dir, { recursive: true, force: true }); });
  return { monitor, messages, calls, runtime, time: v => { minute = v; },
    register: (live = true, id = 'register1') => monitor.guests.register({ tenantId: tenant, guildId: guild, channelId: channel, profile: { twitchLogin: 'visitor', displayName: 'Visitor', ...(live ? { stream } : {}) }, requesterUserId: 'owner', operationId: id, now: at(minute) }) };
}

test('live guest delivery leads with generated banner and clip GIF over the stream preview', async t => {
  const seen = [];
  const f = fixture(t,
    { getImage: ({ member }) => { seen.push(['gif', member.twitchLogin]); return 'https://cdn.example/clip.gif'; } },
    { getBannerUrl: ({ member }) => { seen.push(['banner', member.twitchLogin, member.group]); return 'https://cdn.example/banner.gif'; } });
  const guest = f.register();
  assert.equal(guest.needsGif, true); assert.equal(guest.needsBanner, true); assert.equal(guest.lastConfirmedLiveAt, at(0));
  await f.runtime.flushGuests(tenant, at(0));
  const payload = f.calls[0].payload;
  assert.equal(payload.embeds[0].image.url, 'https://cdn.example/banner.gif');
  assert.ok(payload.embeds.some(embed => embed.image?.url === 'https://cdn.example/clip.gif'), 'clip GIF replaces preview');
  assert.doesNotMatch(JSON.stringify(payload), /1920x1080/, 'stream preview is not used when a GIF exists');
  assert.deepEqual(seen, [['gif', 'visitor'], ['banner', 'visitor', 'Everyone Else']]);
  const stored = f.monitor.guests.get(tenant, guest.id);
  assert.equal(stored.needsGif, false); assert.equal(stored.needsBanner, false);
  assert.equal(stored.currentGifIndex, 1, 'GIF rotation advances per delivery');
  assert.equal(stored.revision, guest.revision, 'recording delivery must not requeue the guest');
  assert.equal(stored.lastGifRequestAt, undefined); assert.equal(stored.bannerRequestedAt, undefined);
});

test('missing generated media records donor cooldowns and never blocks the shoutout', async t => {
  const f = fixture(t,
    { getImage: () => { throw Error('clip store down'); } },
    { getBannerUrl: async () => undefined });
  const guest = f.register();
  const report = await f.runtime.flushGuests(tenant, at(0));
  assert.equal(report.failed, 0); assert.equal(f.calls.length, 1);
  assert.match(JSON.stringify(f.calls[0].payload), /1920x1080/, 'preview fallback still delivers');
  let stored = f.monitor.guests.get(tenant, guest.id);
  assert.equal(stored.needsGif, true); assert.equal(stored.needsBanner, true);
  assert.equal(stored.lastGifRequestAt, at(0)); assert.equal(stored.bannerRequestedAt, at(0));
  // Within cooldowns nothing is due again; banner frees at 30m, GIF only at 12h.
  assert.deepEqual(dshGuestMediaDue(stored, { hasGif: false, hasBanner: false }, at(29)), { requestGif: false, requestBanner: false });
  assert.deepEqual(dshGuestMediaDue(stored, { hasGif: false, hasBanner: false }, at(30)), { requestGif: false, requestBanner: true });
  assert.deepEqual(dshGuestMediaDue(stored, { hasGif: false, hasBanner: false }, at(12 * 60)), { requestGif: true, requestBanner: true });
  assert.deepEqual(dshGuestMediaDue({ ...stored, stream: undefined }, { hasGif: false, hasBanner: false }, at(12 * 60)), { requestGif: false, requestBanner: false }, 'offline guests request no media');
  // A refresh inside the cooldown keeps the original request stamps.
  f.time(11); f.monitor.guests.observe(tenant, [{ ...stream, viewerCount: 9 }], at(11));
  await f.runtime.flushGuests(tenant, at(11));
  stored = f.monitor.guests.get(tenant, guest.id);
  assert.equal(stored.lastGifRequestAt, at(0)); assert.equal(stored.bannerRequestedAt, at(0));
  assert.equal(stored.lastConfirmedLiveAt, at(11));
});

test('offline guests trigger no media generation and stale deliveries record nothing', async t => {
  let mediaCalls = 0;
  const f = fixture(t, { getImage: () => { mediaCalls++; } }, { getBannerUrl: () => { mediaCalls++; } });
  const guest = f.register(false);
  assert.equal(guest.needsGif, false); assert.equal(guest.needsBanner, false);
  await f.runtime.flushGuests(tenant, at(0));
  assert.equal(mediaCalls, 0); assert.equal(f.calls.length, 1);
  assert.equal(f.monitor.guests.recordMediaDelivery(tenant, guest.id, guest.generation, guest.revision + 1, { hasGif: false, hasBanner: false }, at(1)), undefined, 'stale revision records nothing');
  const payload = buildDshGuestShoutout({ ...guest, stream }, undefined, { imageUrl: 'http://insecure.example/x.gif', bannerUrl: 'https://cdn.example/banner.gif' });
  assert.equal(payload.embeds[0].image.url, 'https://cdn.example/banner.gif');
  assert.doesNotMatch(JSON.stringify(payload), /insecure/, 'non-HTTPS media is dropped');
});
