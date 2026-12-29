import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { streamWeaverBrowserJs } from '../apps/streamweaver/dist/web-client.js';

// MT's connections page began as his donor page (Mtman1987/streamweaver,
// src/app/(app)/integrations/page.tsx) under his rulings of 2026-12-29
// 01:52/02:04/02:08/02:09 CST: one card per service, donor words, no
// dropdown pickers, no permissions step — the single account link
// authorization carries the full scope set up front (PR #1073), and the
// broadcaster connect IS that account OAuth (PR #1115).
//
// The OAuth console (MT, 2026-12-29 14:46 CST) put the fleet editor in
// this page's Twitch card. MT then settled the connections page design
// (2026-12-29 15:49–15:56 CST) and RULED its home (2026-12-29 16:03 CST,
// after a unanimous crew vote): the page is fleet machinery and lives in
// the PERSONAL ACCOUNT SETTINGS, beside the account-level OAuths. Each
// app that uses the fleet shows a READ-ONLY SNAPSHOT of that page's
// state — its own app card read off the same live fleet record, with a
// BUTTON that redirects to the real page (MT's specification,
// 2026-12-29 16:04 CST). This file now pins the StreamWeaver side of
// that shape: the snapshot in the Twitch card, the button, and the
// donor cards that were always StreamWeaver's own (YouTube, OBS,
// creator links). The console itself is pinned by
// tests/spacemountain-connections-console.test.mjs.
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

function snapshotFor(control, fleetIn) {
  const js = streamWeaverBrowserJs();
  let html;
  vm.runInNewContext(integrationsSlice(js) + ';capture(twitchSnapshotHtml(fleetIn));', {
    owner: () => true,
    control,
    setPage: () => {}, field: () => '', button: (label) => '<button>' + label + '</button>',
    esc: String, encodeURIComponent, api: async () => ({}), status: () => {},
    fleetIn,
    capture: (v) => { html = v; },
  });
  return html;
}

const PROGRAMS = [
  { id: 'streamweaver', label: 'StreamWeaver', roleId: 'bot', presetScopes: ['chat:read', 'chat:edit'], needsBot: true, broadcasterPresetScopes: ['user:read:chat', 'channel:read:subscriptions'] },
  { id: 'hearmeout', label: 'HearMeOut', roleId: 'hearmeout-bot', presetScopes: ['chat:read'], needsBot: true },
  { id: 'nebula-arcade', label: 'Nebula Arcade', roleId: 'nebula-arcade', presetScopes: [], needsBot: false },
];
const TWITCH_SCOPES = ['chat:read', 'chat:edit', 'user:read:chat', 'channel:read:subscriptions'];
const OWNER_CONTROL = {
  tenantId: 'owner-workspace', twitch: { broadcasterId: '111' },
  providerLinks: [{ provider: 'twitch', providerUserId: '111', displayName: 'CaptainLive', revokedAt: null }],
};
const FULL_FLEET = {
  configured: true, authorizationOrigin: 'https://spmt.example',
  broadcasters: [{ providerUserId: '111', login: 'captainlive', state: 'active', scopes: ['user:read:chat', 'channel:read:subscriptions'] }],
  programs: PROGRAMS, twitchScopes: TWITCH_SCOPES,
  connections: [{ tenantId: 'owner-workspace', broadcasterId: '111', channel: 'captainlive', login: 'captainbot', role: 'bot', desired: true, state: 'active', eligible: true, scopes: ['chat:read', 'chat:edit'] }],
};

