import test from 'node:test';
import assert from 'node:assert/strict';
import { StreamWeaverCommunityRuntime } from '../apps/streamweaver/dist/community-runtime.js';
import { StreamWeaverCommunityStore } from '../apps/streamweaver/dist/community-store.js';
import { SqliteStreamWeaverEconomyStore, DEFAULT_STREAMWEAVER_GAMBLE_SETTINGS } from '../apps/streamweaver/dist/economy.js';

const invocation = tenantId => ({ tenantId, canonicalTrigger: '!leader', args: [], actor: { displayName: 'Viewer', providerUserId: 'v1' }, provider: 'twitch', deliveryId: 'd1', channelId: 'c1' });

test('donor !leader serves the existing currency leaderboard, tenant scoped', async () => {
  const store = new StreamWeaverCommunityStore(':memory:'), economy = new SqliteStreamWeaverEconomyStore(':memory:');
  try {
    const runtime = new StreamWeaverCommunityRuntime(store, economy, {}, true);
    assert.match(await runtime.community(invocation('tenant')), /choose a custom currency name/);
    economy.putSettings('tenant', { ...DEFAULT_STREAMWEAVER_GAMBLE_SETTINGS, currencyName: 'Stardust', currencyConfigured: true });
    assert.match(await runtime.community(invocation('tenant')), /Stardust leaderboard is empty/);
    economy.setBalance('tenant', 'alice', 300); economy.setBalance('tenant', 'bob', 900); economy.setBalance('other', 'mallory', 9999);
    const text = await runtime.community(invocation('tenant'));
    assert.match(text, /🏆 Stardust: 1\. bob — 900 \| 2\. alice — 300/);
    assert.doesNotMatch(text, /mallory/);
  } finally { store.close(); economy.close(); }
});
