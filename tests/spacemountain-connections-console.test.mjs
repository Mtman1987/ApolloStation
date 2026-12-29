import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import {
  ConnectionsConsoleController,
  buildBotStartUrl,
  connectionsAppCardsHtml,
  connectionsConsoleHtml,
  missingScopes,
  programVerdict,
  resolveConnectionsBroadcasterId,
  unionScopes,
} from '../apps/spacemountain/dist/connections-console.js';

// The connections page in its ruled home (MT, 2026-12-29 16:03 CST,
// after a unanimous crew vote): the PERSONAL ACCOUNT SETTINGS. Settled
// design (MT, 2026-12-29 15:49–15:56 CST): top layer — one small card
// per app IN USE, its color the SCOPE VERDICT ONLY (green when granted
// scopes cover the program's preset, red naming the missing piece);
// below — platform boxes as accordions folded shut by default, the add
// box at the TOP of its list, compact rows with a circular-arrows
// re-authorize icon button and a red X disconnect icon button. The
// state discipline is PR #1153's lesson in the shell's idiom: in-progress
// add-box state lives in the controller, and the rendered page is a
// projection of it, so a shell re-render cannot discard it.
const base = readFileSync(new URL('../apps/spacemountain/src/shell-ui-base.ts', import.meta.url), 'utf8');
const botApi = readFileSync(new URL('../apps/spmt-service/src/twitch-bot-api.ts', import.meta.url), 'utf8');
const webServer = readFileSync(new URL('../apps/spacemountain-web/src/server.ts', import.meta.url), 'utf8');

const PROGRAMS = [
  { id: 'streamweaver', label: 'StreamWeaver', roleId: 'bot', presetScopes: ['chat:read', 'chat:edit', 'user:read:chat', 'user:write:chat', 'user:bot'], needsBot: true, broadcasterPresetScopes: ['user:read:chat', 'channel:read:subscriptions'] },
  { id: 'hearmeout', label: 'HearMeOut', roleId: 'hearmeout-bot', presetScopes: ['chat:read'], needsBot: true },
  { id: 'nebula-arcade', label: 'Nebula Arcade', roleId: 'nebula-arcade', presetScopes: [], needsBot: false },
];
const TWITCH_SCOPES = ['chat:read', 'chat:edit', 'user:read:chat', 'user:write:chat', 'user:bot', 'clips:edit', 'channel:read:subscriptions'];
const LINKS = [{ provider: 'twitch', providerUserId: '111', displayName: 'CaptainLive', revokedAt: null }];
const BOT_ROW = { tenantId: 'owner-workspace', broadcasterId: '111', channel: 'captainlive', login: 'captainbot', role: 'bot', desired: true, state: 'active', scopes: ['chat:read', 'chat:edit', 'user:read:chat', 'user:write:chat', 'user:bot'] };
const FULL_FLEET = {
  configured: true, authorizationOrigin: 'https://spmt.example',
  programs: PROGRAMS, twitchScopes: TWITCH_SCOPES,
  broadcasters: [{ providerUserId: '111', login: 'captainlive', state: 'active', scopes: ['user:read:chat', 'channel:read:subscriptions'] }],
  connections: [BOT_ROW],
};
const view = (over = {}) => ({
  fleet: FULL_FLEET, tenantId: 'owner-workspace', links: LINKS,
  add: { program: '', checkedScopes: [], scopesOpen: false }, openPlatforms: [], status: '', ...over,
});

test('scope set helpers keep the console\u2019s established semantics', () => {
  assert.deepEqual(missingScopes(['chat:read'], ['chat:read', 'chat:edit']), ['chat:edit']);
  assert.deepEqual(missingScopes(undefined, undefined), []);
  assert.deepEqual(unionScopes(['chat:read'], ['chat:edit', 'chat:read']), ['chat:read', 'chat:edit']);
});

