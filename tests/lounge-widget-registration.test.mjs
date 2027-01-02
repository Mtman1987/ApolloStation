import assert from 'node:assert/strict';
import test from 'node:test';
import {
  discordStreamHubWidgetManifests,
  ensureFirstPartyOverlayWidgets,
} from '../apps/spmt-service/dist/overlay-widget-registration.js';
import { buildSubscriptionPlan } from '../scripts/lounge/eventsub-subscriptions.mjs';

function fakeControl(installs) {
  const widgets = new Map();
  const writes = [];
  return {
    writes,
    listInstalls: () => installs,
    listOverlayWidgets: (tenantId, appId) =>
      [...widgets.values()].filter((w) => !appId || w.manifest.appId === appId),
    registerOverlayWidget: ({ tenantId, manifest }) => {
      writes.push(`${manifest.appId}/${manifest.widgetId}`);
      widgets.set(`${manifest.appId}:${manifest.widgetId}`, { tenantId, manifest });
    },
  };
}

test('installed apps register lounge widgets so the editor is not empty', () => {
  const control = fakeControl([
    { appId: 'streamweaver', enabled: true },
    { appId: 'discord-stream-hub', enabled: true },
    { appId: 'nebula-arcade', enabled: true },
    { appId: 'hearmeout', enabled: false },
  ]);
  const written = ensureFirstPartyOverlayWidgets(control, 'spacemountainlive', 'https://apollo-node-1.hostless.app');
  // 21 StreamWeaver widgets (incl. sound-player) + full Lounge + 8 Lounge panels.
  assert.equal(written, 30);
  assert.ok(control.writes.includes('discord-stream-hub/lounge'));
  assert.ok(control.writes.includes('discord-stream-hub/lounge-main'));
  assert.ok(control.writes.includes('discord-stream-hub/lounge-athena'));
  assert.ok(control.writes.includes('streamweaver/tts-player'));
  assert.ok(control.writes.includes('streamweaver/sound-player'));
  // Nebula stays client-discovered; disabled apps register nothing.
  assert.ok(!control.writes.some((w) => w.startsWith('nebula-arcade/')));
  assert.ok(!control.writes.some((w) => w.startsWith('hearmeout/')));
});

test('ensure is idempotent: warm tenant writes nothing', () => {
  const control = fakeControl([{ appId: 'discord-stream-hub', enabled: true }]);
  assert.equal(ensureFirstPartyOverlayWidgets(control, 't1', 'https://node1.example'), 9);
  assert.equal(ensureFirstPartyOverlayWidgets(control, 't1', 'https://node1.example'), 0);
  // Origin change re-registers (renderer URLs move with the node).
  assert.equal(ensureFirstPartyOverlayWidgets(control, 't1', 'https://node1b.example'), 9);
});

test('lounge panel manifests point at the tenant panel renderer', () => {
  const manifests = discordStreamHubWidgetManifests('https://apollo-node-1.hostless.app', 'spacemountainlive');
  const main = manifests.find((m) => m.widgetId === 'lounge-main');
  assert.equal(
    main.rendererUrl,
    'https://apollo-node-1.hostless.app/apps/discord-stream-hub/overlay/lounge?tenant=spacemountainlive&panel=main',
  );
  assert.equal(main.supportsInteraction, true);
});

test('eventsub plan covers exactly the normalized types, gated shapes', () => {
  const plan = buildSubscriptionPlan('12345');
  assert.deepEqual(plan.map((p) => p.type), [
    'channel.cheer',
    'channel.subscribe',
    'channel.subscription.gift',
    'channel.subscription.message',
    'channel.follow',
    'channel.raid',
    'channel.ad_break.begin',
    'stream.online',
    'stream.offline',
  ]);
  const follow = plan.find((p) => p.type === 'channel.follow');
  assert.equal(follow.version, '2');
  assert.equal(follow.condition.moderator_user_id, '12345');
  const raid = plan.find((p) => p.type === 'channel.raid');
  assert.equal(raid.condition.to_broadcaster_user_id, '12345');
  assert.ok(plan.every((p) => p.transport.method === 'webhook' && p.transport.callback.endsWith('/lounge/eventsub')));
  assert.throws(() => buildSubscriptionPlan('spacemountainlive'), /numeric/);
});
