import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const client = await readFile(
  new URL('../apps/streamweaver/src/automation/card-pack-render-client.ts', import.meta.url),
  'utf8',
);

test('card-pack render client defaults to Apollo Node 1, not retired Fly', () => {
  assert.ok(!client.includes('.fly.dev'), 'dead Fly donor host must not be the default');
  assert.ok(client.includes("'https://apollo-node-1.hostless.app'"));
});

test('card-pack render client keeps the explicit DSH origin override', () => {
  assert.ok(client.includes('process.env.DISCORD_STREAM_HUB_URL'));
  assert.ok(client.includes("'/api/internal/card-pack/render'"));
});
