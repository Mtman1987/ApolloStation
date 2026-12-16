import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DshLoungeStella, sanitizeStellaSpeech } from '../apps/discord-stream-hub/dist/lounge-stella.js';
import { normalizeDiscordCommand } from '../apps/discord-stream-hub/dist/lounge-media-lanes.js';

function fixture(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-lounge-stella-'));
  let now = '2026-12-16T19:00:00.000Z';
  const stella = new DshLoungeStella({
    databasePath: join(dir, 'stella.sqlite'),
    now: () => now,
    commandCredential: 'test-command-credential-123456',
    advanceMinAgeMs: 0,
    ...options,
  });
  t.after(() => { stella.close(); rmSync(dir, { recursive: true, force: true }); });
  return { stella, advance: ms => { now = new Date(Date.parse(now) + ms).toISOString(); } };
}
const discord = (content, author = { id: '111', username: 'viewer' }, extra = {}) =>
  normalizeDiscordCommand({ content, author, ...extra });

test('!say queues sanitized speech, cooldowns, advance retires head only', t => {
  const { stella, advance } = fixture(t);
  const said = stella.handleCommand(discord('!say hello https://evil.example/x @everyone lounge!'));
  assert.equal(said.ok, true);
  const view = stella.view('spacemountainlive');
  assert.equal(view.speaking, true);
  assert.match(view.current.text, /viewer says: hello lounge!/);
  assert.equal(view.tts.volume, 0.55);
  // Same user cooling down; another user queues behind.
  assert.equal(stella.handleCommand(discord('!say again')).ok, false);
  assert.equal(stella.handleCommand(discord('!say second', { id: '222', username: 'two' })).ok, true);
  assert.equal(stella.view('spacemountainlive').queueLength, 2);
  // Wrong id cannot advance; correct head id can.
  stella.advance('spacemountainlive', 'nope');
  assert.equal(stella.view('spacemountainlive').queueLength, 2);
  const headId = view.current.id;
  stella.advance('spacemountainlive', headId);
  assert.match(stella.view('spacemountainlive').current.text, /two says: second/);
  advance(46_000);
  assert.equal(stella.handleCommand(discord('!say back again')).ok, true);
});

test('!img puts allowlisted Pollinations art on screen with cooldown + expiry', t => {
  const { stella, advance } = fixture(t);
  const img = stella.handleCommand(discord('!img a robot host on a space mountain'));
  assert.equal(img.ok, true);
  const view = stella.view('spacemountainlive');
  assert.match(view.image.url, /^https:\/\/image\.pollinations\.ai\/prompt\//);
  assert.equal(view.image.by, 'viewer');
  assert.equal(stella.handleCommand(discord('!img another')).ok, false, 'cooldown');
  advance(121_000);
  assert.equal(stella.view('spacemountainlive').image, null, 'image expires');
});

test('reactions: checkin/pack/raid speak once per cooldown, raid jumps queue', t => {
  const { stella } = fixture(t);
  assert.equal(stella.react('spacemountainlive', 'checkin', 'Lainee'), true);
  assert.equal(stella.react('spacemountainlive', 'checkin', 'Dan'), false, 'checkin cooldown');
  assert.equal(stella.react('spacemountainlive', 'pack', 'Dan', 'Charizard'), true);
  assert.equal(stella.react('spacemountainlive', 'raid', 'CreatorOne', '42 viewers'), true);
  const view = stella.view('spacemountainlive');
  assert.match(view.current.text, /Welcome aboard, Lainee/);
  assert.equal(view.queueLength, 3);
  stella.advance('spacemountainlive', view.current.id);
  assert.match(stella.view('spacemountainlive').current.text, /Raid incoming/, 'raid priority');
  assert.equal(stella.react('spacemountainlive', 'bogus-kind', 'x'), false);
  // Event-id dedupe for EventSub-style delivery.
  assert.equal(stella.react('spacemountainlive', 'follow', 'NewFan', '', 'evt-1'), true);
  assert.equal(stella.react('spacemountainlive', 'follow', 'NewFan', '', 'evt-1'), false);
});

test('mod !hush mutes + clears, !stella on wakes; viewers cannot', t => {
  const { stella } = fixture(t);
  stella.handleCommand(discord('!say hello lounge'));
  assert.equal(stella.handleCommand(discord('!hush')).ok, false, 'viewer hush refused');
  const mod = { transport: 'discord', userId: 'mod', displayName: 'mod', text: '!hush', isMod: true };
  assert.equal(stella.handleCommand(mod).ok, true);
  assert.equal(stella.view('spacemountainlive').speaking, false);
  assert.equal(stella.view('spacemountainlive').muted, true);
  assert.equal(stella.handleCommand(discord('!say anyone there', { id: '333', username: 'three' })).ok, false, 'muted');
  assert.equal(stella.react('spacemountainlive', 'raid', 'Raider'), false, 'muted reactions silent');
  assert.equal(stella.handleCommand({ ...mod, text: '!stella on' }).ok, true);
  assert.match(stella.view('spacemountainlive').current.text, /back on the bridge/);
});

test('ambient hosting is off by default and sparse when enabled', t => {
  const off = fixture(t);
  assert.equal(off.stella.view('spacemountainlive').speaking, false);
  assert.equal(off.stella.view('spacemountainlive').ambientEnabled, false);
  const on = fixture(t, { ambientEnabled: true, ambientIntervalMs: 15 * 60_000 });
  assert.equal(on.stella.view('spacemountainlive').speaking, false, 'no speech on boot');
  on.advance(16 * 60_000);
  assert.equal(on.stella.view('spacemountainlive').speaking, true, 'ambient after interval');
});

test('stellaevent pseudo-command + sanitize', t => {
  const { stella } = fixture(t);
  const evt = stella.handleCommand({ transport: 'discord', userId: 'gateway', text: '!stellaevent checkin|MT' });
  assert.equal(evt.handled, true);
  assert.match(stella.view('spacemountainlive').current.text, /Welcome aboard, MT/);
  assert.equal(sanitizeStellaSpeech('hi www.spam.example @here there'), 'hi there');
  assert.equal(stella.handleCommand(discord('!sr whatever')).handled, false, 'media commands not claimed');
});
