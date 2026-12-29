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
//
// The OAuth console (MT, 2026-12-29 14:46 CST) replaces the hard-coded
// per-system OAuth spots in the owner Twitch card: rows come from the
// fleet GET's stored connections, programs and scope presets come from
// the fleet GET's programs list, and an add box (program select, preset
// buttons over scope checkboxes, one Authorize button) adds new rows
// through the same authorize road.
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

function rowsFor(control, fleetIn) {
  const js = streamWeaverBrowserJs();
  let rows;
  vm.runInNewContext(integrationsSlice(js) + ';capture(twitchRowsHtml(fleetIn) + twitchAddHtml(fleetIn));', {
    owner: () => true,
    control,
    setPage: () => {}, field: () => '', button: () => '',
    esc: String, encodeURIComponent, api: async () => ({}), status: () => {},
    fleetIn,
    capture: (v) => { rows = v; },
  });
  return rows;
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
  // No hard-coded Stream Bot row on first paint: the bot row now comes
  // from stored connection data once the fleet loads. The console's add
  // box renders its static skeleton instead — program select disabled
  // until the fleet arrives, Authorize disabled, and the plain line
  // saying to connect the Broadcaster first.
  assert.doesNotMatch(html, /Stream Bot/);
  assert.doesNotMatch(html, /Connect Optional Bot/);
  assert.match(html, /data-twitch-add/);
  assert.match(html, /<select data-twitch-program disabled>/);
  assert.match(html, /Connect the Broadcaster first\./);
  assert.match(html, /data-twitch-console-authorize disabled>Authorize<\/button>/);
  // YouTube card, donor row.
  assert.match(html, /<h3>YouTube<\/h3><p>Stream to YouTube and manage live chat<\/p>/);
  assert.match(html, /Connect your YouTube channel for live chat integration/);
  assert.match(html, /\/v1\/identity\/providers\/youtube\/start\?purpose=chat&amp;tenantId=owner-workspace">Connect<\/a>/);
  // OBS card: Apollo's road is the Companion pairing (Devices page button).
  assert.match(html, /<h3>OBS Studio<\/h3>/);
  assert.match(html, /Pair a device in Companion/);
  // The overcomplicated shape is gone: the only select on the page is the
  // console's program select; no account pickers, no selections to save,
  // no paragraphs of explanation, no permissions step.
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
  assert.doesNotMatch(html, /Save broadcaster/);
  // The one select on the page is the console's program select.
  assert.match(html, /<select data-twitch-program/);
});

test('Fleet state drives the rows: credential, bot connection, coverage badges, configured pill state', () => {
  const rows = rowsFor(OWNER_CONTROL, {
    configured: true, authorizationOrigin: 'https://spmt.example',
    broadcasters: [{ providerUserId: '111', login: 'captainlive', state: 'active', scopes: ['user:read:chat'] }],
    programs: PROGRAMS, twitchScopes: TWITCH_SCOPES,
    connections: [{ tenantId: 'owner-workspace', broadcasterId: '111', channel: 'captainlive', login: 'captainbot', role: 'bot', desired: true, state: 'active', eligible: true, scopes: ['chat:read', 'chat:edit'] }],
  });
  // Broadcaster credential stored: Re-authorize + Disconnect (Apollo's
  // existing disconnect road, the donor's two-button connected pattern).
  assert.match(rows, /data-twitch-bot-disconnect="111" data-twitch-disconnect-role="broadcaster">Disconnect<\/button>/);
  assert.match(rows, /Re-authorize<\/a>/);
  // Broadcaster coverage: granted scopes are short of the StreamWeaver
  // broadcaster preset, so a red badge names the missing scope.
  assert.match(rows, /data-twitch-coverage="missing">Connected — missing: channel:read:subscriptions<\/span>/);
  // Stream Bot connected from data: donor's connected line, the bot's
  // handle, and a green Connected badge — granted scopes cover the
  // program's current preset.
  assert.match(rows, /Your dedicated chat bot account/);
  assert.match(rows, /@captainbot/);
  assert.match(rows, /data-twitch-coverage="ok">Connected<\/span>/);
  assert.match(rows, /data-twitch-bot-start="bot"[^>]*>Re-authorize<\/button>/);
  // The add box is fed by fleet data: one option per program, one preset
  // button per program with a preset, one checkbox per Twitch scope.
  assert.match(rows, /<option value="bot">StreamWeaver<\/option>/);
  assert.match(rows, /<option value="hearmeout-bot">HearMeOut<\/option>/);
  assert.match(rows, /data-twitch-preset="bot" data-scopes="chat:read,chat:edit">StreamWeaver preset<\/button>/);
  assert.match(rows, /data-twitch-preset="hearmeout-bot" data-scopes="chat:read">HearMeOut preset<\/button>/);
  assert.doesNotMatch(rows, /data-twitch-preset="nebula-arcade"/);
  for (const scope of TWITCH_SCOPES) assert.match(rows, new RegExp('data-twitch-scope value="' + scope + '"'));
  // No hard-coded per-system spots remain in the rendered output.
  assert.doesNotMatch(rows, /the-count/);
  assert.doesNotMatch(rows, /space-mountain-bot/);
  assert.doesNotMatch(rows, /space-mountain-broadcaster/);
  assert.doesNotMatch(rows, /community-bot/);
});

