import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { streamWeaverBrowserJs } from '../apps/streamweaver/dist/web-client.js';

test('Connections guides broadcaster and personal bot separately without prescribing another account', () => {
  const js = streamWeaverBrowserJs();
  const start = js.indexOf('function drawIntegrations()');
  const end = js.indexOf('function drawEconomy()', start);
  assert.ok(start >= 0 && end > start);
  let html;
  vm.runInNewContext(js.slice(start, end) + ';drawIntegrations();', {
    owner: () => true,
    control: { tenantId: 'owner-workspace', providerLinks: [], connections: [] },
    setPage: (id, value) => { assert.equal(id, 'integrations'); html = value; },
    field: () => '', button: () => '', esc: String, encodeURIComponent,
  });
  assert.match(html, /Twitch account that owns your channel/);
  // MT's 2026-12-29 ruling: there is no broadcaster permissions step.
  // The one link authorization carries the full scope set up front, the
  // page says so, and no permissions button exists anywhere in the flow.
  assert.match(html, /no second permissions step later/);
  assert.doesNotMatch(html, /Authorize broadcaster permissions/);
  assert.doesNotMatch(html, /Broadcaster permissions/);
  assert.match(html, /authorize that separate bot account on Twitch’s own page/);
  assert.match(html, /account you authorize on Twitch is the bot that gets connected/);
  assert.match(html, /no bot username to type here/);
  // MT's 2026-12-27 ruling: the bot authorization takes the broadcaster
  // authorization's shape — an account picker first, then one Authorize —
  // and the old Bot role dropdown parallel path is gone.
  assert.match(html, /Bot account<select name="botAccount" data-twitch-bot-accounts/);
  assert.match(html, /New bot account/);
  assert.match(html, /same choose-then-authorize shape as your broadcaster/);
  assert.doesNotMatch(html, /Bot role/);
  assert.doesNotMatch(html, /data-twitch-bot-roles/);
  assert.doesNotMatch(html, /<strong>mtman1987<\/strong>|<strong>spacemountainlive<\/strong>/);
});

test('Connections reads the Account provider links instead of asking to link again', () => {
  const js = streamWeaverBrowserJs();
  const start = js.indexOf('function drawIntegrations()');
  const end = js.indexOf('function drawEconomy()', start);
  assert.ok(start >= 0 && end > start);
  let html;
  vm.runInNewContext(js.slice(start, end) + ';drawIntegrations();', {
    owner: () => true,
    control: { tenantId: 'owner-workspace', connections: [], twitch: { broadcasterId: '' },
      providerLinks: [
        { provider: 'twitch', providerUserId: '111', displayName: 'CaptainLive', revokedAt: null },
        { provider: 'discord', providerUserId: '222', displayName: 'CaptainDiscord', revokedAt: null },
      ] },
    setPage: (id, value) => { assert.equal(id, 'integrations'); html = value; },
    field: () => '', button: () => '', esc: String, encodeURIComponent,
  });
  assert.match(html, /Twitch already linked/);
  assert.match(html, /same linked accounts as your Apollo Account page/);
  assert.match(html, /CaptainLive/);
  assert.match(html, /Discord is already linked as/);
  assert.match(html, /CaptainDiscord/);
  assert.match(html, /command broadcaster/);
  assert.doesNotMatch(html, /First link the Twitch account/);
  assert.doesNotMatch(html, /Sign in with Twitch &amp; link broadcaster/);
});

test('Unlinked Connections link starts return to StreamWeaver', () => {
  const js = streamWeaverBrowserJs();
  const start = js.indexOf('function drawIntegrations()');
  const end = js.indexOf('function drawEconomy()', start);
  let html;
  vm.runInNewContext(js.slice(start, end) + ';drawIntegrations();', {
    owner: () => true,
    control: { tenantId: 'owner-workspace', providerLinks: [], connections: [] },
    setPage: (id, value) => { html = value; },
    field: () => '', button: () => '', esc: String, encodeURIComponent,
  });
  assert.match(html, /returnTo=streamweaver/);
});

test('Connections status loads immediately after drawing the controls', async () => {
  const js = streamWeaverBrowserJs();
  const start = js.indexOf('async function refresh()');
  const end = js.indexOf('function changeEditor(', start);
  assert.ok(start >= 0 && end > start);
  const calls = [];
  const context = {
    loading: false, control: null, library: null, editor: null, initialized: false,
    api: async () => ({}), loadAiJobs: async () => {},
    setPage: () => {}, status: () => {},
    twitchBotFleet: () => calls.push('bots'),
    youtubeConnections: () => calls.push('youtube'), drawActivity: () => {},
  };
  for (const name of ['drawSetup', 'drawCommunity', 'drawCommands', 'drawDevices', 'drawVoice', 'drawPersona', 'drawEconomy', 'drawIntegrations', 'drawOverlays', 'drawBuilder']) {
    context[name] = () => calls.push(name);
  }
  await vm.runInNewContext(js.slice(start, end) + ';refresh();', context);
  assert.ok(calls.indexOf('bots') > calls.indexOf('drawIntegrations'));
  assert.ok(calls.indexOf('youtube') > calls.indexOf('drawIntegrations'));
});