test('programVerdict: in use and covered only when a live record covers the preset', () => {
  const sw = PROGRAMS[0];
  assert.deepEqual(programVerdict(FULL_FLEET, 'owner-workspace', LINKS, sw), { inUse: true, missing: [], covered: true });
  const short = { ...FULL_FLEET, connections: [{ ...BOT_ROW, scopes: ['chat:read'] }] };
  const verdict = programVerdict(short, 'owner-workspace', LINKS, sw);
  assert.equal(verdict.inUse, true);
  assert.deepEqual(verdict.missing, ['chat:edit', 'user:read:chat', 'user:write:chat', 'user:bot']);
  assert.equal(verdict.covered, false);
  // HearMeOut holds no record: not in use, so no card is born.
  assert.deepEqual(programVerdict(FULL_FLEET, 'owner-workspace', LINKS, PROGRAMS[1]), { inUse: false, missing: [], covered: false });
  // A revoked row is not a live record.
  const revoked = { ...FULL_FLEET, connections: [{ ...BOT_ROW, state: 'revoked' }] };
  assert.equal(programVerdict(revoked, 'owner-workspace', LINKS, PROGRAMS[1]).inUse, false);
  // Linked broadcaster, no stored credential: in use, missing the whole preset.
  const linkOnly = { ...FULL_FLEET, broadcasters: [], connections: [] };
  const linkVerdict = programVerdict(linkOnly, 'owner-workspace', LINKS, sw);
  assert.equal(linkVerdict.inUse, true);
  assert.deepEqual(linkVerdict.missing, ['user:read:chat', 'channel:read:subscriptions']);
});

test('top cards: born on first connection, gone with the last, color is the scope verdict only', () => {
  const html = connectionsAppCardsHtml(FULL_FLEET, 'owner-workspace', LINKS);
  assert.match(html, /data-connections-card="streamweaver" data-verdict="ok"/);
  assert.match(html, /<strong>StreamWeaver<\/strong>/);
  assert.match(html, /<span class="spmt-conn-chip">Twitch<\/span>/);
  assert.match(html, /data-connections-verdict="ok">Scopes covered<\/p>/);
  // HearMeOut is not connected, so it is not seen.
  assert.doesNotMatch(html, /data-connections-card="hearmeout"/);
  const short = { ...FULL_FLEET, connections: [{ ...BOT_ROW, scopes: ['chat:read'] }] };
  const red = connectionsAppCardsHtml(short, 'owner-workspace', LINKS);
  assert.match(red, /data-connections-card="streamweaver" data-verdict="missing"/);
  assert.match(red, /data-connections-verdict="missing">Missing: chat:edit/);
  const empty = connectionsAppCardsHtml({ ...FULL_FLEET, broadcasters: [], connections: [] }, 'owner-workspace', []);
  assert.match(empty, /No apps are connected yet\. Add the first one below\./);
});

test('the working layer: accordion folded by default, add box at the top of its list, icon actions on the rows', () => {
  const html = connectionsConsoleHtml(view());
  assert.match(html, /<details class="spmt-conn-platform" data-connections-platform="twitch">/);
  assert.doesNotMatch(html, /data-connections-platform="twitch" open/);
  // The add box sits above the first connection row, so it never sinks
  // under a growing fleet.
  assert.ok(html.indexOf('data-connections-add') < html.indexOf('data-connections-row'));
  // Broadcaster row: re-authorize is the circular-arrows icon anchor on
  // the one account door; disconnect is the red X icon button.
  assert.match(html, /<a class="spmt-conn-icon" target="_top" href="\/v1\/identity\/providers\/twitch\/start\?tenantId=owner-workspace" title="Re-authorize" aria-label="Re-authorize">↻<\/a>/);
  assert.match(html, /data-connections-disconnect="111" data-connections-role="broadcaster" title="Disconnect" aria-label="Disconnect">✕<\/button>/);
  assert.match(html, /data-connections-coverage="ok">Connected<\/span>/);
  // Bot row: same icon language; its disconnect carries no role (the
  // road defaults to the bot role), the broadcaster's names its role.
  assert.match(html, /data-connections-start="bot" data-scopes="chat:read,chat:edit,user:read:chat,user:write:chat,user:bot" title="Re-authorize" aria-label="Re-authorize">↻<\/button>/);
  assert.match(html, /data-connections-disconnect="111" title="Disconnect" aria-label="Disconnect">✕<\/button>/);
  // An open accordion is honored from state.
  const opened = connectionsConsoleHtml(view({ openPlatforms: ['twitch'] }));
  assert.match(opened, /data-connections-platform="twitch" open>/);
});

test('a short row offers Fix it as the same refresh icon, carrying the preset union as its scopes', () => {
  const html = connectionsConsoleHtml(view({ fleet: { ...FULL_FLEET, connections: [{ ...BOT_ROW, scopes: ['chat:read'] }] } }));
  assert.match(html, /data-connections-coverage="missing">Connected — missing: chat:edit, user:read:chat, user:write:chat, user:bot<\/span>/);
  assert.match(html, /data-connections-start="bot" data-scopes="chat:read,chat:edit,user:read:chat,user:write:chat,user:bot" title="Fix it — re-authorize with the missing scopes"/);
});

