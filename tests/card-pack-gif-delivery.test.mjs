import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const client = await readFile(new URL('../apps/streamweaver/src/automation/card-pack-render-client.ts', import.meta.url), 'utf8');
const handlers = await readFile(new URL('../apps/streamweaver/src/automation/subactions/PokemonHandlers.ts', import.meta.url), 'utf8');
const executor = await readFile(new URL('../apps/streamweaver/src/automation/SubActionExecutor.ts', import.meta.url), 'utf8');

test('render client delivers the finished GIF exactly once via notify', () => {
  assert.ok(client.includes('export async function deliverCardPackGif'));
  assert.ok(client.includes('await notify(gifUrl)'));
  assert.ok(client.includes('if (!gifUrl) return null;'));
});

test('both pack-open callers deliver instead of fire-and-forget queueing', () => {
  for (const source of [handlers, executor]) {
    assert.ok(source.includes('deliverCardPackGif(canonical, captureTenant'));
    assert.ok(source.includes('your pack GIF is ready: ${gifUrl}'));
    assert.ok(!source.includes('queueCardPackGif'));
  }
});
