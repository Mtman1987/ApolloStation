import assert from 'node:assert/strict';
import test from 'node:test';
import { buildDshRaidTrainMessage, buildDshRaidTrainShoutout } from '../apps/discord-stream-hub/dist/calendar-presentation.js';

test('donor open-slot shoutout when nobody is scheduled', () => {
  const result = buildDshRaidTrainShoutout();
  assert.equal(result.hasScheduledUser, false);
  assert.match(result.shoutout, /All aboard the Space Mountain Express/);
  assert.match(result.shoutout, /current time slot is open/);
  assert.equal(buildDshRaidTrainShoutout({ username: '  ' }).hasScheduledUser, false);
});

test('donor next-stop shoutout names the Captain, last game, and Twitch link', () => {
  const result = buildDshRaidTrainShoutout({ username: 'CaptainNova', lastGame: 'Stardew Valley' });
  assert.equal(result.hasScheduledUser, true);
  assert.equal(result.username, 'CaptainNova');
  assert.match(result.shoutout, /Next stop on the Space Mountain Express: Captain CaptainNova's stellar station/);
  assert.match(result.shoutout, /cosmic rails through Stardew Valley/);
  assert.match(result.shoutout, /twitch\.tv\/CaptainNova/);
  const noGame = buildDshRaidTrainShoutout({ username: 'CaptainNova' });
  assert.doesNotMatch(noGame.shoutout, /last seen/);
});

test('shoutout sanitizes markdown and mention injection', () => {
  const result = buildDshRaidTrainShoutout({ username: '@everyone`x`\n**bold**', lastGame: '<@123> `code`' });
  assert.doesNotMatch(result.shoutout, /@everyone|<@|`|\*\*/);
});

test('raid train message carries the shoutout above the existing schedule', () => {
  const event = { id: 'e1', tenantId: 't', serverId: 'g', type: 'raid-train', dayKey: '2026-12-27', eventDateTime: '2026-12-27T16:00:00.000Z', eventName: 'Raid Train — Alice', description: '', userId: 'alice', username: 'Alice', userAvatar: null, createdAt: '2026-12-26T00:00:00.000Z', updatedAt: '2026-12-26T00:00:00.000Z', color: '#fb923c' };
  const booked = buildDshRaidTrainMessage([event], { date: '2026-12-27', guildId: 'g', today: '2026-12-26' });
  assert.match(booked.embeds[0].description, /Next stop on the Space Mountain Express: Captain Alice/);
  assert.match(booked.embeds[0].description, /16:00 UTC — Alice/);
  assert.deepEqual(booked.allowed_mentions, { parse: [] });
  const open = buildDshRaidTrainMessage([], { date: '2026-12-27', guildId: 'g', today: '2026-12-26' });
  assert.match(open.embeds[0].description, /All aboard the Space Mountain Express/);
  assert.match(open.embeds[0].description, /No hourly reservations yet/);
});