test('with no Twitch link, the broadcaster row offers the one Connect door and the add box shows its note', () => {
  const html = connectionsConsoleHtml(view({ links: [], fleet: { ...FULL_FLEET, broadcasters: [], connections: [] } }));
  assert.match(html, /<a class="spmt-conn-connect primary" target="_top" href="\/v1\/identity\/providers\/twitch\/start\?tenantId=owner-workspace">Connect<\/a>/);
  assert.match(html, /<p data-connections-add-note>Connect the Broadcaster first\.<\/p>/);
  // With a link, the note starts hidden; the sync of record is the
  // fleet's own state, not a second copy.
  const linked = connectionsConsoleHtml(view());
  assert.match(linked, /<p data-connections-add-note hidden>Connect the Broadcaster first\.<\/p>/);
});

test('the add box renders its state: selected program, checked scopes, open scopes panel', () => {
  const html = connectionsConsoleHtml(view({ add: { program: 'hearmeout-bot', checkedScopes: ['chat:read', 'clips:edit'], scopesOpen: true } }));
  assert.match(html, /<option value="hearmeout-bot" selected>HearMeOut<\/option>/);
  assert.match(html, /<input type="checkbox" data-connections-scope value="chat:read" checked>/);
  assert.match(html, /<input type="checkbox" data-connections-scope value="clips:edit" checked>/);
  assert.match(html, /<input type="checkbox" data-connections-scope value="chat:edit">/);
  assert.match(html, /<details data-connections-scopes open>/);
  // One preset button per program with a preset; Nebula has none.
  assert.match(html, /data-connections-preset="bot" data-scopes="chat:read,chat:edit,user:read:chat,user:write:chat,user:bot">StreamWeaver preset<\/button>/);
  assert.match(html, /data-connections-preset="hearmeout-bot" data-scopes="chat:read">HearMeOut preset<\/button>/);
  assert.doesNotMatch(html, /data-connections-preset="nebula-arcade"/);
});

test('resolveConnectionsBroadcasterId follows the established resolution: matching credential, then the sole link', () => {
  assert.equal(resolveConnectionsBroadcasterId(LINKS, FULL_FLEET), '111');
  const twoLinks = [...LINKS, { provider: 'twitch', providerUserId: '222', revokedAt: null }];
  const cred222 = { ...FULL_FLEET, broadcasters: [{ providerUserId: '222', login: 'other', state: 'active', scopes: [] }] };
  assert.equal(resolveConnectionsBroadcasterId(twoLinks, cred222), '222');
  // No credential at all: the sole link binds; with two links and no
  // matching credential, nothing binds and the box asks first.
  assert.equal(resolveConnectionsBroadcasterId(LINKS, { ...FULL_FLEET, broadcasters: [] }), '111');
  assert.equal(resolveConnectionsBroadcasterId(twoLinks, { ...FULL_FLEET, broadcasters: [] }), '');
  assert.equal(resolveConnectionsBroadcasterId([], null), '');
});

test('buildBotStartUrl carries the allowlisted returnTo so the road lands back on this page', () => {
  const url = new URL(buildBotStartUrl('https://spmt.example', { tenantId: 'owner-workspace', broadcasterId: '111', role: 'hearmeout-bot', scopes: ['chat:read', 'clips:edit'] }));
  assert.equal(url.origin, 'https://spmt.example');
  assert.equal(url.pathname, '/v1/identity/twitch-bots/start');
  assert.equal(url.searchParams.get('tenantId'), 'owner-workspace');
  assert.equal(url.searchParams.get('broadcasterId'), '111');
  assert.equal(url.searchParams.get('role'), 'hearmeout-bot');
  assert.equal(url.searchParams.get('scopes'), 'chat:read,clips:edit');
  assert.equal(url.searchParams.get('returnTo'), 'account');
});

function fakeMount() {
  const node = {
    innerHTML: '',
    handlers: {},
    addEventListener(type, fn) { (this.handlers[type] ??= []).push(fn); },
    querySelector() { return null; },
    dispatch(type, event) { for (const fn of this.handlers[type] ?? []) fn(event); },
  };
  return { node, root: { querySelector: (sel) => (sel === '[data-connections-console]' ? node : null) } };
}

