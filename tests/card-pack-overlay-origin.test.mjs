import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const event = await readFile(
  new URL('../apps/streamweaver/src/automation/card-pack-event.ts', import.meta.url),
  'utf8',
);

test('card-pack overlay URL defaults to Apollo Node 2, not retired Fly', () => {
  assert.ok(!event.includes('.fly.dev'), 'dead Fly donor host must not be the default');
  assert.ok(event.includes("'https://apollo-node-2.hostless.app'"));
});

test('card-pack overlay URL keeps the explicit StreamWeaver origin overrides', () => {
  assert.ok(event.includes('process.env.NEXT_PUBLIC_STREAMWEAVE_URL'));
  assert.ok(event.includes('process.env.STREAMWEAVER_URL'));
  assert.ok(event.includes('/overlay/card-pack?event='));
});
