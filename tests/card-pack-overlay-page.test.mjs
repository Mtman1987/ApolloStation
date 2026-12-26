import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const page = await readFile(
  new URL('../apps/streamweaver/src/card-pack-overlay-page.ts', import.meta.url),
  'utf8',
);
const webServer = await readFile(
  new URL('../apps/streamweaver/src/web-server.ts', import.meta.url),
  'utf8',
);

test('card-pack overlay page decodes the donor event payload and escapes card text', () => {
  assert.ok(page.includes('decodeStreamWeaverCardPackEvent'));
  assert.ok(page.includes('function esc('));
  assert.ok(page.includes('esc(card.name)'));
  assert.ok(!page.includes('.fly.dev'), 'dead Fly donor host must not return');
});

test('capture=1 returns the JSON card list the DSH renderer fetches', () => {
  assert.ok(page.includes('cardPackOverlayCapture'));
  assert.ok(page.includes('artUrl: card.imageUrl'));
  assert.ok(page.includes('rarity: card.rarity ?? "common"'));
});

test('StreamWeaver web server serves /overlay/card-pack and rejects bad events', () => {
  assert.ok(webServer.includes('"/overlay/card-pack"'));
  assert.ok(webServer.includes('handleCardPackOverlay(url.searchParams.get("event")'));
  assert.ok(webServer.includes('card_pack_event_invalid'));
});