test('in-progress add-box state survives a shell re-render: the page is a projection of controller state', async () => {
  const env = { fetchImpl: async () => ({ ok: true, json: async () => FULL_FLEET }), navigate: () => {} };
  const controller = new ConnectionsConsoleController(() => ({ tenantId: 'owner-workspace', providerLinks: LINKS }), env);
  const first = fakeMount();
  controller.mount(first.root);
  await controller.refresh();
  assert.match(first.node.innerHTML, /data-connections-card="streamweaver"/);
  // Pick the HearMeOut preset: program and boxes move together.
  const presetBtn = { dataset: { connectionsPreset: 'hearmeout-bot', scopes: 'chat:read' } };
  first.node.dispatch('click', { target: { closest: (sel) => (sel === '[data-connections-preset]' ? presetBtn : null) } });
  // Preset-plus-one: add the clips scope on top by hand.
  first.node.dispatch('change', { target: { matches: (sel) => sel === '[data-connections-scope]', value: 'clips:edit', checked: true } });
  // Open the scopes panel and the Twitch accordion.
  first.node.dispatch('toggle', { target: { matches: (sel) => sel === '[data-connections-scopes]', open: true, dataset: {} } });
  first.node.dispatch('toggle', { target: { matches: (sel) => sel === '[data-connections-platform]', open: true, dataset: { connectionsPlatform: 'twitch' } } });
  assert.deepEqual(controller.getAddState(), { program: 'hearmeout-bot', checkedScopes: ['chat:read', 'clips:edit'], scopesOpen: true });
  // A shell re-render replaces the mount node wholesale; the fresh
  // node's HTML is re-projected from the controller and every piece of
  // in-progress state is still there.
  const second = fakeMount();
  controller.mount(second.root);
  assert.match(second.node.innerHTML, /<option value="hearmeout-bot" selected>HearMeOut<\/option>/);
  assert.match(second.node.innerHTML, /<input type="checkbox" data-connections-scope value="chat:read" checked>/);
  assert.match(second.node.innerHTML, /<input type="checkbox" data-connections-scope value="clips:edit" checked>/);
  assert.match(second.node.innerHTML, /<details data-connections-scopes open>/);
  assert.match(second.node.innerHTML, /data-connections-platform="twitch" open>/);
  // And the authorize the box builds is MT's own case shape: the chosen
  // program, the checked set in canonical scope order, returning here.
  const url = new URL(controller.authorizeUrl());
  assert.equal(url.origin, 'https://spmt.example');
  assert.equal(url.searchParams.get('role'), 'hearmeout-bot');
  assert.equal(url.searchParams.get('scopes'), 'chat:read,clips:edit');
  assert.equal(url.searchParams.get('broadcasterId'), '111');
  assert.equal(url.searchParams.get('returnTo'), 'account');
});

test('the shell account page hosts the console beside the account-level OAuths', () => {
  assert.match(base, /from "\.\/connections-console\.js"/);
  assert.match(base, /CONNECTIONS_CONSOLE_CSS/);
  assert.match(base, /this\.syncConnectionsConsole\(root\)/);
  assert.match(base, /<span>CONNECTIONS<\/span><h2>Connected accounts & channels<\/h2>/);
  assert.match(base, /<div data-connections-console><\/div>/);
  // The section carries the anchor the apps' Manage connections
  // buttons target, so those buttons land on the section itself.
  assert.match(base, /<section class="spmt-account-section" id="connected-accounts">/);
  // The pre-console wording that sent bot connections into the apps is
  // gone; the Linked identities section now points at Connections.
  assert.doesNotMatch(base, /configured separately inside StreamWeaver/);
  assert.match(base, /Bot connections for your apps are managed in Connections, just below\./);
});

test('the web server serves the console module beside the shell modules it joins', () => {
  // The browser asset table is explicit: a shell module with no route
  // 404s, and its importers fail with it. The console's row stands with
  // the shell-ui rows it belongs to.
  assert.match(webServer, /\["\/assets\/spacemountain\/connections-console\.js", \{ file: resolve\(REPOSITORY_ROOT, "apps\/spacemountain\/dist\/connections-console\.js"\)/);
});

test('the bot road honors only the allowlisted returnTo and keeps its default otherwise', () => {
  assert.match(botApi, /returnTo\?:string/);
  assert.match(botApi, /url\.searchParams\.get\('returnTo'\)==='account'/);
  assert.match(botApi, /pending\.returnTo==='account'\?'\/\?view=account&botConnected=1':'\/apps\/streamweaver\?botConnected=1'/);
  assert.match(botApi, /pending\?\.returnTo==='account'\?'\/\?view=account&botError=':'\/apps\/streamweaver\?botError='/);
});
