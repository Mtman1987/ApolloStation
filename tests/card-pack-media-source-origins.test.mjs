import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const liveWorker = await readFile(new URL('../apps/discord-stream-hub/src/live-worker.ts', import.meta.url), 'utf8');
const renderRoute = await readFile(new URL('../apps/discord-stream-hub/src/card-pack-render-route.ts', import.meta.url), 'utf8');

test('DSH media renderer trusts the Node 2 card-pack overlay origin by default', () => {
  assert.ok(liveWorker.includes('sourceOrigins:[\"https://apollo-node-2.hostless.app\"'));
});

test('DSH_MEDIA_SOURCE_ORIGINS still extends the default media source origins', () => {
  assert.ok(liveWorker.includes('...(process.env.DSH_MEDIA_SOURCE_ORIGINS||\"\").split(\",\")'));
});

test('both card-pack render paths trust the Pokemon card-art origin by default', () => {
  assert.ok(liveWorker.includes('"https://images.pokemontcg.io"'));
  assert.ok(renderRoute.includes('"https://images.pokemontcg.io"'));
});
