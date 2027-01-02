import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DEVICE_AUTOMATION_ACTIONS } from '../packages/contracts/dist/index.js';

const client = readFileSync(new URL('../apps/streamweaver/src/web-client.ts', import.meta.url), 'utf8');

function editorSegment() {
  const start = client.indexOf('const deviceChoices=');
  const end = client.indexOf("if(a.type==='run-native'", start);
  assert.ok(start >= 0 && end > start, 'device-command editor segment is missing');
  return client.slice(start, end);
}

test('flow editor device-command dropdown offers every contract action', () => {
  const segment = editorSegment();
  const choices = [...segment.matchAll(/\['([a-z]+(?:\.[a-z]+)+)','([^']+)','([a-z]+\.[a-z]+)'\]/g)]
    .map((match) => [match[1], match[2], match[3]]);

  // A future contract action must fail here until it is pickable in the
  // editor, instead of silently remaining reachable only by import or AI.
  assert.deepEqual(
    Object.fromEntries(choices.map(([action, , capability]) => [action, capability])),
    { ...DEVICE_AUTOMATION_ACTIONS },
  );
  assert.equal(new Set(choices.map(([action]) => action)).size, choices.length);
  assert.ok(choices.every(([, label]) => label.trim().length > 0));
  assert.ok(client.includes("['device-command','Control paired device']"));
  assert.ok(!segment.includes('<label>Media action'));
});

test('every pickable device action has its payload fields and defaults', () => {
  const segment = editorSegment();
  const defaultsStart = client.indexOf("const prior=action.config.payload||{},defaults=");
  const defaultsEnd = client.indexOf('drawBuilder();}', defaultsStart);
  assert.ok(defaultsStart >= 0 && defaultsEnd > defaultsStart, 'device-command payload defaults are missing');
  const defaults = client.slice(defaultsStart, defaultsEnd);

  const payloadFields = {
    'obs.scene.set': ['sceneName'],
    'obs.source.visibility.set': ['sceneName', 'sourceName', 'visible'],
    'obs.scene.get': [],
    'obs.source.text.set': ['sourceName', 'text'],
    'obs.browser.url.set': ['sourceName', 'url'],
    'obs.record.start': [],
    'obs.record.stop': [],
    'obs.stream.start': [],
    'obs.stream.stop': [],
    'media.play': ['inputName'],
    'media.pause': ['inputName'],
    'media.seek': ['inputName', 'positionMs'],
    'media.volume.set': ['inputName', 'volume'],
    'media.mute.set': ['inputName', 'muted'],
    'obs.source.visibility.toggle': ['sceneName', 'sourceName'],
    'obs.scene.list': [],
    'obs.media.file.set': ['sourceName', 'filePath'],
    'obs.source.filter.set': ['sourceName', 'filterName', 'enabled'],
    'obs.browser.refresh': ['sourceName'],
    'obs.record.pause': [],
    'obs.record.resume': [],
    'obs.virtualcam.start': [],
    'obs.virtualcam.stop': [],
    'media.restart': ['inputName'],
    'media.stop': ['inputName'],
  };
  assert.deepEqual(Object.keys(payloadFields).sort(), Object.keys(DEVICE_AUTOMATION_ACTIONS).sort());

  for (const [action, fields] of Object.entries(payloadFields)) {
    assert.ok(defaults.includes(`'${action}':`), `${action} has no editor payload default`);
    for (const field of fields) {
      assert.ok(
        segment.includes(`data-device-payload="${field}"`),
        `${action} payload field ${field} is not editable`,
      );
    }
  }
  assert.ok(segment.includes("c.action==='obs.scene.get'?field('Save current scene as','saveAs'"));
  assert.ok(client.includes("['muted','visible','enabled'].includes(target.dataset.devicePayload)"));
});

test('edited browser controller remains syntactically valid', () => {
  const start = client.indexOf('`');
  const end = client.lastIndexOf('`');
  assert.ok(start >= 0 && end > start, 'browser controller template is missing');
  const browserJs = client.slice(start + 1, end)
    .replace('${STREAMWEAVER_AI_FLOW_IDEA_LIMIT}', '0');
  assert.doesNotThrow(() => new Function(browserJs));
});