test('Broadcaster with full preset coverage carries the same green Connected badge as the bot rows, no missing badge', () => {
  const rows = rowsFor(OWNER_CONTROL, {
    configured: true, authorizationOrigin: 'https://spmt.example',
    broadcasters: [{ providerUserId: '111', login: 'captainlive', state: 'active', scopes: ['user:read:chat', 'channel:read:subscriptions', 'chat:read'] }],
    programs: PROGRAMS, twitchScopes: TWITCH_SCOPES,
    connections: [],
  });
  assert.match(rows, /Re-authorize<\/a>/);
  // One status language for every row: full coverage is the green
  // Connected badge (previously the broadcaster row carried no badge
  // at all while the bot rows did).
  assert.match(rows, /data-twitch-coverage="ok">Connected<\/span>/);
  assert.doesNotMatch(rows, /missing:/);
});

test('A connected row short of its preset shows a red missing badge and a Fix it start with the full preset union', () => {
  const rows = rowsFor(OWNER_CONTROL, {
    configured: true, authorizationOrigin: 'https://spmt.example',
    broadcasters: [{ providerUserId: '111', login: 'captainlive', state: 'active', scopes: ['user:read:chat', 'channel:read:subscriptions'] }],
    programs: PROGRAMS, twitchScopes: TWITCH_SCOPES,
    connections: [{ tenantId: 'owner-workspace', broadcasterId: '111', channel: 'captainlive', login: 'captainbot', role: 'bot', desired: true, state: 'active', eligible: true, scopes: ['chat:read', 'user:bot'] }],
  });
  // Granted scopes miss chat:edit from the current preset: the badge
  // names it, and Fix it starts the authorize carrying preset ∪ granted
  // (the granted extra user:bot is kept, never lost).
  assert.match(rows, /data-twitch-coverage="missing">Connected — missing: chat:edit<\/span>/);
  assert.match(rows, /data-twitch-bot-start="bot" data-scopes="chat:read,chat:edit,user:bot">Fix it<\/button>/);
});

test('A reauthorization-required row reconnects with its existing scopes unioned with the preset', () => {
  const rows = rowsFor(OWNER_CONTROL, {
    configured: true, authorizationOrigin: 'https://spmt.example',
    broadcasters: [{ providerUserId: '111', login: 'captainlive', state: 'active', scopes: ['user:read:chat', 'channel:read:subscriptions'] }],
    programs: PROGRAMS, twitchScopes: TWITCH_SCOPES,
    connections: [{ tenantId: 'owner-workspace', broadcasterId: '111', channel: 'captainlive', login: 'hmobot', role: 'hearmeout-bot', desired: true, state: 'reauthorization-required', eligible: false, scopes: ['user:bot'] }],
  });
  assert.match(rows, /@hmobot/);
  assert.match(rows, /data-twitch-bot-start="hearmeout-bot" data-scopes="user:bot,chat:read">Reconnect<\/button>/);
});