test('Accounts & Chat keeps the donor service cards; the Twitch card carries the read-only snapshot, not the editor', () => {
  const html = drawPage({ tenantId: 'owner-workspace', providerLinks: [], connections: [] });
  // Twitch card, donor subtitle, and the snapshot mount in its loading
  // state until the fleet arrives.
  assert.match(html, /<h3>Twitch<\/h3><p>Stream to Twitch and interact with your chat<\/p>/);
  assert.match(html, /data-twitch-snapshot/);
  assert.match(html, /Loading connection status…/);
  // The button that redirects to the real connections page in Account
  // settings (MT's specification, 2026-12-29 16:04 CST) — drawn by the
  // page's own button helper with the account action; the drawn label
  // is what the owner reads.
  assert.match(html, /Manage connections/);
  // The editor is gone from this page whole: no add box, no rows, no
  // corner cards, no fleet action attributes, no selects at all.
  assert.doesNotMatch(html, /data-twitch-add/);
  assert.doesNotMatch(html, /data-twitch-rows/);
  assert.doesNotMatch(html, /data-twitch-corner/);
  assert.doesNotMatch(html, /data-twitch-bot-start/);
  assert.doesNotMatch(html, /data-twitch-bot-disconnect/);
  assert.doesNotMatch(html, /<select/);
  assert.doesNotMatch(html, /Your connections/);
  // No broadcaster connect lives here any more either — the one door is
  // the account OAuth, started from Account settings.
  assert.doesNotMatch(html, /providers\/twitch\/start/);
  assert.doesNotMatch(html, /returnTo=streamweaver/);
  // YouTube card, donor row.
  assert.match(html, /<h3>YouTube<\/h3><p>Stream to YouTube and manage live chat<\/p>/);
  assert.match(html, /Connect your YouTube channel for live chat integration/);
  assert.match(html, /\/v1\/identity\/providers\/youtube\/start\?purpose=chat&amp;tenantId=owner-workspace">Connect<\/a>/);
  // OBS card: Apollo's road is the Companion pairing (Devices page button).
  assert.match(html, /<h3>OBS Studio<\/h3>/);
  assert.match(html, /Pair a device in Companion/);
  // The retired shapes stay retired.
  assert.doesNotMatch(html, /Choose a linked Twitch account/);
  assert.doesNotMatch(html, /Broadcaster permissions/);
  assert.doesNotMatch(html, /data-sw-form="twitch"/);
});

test('The snapshot button rides the same account navigation as the page\u2019s existing account button', () => {
  const js = streamWeaverBrowserJs();
  const start = js.indexOf('function twitchSnapshotHtml(');
  const end = js.indexOf('function youtubeRowsHtml(', start);
  assert.ok(start >= 0 && end > start);
  const body = js.slice(start, end);
  assert.match(body, /button\('Manage connections','connections'\)/);
  assert.match(body, /Connections are managed in Account settings\./);
  // The button's own action carries the connections section's anchor
  // through the shell navigation, so the click lands on the section
  // itself, not at the top of the account page (re-walk nuance,
  // 2026-12-29). The plain 'account' action keeps its top landing for
  // the page's Manage linked accounts button.
  assert.match(js, /function shell\(view,appId,target\)/);
  assert.match(js, /\.\.\.\(target\?\{target\}:\{\}\)/);
  assert.match(js, /if\(action==='connections'\)\{shell\('account',undefined,'connected-accounts'\);return\}/);
});

test('Snapshot verdict: full coverage reads Connected, with the Twitch emblem and no missing badge', () => {
  const html = snapshotFor(OWNER_CONTROL, FULL_FLEET);
  assert.match(html, /<strong>StreamWeaver<\/strong>/);
  assert.match(html, /<span class="sw-chip">Twitch<\/span>/);
  assert.match(html, /data-twitch-coverage="ok">Connected<\/span>/);
  assert.doesNotMatch(html, /missing:/);
});

test('Snapshot verdict: a broadcaster short of the broadcaster preset names the missing scope', () => {
  const html = snapshotFor(OWNER_CONTROL, {
    ...FULL_FLEET,
    broadcasters: [{ providerUserId: '111', login: 'captainlive', state: 'active', scopes: ['user:read:chat'] }],
  });
  assert.match(html, /data-twitch-coverage="missing">Connected — missing: channel:read:subscriptions<\/span>/);
});

test('Snapshot verdict: a bot short of its preset names the missing scope', () => {
  const html = snapshotFor(OWNER_CONTROL, {
    ...FULL_FLEET,
    connections: [{ tenantId: 'owner-workspace', broadcasterId: '111', channel: 'captainlive', login: 'captainbot', role: 'bot', desired: true, state: 'active', eligible: true, scopes: ['chat:read'] }],
  });
  assert.match(html, /data-twitch-coverage="missing">Connected — missing: chat:edit<\/span>/);
});

test('Snapshot verdict: a linked broadcaster with no stored credential names the whole broadcaster preset', () => {
  const html = snapshotFor(OWNER_CONTROL, { ...FULL_FLEET, broadcasters: [], connections: [] });
  assert.match(html, /data-twitch-coverage="missing">Connected — missing: user:read:chat, channel:read:subscriptions<\/span>/);
});

test('Snapshot verdict: nothing connected reads Not connected, never a coverage badge', () => {
  const html = snapshotFor({ tenantId: 'owner-workspace', providerLinks: [] }, {
    configured: true, authorizationOrigin: '', broadcasters: [], programs: PROGRAMS, twitchScopes: TWITCH_SCOPES, connections: [],
  });
  assert.match(html, /<span class="sw-badge">Not connected<\/span>/);
  assert.doesNotMatch(html, /data-twitch-coverage/);
});

test('The snapshot is read-only: no fleet action controls render inside it', () => {
  const html = snapshotFor(OWNER_CONTROL, FULL_FLEET);
  assert.doesNotMatch(html, /data-twitch-bot-start/);
  assert.doesNotMatch(html, /data-twitch-bot-disconnect/);
  assert.doesNotMatch(html, /<select/);
  assert.doesNotMatch(html, /<input/);
  // Its one control is the Manage connections button.
  assert.match(html, /<button>Manage connections<\/button>/);
});

test('The fleet refresh repaints only the snapshot, only when the payload changed', () => {
  const js = streamWeaverBrowserJs();
  const start = js.indexOf('async function twitchBotFleet()');
  const endMark = 'if(!fleetState)node.textContent=e.message}}';
  const end = js.indexOf(endMark, start);
  assert.ok(start >= 0 && end > start);
  const body = js.slice(start, end + endMark.length);
  assert.match(body, /\[data-twitch-snapshot\]/);
  assert.match(body, /JSON\.stringify\(value\)/);
  assert.match(body, /fleetRenderKey/);
  assert.match(body, /twitchSnapshotHtml\(value\)/);
  // The broadcaster auto-resolve stays: it is StreamWeaver runtime
  // plumbing (the kill-switch selection), not part of the moved editor.
  assert.match(body, /resolveBotBroadcaster\(value\)/);
  assert.doesNotMatch(body, /twitchRowsHtml/);
  assert.doesNotMatch(body, /twitchAddHtml/);
});

test('The fleet editor is gone from the StreamWeaver client whole', () => {
  const js = streamWeaverBrowserJs();
  assert.doesNotMatch(js, /function twitchRowsHtml/);
  assert.doesNotMatch(js, /function twitchAddHtml/);
  assert.doesNotMatch(js, /function twitchCornerHtml/);
  assert.doesNotMatch(js, /function syncTwitchAddBox/);
  assert.doesNotMatch(js, /data-twitch-add/);
  assert.doesNotMatch(js, /data-twitch-corner/);
  assert.doesNotMatch(js, /data-twitch-console-authorize/);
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
