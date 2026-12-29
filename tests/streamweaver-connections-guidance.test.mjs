import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { streamWeaverBrowserJs } from '../apps/streamweaver/dist/web-client.js';

// MT's connections page, ported from his donor repo (Mtman1987/streamweaver,
// src/app/(app)/integrations/page.tsx) under his rulings of 2026-12-29
// 01:52/02:04/02:08/02:09 CST: one card per service; inside a card each
// connection is one row — state mark, name (+ @handle), one short line, and
// the row's button. No dropdown pickers, no account selections, no
// explanatory paragraphs. The account is chosen on Twitch's own page
// (the PR #999 road); the single link authorization carries the full scope
// set up front (PR #1073), so no permissions step exists anywhere.
function integrationsSlice(js) {
  const start = js.indexOf('function accountRow');
  const end = js.indexOf('function drawEconomy()', start);
  assert.ok(start >= 0 && end > start);
  return js.slice(start, end);
}

function drawPage(control) {
  const js = streamWeaverBrowserJs();
  let html;
  vm.runInNewContext(integrationsSlice(js) + ';drawIntegrations();', {
    owner: () => true,
    control,
    setPage: (id, value) => { assert.equal(id, 'integrations'); html = value; },
    field: () => '', button: (label) => '<button>' + label + '</button>',
    esc: String, encodeURIComponent, api: async () => ({}), status: () => {},
  });
  return html;
}