test('No programs or connections in the fleet means no invented rows, and an unconfigured fleet disables bot starts', () => {
  const rows = rowsFor({ tenantId: 'owner-workspace', twitch: { broadcasterId: '' }, providerLinks: [] }, {
    configured: false, authorizationOrigin: '', broadcasters: [], programs: [], twitchScopes: [], connections: [],
  });
  assert.doesNotMatch(rows, /the-count/);
  assert.doesNotMatch(rows, /HearMeOut/);
  assert.doesNotMatch(rows, /data-twitch-bot-start/);
  // The add box skeleton still renders, with an enabled but empty
  // program select once the fleet has loaded.
  assert.match(rows, /<select data-twitch-program>/);
  assert.match(rows, /data-twitch-console-authorize disabled>Authorize<\/button>/);
  const unconfigured = rowsFor(OWNER_CONTROL, {
    configured: false, authorizationOrigin: '',
    broadcasters: [{ providerUserId: '111', login: 'captainlive', state: 'active', scopes: [] }],
    programs: PROGRAMS, twitchScopes: TWITCH_SCOPES,
    connections: [{ tenantId: 'owner-workspace', broadcasterId: '111', channel: 'captainlive', login: 'captainbot', role: 'bot', desired: true, state: 'active', eligible: true, scopes: ['chat:read', 'chat:edit'] }],
  });
  assert.match(unconfigured, /data-twitch-bot-start="bot"[^>]* disabled>Re-authorize<\/button>/);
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

test('HearMeOut bot connection renders as a row from program data with its own connection state', () => {
  const rows = rowsFor(OWNER_CONTROL, {
    configured: true, authorizationOrigin: 'https://spmt.example',
    broadcasters: [{ providerUserId: '111', login: 'captainlive', state: 'active', scopes: ['user:read:chat', 'channel:read:subscriptions'] }],
    programs: PROGRAMS, twitchScopes: TWITCH_SCOPES,
    connections: [
      { tenantId: 'owner-workspace', broadcasterId: '111', channel: 'captainlive', login: 'captainbot', role: 'bot', desired: true, state: 'active', eligible: true, scopes: ['chat:read', 'chat:edit'] },
      { tenantId: 'owner-workspace', broadcasterId: '111', channel: 'captainlive', login: 'hmobot', role: 'hearmeout-bot', desired: true, state: 'active', eligible: true, scopes: ['chat:read'] },
    ],
  });
  // The StreamWeaver bot row keeps its own bot and state.
  assert.match(rows, /@captainbot/);
  // The HearMeOut row: the program's label from fleet data, its own
  // handle, its own buttons, and a disconnect that names its role so
  // it cannot land on the bot row.
  assert.match(rows, /HearMeOut/);
  assert.match(rows, /@hmobot/);
  assert.match(rows, /data-twitch-bot-start="hearmeout-bot"[^>]*>Re-authorize<\/button>/);
  assert.match(rows, /data-twitch-bot-disconnect="111" data-twitch-disconnect-role="hearmeout-bot">Disconnect<\/button>/);
});

test('A program with no stored connection has no row; the add box offers it instead', () => {
  const rows = rowsFor({ tenantId: 'owner-workspace', twitch: { broadcasterId: '' }, providerLinks: [] }, {
    configured: true, authorizationOrigin: '', broadcasters: [], programs: PROGRAMS, twitchScopes: TWITCH_SCOPES, connections: [],
  });
  assert.doesNotMatch(rows, /data-twitch-bot-start="hearmeout-bot"/);
  assert.doesNotMatch(rows, /Authorize HearMeOut Bot/);
  assert.doesNotMatch(rows, /data-twitch-bot-disconnect/);
  assert.match(rows, /<option value="hearmeout-bot">HearMeOut<\/option>/);
});

test('A preset pick checks exactly its boxes, and the checked set stays editable in scope order', () => {
  const js = streamWeaverBrowserJs();
  let result;
  const scenario = `;(() => {
    const boxes = ['chat:read', 'chat:edit', 'user:read:chat', 'user:bot'].map((value) => ({ value, checked: value === 'user:bot' }));
    const box = { querySelectorAll: () => boxes };
    const picked = applyTwitchPreset(box, ['chat:read', 'chat:edit']);
    const flags = boxes.map((b) => b.checked);
    // Preset-plus-one: an extra box checked on top of the preset, and
    // the checked set reads back in the fleet's scope order.
    boxes.find((b) => b.value === 'user:bot').checked = true;
    const checked = twitchCheckedScopes(box, ['chat:read', 'chat:edit', 'user:read:chat', 'user:bot']);
    capture({ picked, checked, flags });
  })();`;
  vm.runInNewContext(integrationsSlice(js) + scenario, {
    owner: () => true,
    control: { tenantId: 'owner-workspace', providerLinks: [] },
    setPage: () => {}, field: () => '', button: () => '',
    esc: String, encodeURIComponent, api: async () => ({}), status: () => {},
    capture: (v) => { result = JSON.parse(JSON.stringify(v)); },
  });
  assert.deepEqual(result.picked, ['chat:read', 'chat:edit']);
  assert.deepEqual(result.flags, [true, true, false, false]);
  assert.deepEqual(result.checked, ['chat:read', 'chat:edit', 'user:bot']);
});

test('The corner: one card per bot-needing program, red without a covering row and green with one', () => {
  const js = streamWeaverBrowserJs();
  const cornerFor = (fleetIn) => {
    let corner;
    vm.runInNewContext(integrationsSlice(js) + ';capture(twitchCornerHtml(fleetIn));', {
      owner: () => true,
      control: { tenantId: 'owner-workspace', providerLinks: [] },
      setPage: () => {}, field: () => '', button: () => '',
      esc: String, encodeURIComponent, api: async () => ({}), status: () => {},
      fleetIn,
      capture: (v) => { corner = v; },
    });
    return corner;
  };
  // Before the fleet loads the corner renders nothing extra.
  assert.equal(cornerFor(null), '');
  const red = cornerFor({ programs: PROGRAMS, connections: [] });
  assert.match(red, /data-twitch-corner-state="missing">HearMeOut: no bot connected<\/span>/);
  assert.match(red, /data-twitch-corner-state="missing">StreamWeaver: no bot connected<\/span>/);
  // A program that does not need a bot gets no corner card.
  assert.doesNotMatch(red, /Nebula Arcade/);
  const green = cornerFor({
    programs: PROGRAMS,
    connections: [
      { tenantId: 'owner-workspace', broadcasterId: '111', login: 'hmobot', role: 'hearmeout-bot', desired: true, state: 'active', scopes: ['chat:read', 'user:bot'] },
      { tenantId: 'owner-workspace', broadcasterId: '111', login: 'captainbot', role: 'bot', desired: true, state: 'active', scopes: ['chat:read'] },
    ],
  });
  // HearMeOut is covered (granted scopes cover its preset); the
  // StreamWeaver bot is short of its preset, so its card stays red.
  assert.match(green, /data-twitch-corner-state="ok">HearMeOut: bot connected<\/span>/);
  assert.match(green, /data-twitch-corner-state="missing">StreamWeaver: no bot connected<\/span>/);
});

test('The add box renders apart from the rows, so the fleet redraw cannot carry it away', () => {
  const js = streamWeaverBrowserJs();
  const render = (call, controlIn, fleetIn) => {
    let out;
    vm.runInNewContext(integrationsSlice(js) + ';capture(' + call + ');', {
      owner: () => true,
      control: controlIn,
      setPage: () => {}, field: () => '', button: () => '',
      esc: String, encodeURIComponent, api: async () => ({}), status: () => {},
      fleetIn,
      capture: (v) => { out = v; },
    });
    return out;
  };
  const fleet = {
    configured: true, authorizationOrigin: 'https://spmt.example',
    broadcasters: [{ providerUserId: '111', login: 'captainlive', state: 'active', scopes: ['user:read:chat', 'channel:read:subscriptions'] }],
    programs: PROGRAMS, twitchScopes: TWITCH_SCOPES, connections: [],
  };
  // Rows alone carry no part of the add box: the 5-second fleet redraw
  // rewrites this string, and the box must not be inside it.
  const rowsOnly = render('twitchRowsHtml(fleetIn)', OWNER_CONTROL, fleet);
  assert.doesNotMatch(rowsOnly, /data-twitch-add/);
  // The box itself renders from the same fleet data, marked ready once
  // populated; with a broadcaster linked, its connect-first note starts
  // hidden (the sync toggles it as link state changes).
  const add = render('twitchAddHtml(fleetIn)', OWNER_CONTROL, fleet);
  assert.match(add, /<section data-twitch-add data-twitch-add-ready>/);
  assert.match(add, /<option value="hearmeout-bot">HearMeOut<\/option>/);
  assert.match(add, /<p data-twitch-add-note hidden>Connect the Broadcaster first\.<\/p>/);
  // The pre-fleet skeleton: disabled select, no ready marker, note shown.
  const skeleton = render('twitchAddHtml(null)', { tenantId: 'owner-workspace', providerLinks: [] }, null);
  assert.match(skeleton, /<select data-twitch-program disabled>/);
  assert.doesNotMatch(skeleton, /data-twitch-add-ready/);
  assert.match(skeleton, /<p data-twitch-add-note>Connect the Broadcaster first\.<\/p>/);
});

test('A populated add box survives fleet refreshes: only its note and authorize state follow the fleet', () => {
  const js = streamWeaverBrowserJs();
  const refreshStart = js.indexOf('function refreshTwitchConsole(');
  const refreshEnd = js.indexOf('function twitchCornerHtml(', refreshStart);
  assert.ok(refreshStart >= 0 && refreshEnd > refreshStart);
  const syncStart = js.indexOf('function syncTwitchAddBox(');
  const syncEnd = js.indexOf('async function twitchBotFleet()', syncStart);
  assert.ok(syncStart >= 0 && syncEnd > syncStart);
  const source = integrationsSlice(js) + js.slice(refreshStart, refreshEnd) + js.slice(syncStart, syncEnd);
  const note = { hidden: false };
  const btn = { disabled: true };
  const readyBox = {
    hasAttribute: (name) => name === 'data-twitch-add-ready',
    querySelector: (sel) => sel === '[data-twitch-add-note]' ? note : sel === '[data-twitch-console-authorize]' ? btn : null,
    querySelectorAll: () => [{ checked: true }],
  };
  const probe = { assignments: 0 };
  let populated = false;
  let slotHtml = '';
  const slot = { querySelector: (sel) => (sel === '[data-twitch-add]' && populated ? readyBox : null) };
  Object.defineProperty(slot, 'innerHTML', {
    get: () => slotHtml,
    set: (v) => { probe.assignments += 1; slotHtml = v; populated = v.includes('data-twitch-add-ready'); },
  });
  const control = {
    tenantId: 'owner-workspace',
    providerLinks: [{ provider: 'twitch', providerUserId: '111', displayName: 'CaptainLive', revokedAt: null }],
  };
  const stage = {};
  vm.runInNewContext(source + `;(() => {
    syncTwitchAddBox({ programs: [], twitchScopes: [] });
    stage.afterPopulate = { assignments: probe.assignments, noteHidden: note.hidden, btnDisabled: btn.disabled };
    syncTwitchAddBox({ programs: [], twitchScopes: [], configured: false });
    stage.afterSecond = { assignments: probe.assignments, noteHidden: note.hidden, btnDisabled: btn.disabled };
    control.providerLinks = [];
    syncTwitchAddBox({ programs: [], twitchScopes: [] });
    stage.afterUnlink = { assignments: probe.assignments, noteHidden: note.hidden };
  })();`, {
    owner: () => true,
    control,
    slots: () => ({ querySelector: (sel) => (sel === '[data-twitch-add-slot]' ? slot : null) }),
    slot, note, btn, probe, stage,
    botBroadcasterId: '111',
    setPage: () => {}, field: () => '', button: () => '',
    esc: String, encodeURIComponent, api: async () => ({}), status: () => {},
  });
  // The staged results were built inside the VM realm; compare a
  // host-realm copy so deepEqual judges the values, not the prototypes.
  const stageOut = JSON.parse(JSON.stringify(stage));
  // First sync populates the box from the fleet; the note follows the
  // linked broadcaster (hidden) and Authorize enables with a scope
  // checked and a broadcaster resolved.
  assert.deepEqual(stageOut.afterPopulate, { assignments: 1, noteHidden: true, btnDisabled: false });
  assert.match(slotHtml, /data-twitch-add-ready/);
  // A later refresh — even with a changed fleet payload — must not
  // rebuild the box: the owner's program pick, open scopes panel and
  // checked scopes live only in that DOM.
  assert.deepEqual(stageOut.afterSecond, { assignments: 1, noteHidden: true, btnDisabled: false });
  // When the broadcaster link goes away, only the note follows.
  assert.deepEqual(stageOut.afterUnlink, { assignments: 1, noteHidden: false });
});

test('The fleet refresh redraws rows only when the payload changed, and never writes the add box', () => {
  const js = streamWeaverBrowserJs();
  const start = js.indexOf('async function twitchBotFleet()');
  const endMark = 'if(!fleetState)node.textContent=e.message}}';
  const end = js.indexOf(endMark, start);
  assert.ok(start >= 0 && end > start);
  const body = js.slice(start, end + endMark.length);
  // The redraw is guarded on the serialized fleet: an unchanged poll
  // leaves the rows, the corner and the scroll position untouched.
  assert.match(body, /JSON\.stringify\(value\)/);
  assert.match(body, /fleetRenderKey/);
  // The add box is serviced by its own preserving sync, not by the redraw.
  assert.match(body, /syncTwitchAddBox\(value\)/);
  assert.doesNotMatch(body, /data-twitch-add/);
  assert.doesNotMatch(body, /twitchAddHtml/);
});
