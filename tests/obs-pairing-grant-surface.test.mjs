import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DEVICE_AUTOMATION_ACTIONS } from '../packages/contracts/dist/index.js';

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

test('shipped OBS pairing requests every capability the grant surface offers', () => {
  const controls = read('apps/streamweaver/src/web-controls.ts');
  const runner = read('scripts/run-companion-obs.mjs');
  for (const capability of ['obs.scene', 'obs.stream', 'media.playback']) {
    assert.ok(controls.includes(`"${capability}"`), `pairing request is missing ${capability}`);
    assert.ok(runner.includes(`'${capability}'`), `local runner filter drops ${capability}`);
  }
});

test('Devices grant surface offers every contract automation action', () => {
  const client = read('apps/streamweaver/src/web-client.ts');
  const choices = [...client.matchAll(/\['([a-z]+\.[a-z.]+)','[^']+','([a-z]+\.[a-z]+)'\]/g)]
    .map((match) => [match[1], match[2]]);
  assert.deepEqual(Object.fromEntries(choices), { ...DEVICE_AUTOMATION_ACTIONS });
});