test('Connections is MT\u2019s donor page shape: service cards, one row per connection, one button per row', () => {
  const html = drawPage({ tenantId: 'owner-workspace', providerLinks: [], connections: [] });
  // Twitch card, donor subtitle and rows, donor words.
  assert.match(html, /<h3>Twitch<\/h3><p>Stream to Twitch and interact with your chat<\/p>/);
  assert.match(html, /Broadcaster/);
  assert.match(html, /Your main Twitch account — connected when you sign in/);
  assert.match(html, /\/v1\/identity\/providers\/twitch\/start\?tenantId=owner-workspace">Connect<\/a>/);
  // The broadcaster connect IS the account OAuth (MT, 2026-12-29): the
  // StreamWeaver-door variant (returnTo=streamweaver) is removed, so no
  // StreamWeaver-specific broadcaster connect remains on the page.
  assert.doesNotMatch(html, /returnTo=streamweaver/);
  assert.match(html, /Stream Bot/);
  assert.match(html, /Optional\. Must be a different account than Broadcaster if you connect one/);
  assert.match(html, /data-twitch-bot-start="bot"[^>]*>Connect Optional Bot<\/button>/);
  // YouTube card, donor row.
  assert.match(html, /<h3>YouTube<\/h3><p>Stream to YouTube and manage live chat<\/p>/);
  assert.match(html, /Connect your YouTube channel for live chat integration/);
  assert.match(html, /\/v1\/identity\/providers\/youtube\/start\?purpose=chat&amp;tenantId=owner-workspace">Connect<\/a>/);
  // OBS card: Apollo's road is the Companion pairing (Devices page button).
  assert.match(html, /<h3>OBS Studio<\/h3>/);
  assert.match(html, /Pair a device in Companion/);
  // The overcomplicated shape is gone: no pickers, no selections, no
  // paragraphs of explanation, no permissions step.
  assert.doesNotMatch(html, /<select/);
  assert.doesNotMatch(html, /Choose a linked Twitch account/);
  assert.doesNotMatch(html, /New bot account/);
  assert.doesNotMatch(html, /Authorize bot account/);
  assert.doesNotMatch(html, /Twitch bot accounts/);
  assert.doesNotMatch(html, /same choose-then-authorize shape/);
  assert.doesNotMatch(html, /First link the Twitch account/);
  assert.doesNotMatch(html, /Broadcaster permissions/);
  assert.doesNotMatch(html, /data-twitch-bot-accounts/);
  assert.doesNotMatch(html, /data-sw-form="twitch"/);
});

test('Linked broadcaster renders as a connected row with its handle, not a picker', () => {
  const html = drawPage({
    tenantId: 'owner-workspace', connections: [], twitch: { broadcasterId: '111' },
    providerLinks: [
      { provider: 'twitch', providerUserId: '111', displayName: 'CaptainLive', revokedAt: null },
      { provider: 'discord', providerUserId: '222', displayName: 'CaptainDiscord', revokedAt: null },
    ],
  });
  assert.match(html, /@CaptainLive/);
  assert.doesNotMatch(html, /Twitch already linked/);
  assert.doesNotMatch(html, /<select/);
  assert.doesNotMatch(html, /Save broadcaster/);
});

test('Fleet state drives the rows: credential, bot connection, pinned roles, configured pill state', () => {
  const js = streamWeaverBrowserJs();
  let rows;
  vm.runInNewContext(integrationsSlice(js) + ';capture(twitchRowsHtml(fleetIn));', {
    owner: () => true,
    control: {
      tenantId: 'owner-workspace', twitch: { broadcasterId: '111' },
      providerLinks: [{ provider: 'twitch', providerUserId: '111', displayName: 'CaptainLive', revokedAt: null }],
    },
    setPage: () => {}, field: () => '', button: () => '',
    esc: String, encodeURIComponent, api: async () => ({}), status: () => {},
    fleetIn: {
      configured: true, authorizationOrigin: 'https://spmt.example',
      broadcasters: [{ providerUserId: '111', login: 'captainlive', state: 'active' }],
      roles: [
        { roleId: 'the-count', login: 'thecountspmt' },
        { roleId: 'space-mountain-bot', login: 'stellabot87' },
        { roleId: 'community-bot', login: 'communitybot' },
      ],
      connections: [{ tenantId: 'owner-workspace', broadcasterId: '111', channel: 'captainlive', login: 'captainbot', role: 'bot', desired: true, state: 'active', eligible: true }],
    },
    capture: (v) => { rows = v; },
  });
  // Broadcaster credential stored: Re-authorize + Disconnect (Apollo's
  // existing disconnect road, the donor's two-button connected pattern).
  assert.match(rows, /data-twitch-bot-disconnect="111" data-twitch-disconnect-role="broadcaster">Disconnect<\/button>/);
  assert.match(rows, /Re-authorize<\/a>/);
  // Stream Bot connected: donor's connected line and the bot's handle.
  assert.match(rows, /Your dedicated chat bot account/);
  assert.match(rows, /@captainbot/);
  // The Count row: donor words, donor handle casing, owner-locked button.
  assert.match(rows, /The Count/);
  assert.match(rows, /@TheCountSPMT/);
  assert.match(rows, /Owner-locked community character\. Only the pinned TheCountSPMT Twitch ID can re-authorize this connection\./);
  assert.match(rows, /data-twitch-bot-start="the-count"[^>]*>Authorize The Count<\/button>/);
  // Stella row and Community Bot row from the donor's owner section.
  assert.match(rows, /Stella — SpaceMountainLive Bot/);
  assert.match(rows, /data-twitch-bot-start="space-mountain-bot"[^>]*>Authorize Stella<\/button>/);
  assert.match(rows, /Community Bot/);
  assert.match(rows, /Optional shared bot for Chat Tag and cross-stream features\. StreamWeaver still works without it\./);
  assert.match(rows, /data-twitch-bot-start="community-bot"[^>]*>Connect<\/button>/);
});

test('No pinned roles in the fleet means no invented rows, and an unconfigured fleet disables bot starts', () => {
  const js = streamWeaverBrowserJs();
  let rows;
  vm.runInNewContext(integrationsSlice(js) + ';capture(twitchRowsHtml(fleetIn));', {
    owner: () => true,
    control: { tenantId: 'owner-workspace', twitch: { broadcasterId: '' }, providerLinks: [] },
    setPage: () => {}, field: () => '', button: () => '',
    esc: String, encodeURIComponent, api: async () => ({}), status: () => {},
    fleetIn: { configured: false, authorizationOrigin: '', broadcasters: [], roles: [], connections: [] },
    capture: (v) => { rows = v; },
  });
  assert.doesNotMatch(rows, /The Count/);
  assert.doesNotMatch(rows, /Community Bot/);
  assert.match(rows, /data-twitch-bot-start="bot" disabled>Connect Optional Bot<\/button>/);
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

test('HearMeOut bot seat renders its own row with its own connection state', () => {
  const js = streamWeaverBrowserJs();
  let rows;
  vm.runInNewContext(integrationsSlice(js) + ';capture(twitchRowsHtml(fleetIn));', {
    owner: () => true,
    control: {
      tenantId: 'owner-workspace', twitch: { broadcasterId: '111' },
      providerLinks: [{ provider: 'twitch', providerUserId: '111', displayName: 'CaptainLive', revokedAt: null }],
    },
    setPage: () => {}, field: () => '', button: () => '',
    esc: String, encodeURIComponent, api: async () => ({}), status: () => {},
    fleetIn: {
      configured: true, authorizationOrigin: 'https://spmt.example',
      broadcasters: [{ providerUserId: '111', login: 'captainlive', state: 'active' }],
      roles: [{ roleId: 'hearmeout-bot', login: 'hmobot' }],
      connections: [
        { tenantId: 'owner-workspace', broadcasterId: '111', channel: 'captainlive', login: 'captainbot', role: 'bot', desired: true, state: 'active', eligible: true },
        { tenantId: 'owner-workspace', broadcasterId: '111', channel: 'captainlive', login: 'hmobot', role: 'hearmeout-bot', desired: true, state: 'active', eligible: true },
      ],
    },
    capture: (v) => { rows = v; },
  });
  // The generic Stream Bot row keeps its own bot and state.
  assert.match(rows, /@captainbot/);
  // The HearMeOut seat: its own label, its own handle, its own buttons,
  // and a disconnect that names its role so it cannot land on the bot row.
  assert.match(rows, /HearMeOut Bot/);
  assert.match(rows, /@hmobot/);
  assert.match(rows, /data-twitch-bot-start="hearmeout-bot"[^>]*>Re-authorize<\/button>/);
  assert.match(rows, /data-twitch-bot-disconnect="111" data-twitch-disconnect-role="hearmeout-bot">Disconnect<\/button>/);
});

test('HearMeOut bot seat unconnected shows its authorize button and no invented handle', () => {
  const js = streamWeaverBrowserJs();
  let rows;
  vm.runInNewContext(integrationsSlice(js) + ';capture(twitchRowsHtml(fleetIn));', {
    owner: () => true,
    control: { tenantId: 'owner-workspace', twitch: { broadcasterId: '' }, providerLinks: [] },
    setPage: () => {}, field: () => '', button: () => '',
    esc: String, encodeURIComponent, api: async () => ({}), status: () => {},
    fleetIn: { configured: true, authorizationOrigin: '', broadcasters: [], roles: [{ roleId: 'hearmeout-bot', login: '' }], connections: [] },
    capture: (v) => { rows = v; },
  });
  assert.match(rows, /HearMeOut Bot/);
  assert.match(rows, /data-twitch-bot-start="hearmeout-bot"[^>]*>Authorize HearMeOut Bot<\/button>/);
  assert.doesNotMatch(rows, /data-twitch-bot-disconnect/);
});
