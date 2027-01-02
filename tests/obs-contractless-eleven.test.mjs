import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DEVICE_AUTOMATION_ACTIONS, assertDeviceAutomationPayload } from '../packages/contracts/dist/index.js';
import { CompanionObsWebSocket } from '../apps/companion/dist/obs-adapter.js';

const NEW = {
  'obs.source.visibility.toggle': 'obs.scene',
  'obs.scene.list': 'obs.scene',
  'obs.media.file.set': 'obs.scene',
  'obs.source.filter.set': 'obs.scene',
  'obs.browser.refresh': 'obs.scene',
  'obs.record.pause': 'obs.stream',
  'obs.record.resume': 'obs.stream',
  'obs.virtualcam.start': 'obs.stream',
  'obs.virtualcam.stop': 'obs.stream',
  'media.restart': 'media.playback',
  'media.stop': 'media.playback',
};

test('eleven contractless donor OBS actions join the contract, screenshot does not', () => {
  assert.equal(Object.keys(DEVICE_AUTOMATION_ACTIONS).length, 25);
  for (const [action, capability] of Object.entries(NEW)) {
    assert.equal(DEVICE_AUTOMATION_ACTIONS[action], capability, action);
  }
  assert.ok(!Object.keys(DEVICE_AUTOMATION_ACTIONS).some((a) => a.includes('screenshot')));
});

test('payload validation carries exact donor fields and refuses bad shapes', () => {
  assert.deepEqual(assertDeviceAutomationPayload('obs.source.visibility.toggle', { sceneName: 'Game', sourceName: 'Cam', extra: 1 }), { sceneName: 'Game', sourceName: 'Cam' });
  assert.deepEqual(assertDeviceAutomationPayload('obs.scene.list', { extra: 1 }), {});
  assert.deepEqual(assertDeviceAutomationPayload('obs.media.file.set', { sourceName: 'Movie', filePath: 'C:\\media\\intro.mp4' }), { sourceName: 'Movie', filePath: 'C:\\media\\intro.mp4' });
  assert.throws(() => assertDeviceAutomationPayload('obs.media.file.set', { sourceName: 'Movie', filePath: 'https://example.com/x.mp4' }), /local file path/);
  assert.throws(() => assertDeviceAutomationPayload('obs.media.file.set', { sourceName: 'Movie', filePath: '' }), /local file path/);
  assert.deepEqual(assertDeviceAutomationPayload('obs.source.filter.set', { sourceName: 'Cam', filterName: 'Blur', enabled: false }), { sourceName: 'Cam', filterName: 'Blur', enabled: false });
  assert.throws(() => assertDeviceAutomationPayload('obs.source.filter.set', { sourceName: 'Cam', filterName: 'Blur', enabled: 'yes' }), /boolean/);
  assert.deepEqual(assertDeviceAutomationPayload('obs.browser.refresh', { sourceName: 'Alerts' }), { sourceName: 'Alerts' });
  for (const action of ['obs.record.pause', 'obs.record.resume', 'obs.virtualcam.start', 'obs.virtualcam.stop']) {
    assert.deepEqual(assertDeviceAutomationPayload(action, { extra: 1 }), {}, action);
  }
  assert.deepEqual(assertDeviceAutomationPayload('media.restart', { inputName: 'Movie' }), { inputName: 'Movie' });
  assert.deepEqual(assertDeviceAutomationPayload('media.stop', { inputName: 'Movie' }), { inputName: 'Movie' });
  assert.throws(() => assertDeviceAutomationPayload('media.stop', {}), /inputName/);
});

class Socket extends EventTarget {
  readyState = 1; messages = [];
  constructor() { super(); queueMicrotask(() => this.emit({ op: 0, d: { rpcVersion: 1 } })); }
  emit(v) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(v) })); }
  send(raw) {
    const m = JSON.parse(raw); this.messages.push(m);
    const data = m.d.requestType === 'GetSceneList'
      ? { scenes: [{ sceneName: 'Gameplay' }, { sceneName: 'BRB' }] }
      : { sceneItemId: 17, sceneItemEnabled: true };
    queueMicrotask(() => this.emit(m.op === 1
      ? { op: 2, d: { negotiatedRpcVersion: 1 } }
      : { op: 7, d: { requestId: m.d.requestId, requestType: m.d.requestType, requestStatus: { result: true, code: 100 }, responseData: data } }));
  }
  close() { this.readyState = 3; this.dispatchEvent(new Event('close')); }
}

test('adapter maps each of the eleven to its donor OBS WebSocket call', async () => {
  let socket;
  const obs = new CompanionObsWebSocket({ url: 'ws://127.0.0.1:4455', socketFactory: () => socket = new Socket() });
  const types = () => socket.messages.filter((m) => m.op === 6).map((m) => m.d.requestType);
  try {
    const toggle = await obs.execute({ action: 'obs.source.visibility.toggle', payload: { sceneName: 'Game', sourceName: 'Cam' } });
    assert.deepEqual(types(), ['GetSceneItemId', 'GetSceneItemEnabled', 'SetSceneItemEnabled']);
    assert.equal(socket.messages.at(-1).d.requestData.sceneItemEnabled, false);
    assert.match(toggle.detail, /hidden/);
    const list = await obs.execute({ action: 'obs.scene.list', payload: {} });
    assert.equal(list.detail, 'Gameplay, BRB');
    await obs.execute({ action: 'obs.media.file.set', payload: { sourceName: 'Movie', filePath: '/home/mt/intro.mp4' } });
    assert.deepEqual(socket.messages.at(-1).d.requestData, { inputName: 'Movie', inputSettings: { local_file: '/home/mt/intro.mp4' } });
    await assert.rejects(() => obs.execute({ action: 'obs.media.file.set', payload: { sourceName: 'Movie', filePath: 'https://example.com/x.mp4' } }), /local file path/);
    await obs.execute({ action: 'obs.source.filter.set', payload: { sourceName: 'Cam', filterName: 'Blur', enabled: true } });
    assert.deepEqual(socket.messages.at(-1).d.requestData, { sourceName: 'Cam', filterName: 'Blur', filterEnabled: true });
    await obs.execute({ action: 'obs.browser.refresh', payload: { sourceName: 'Alerts' } });
    assert.deepEqual(socket.messages.at(-1).d.requestData, { inputName: 'Alerts', propertyName: 'refreshnocache' });
    for (const [action, requestType] of [['obs.record.pause', 'PauseRecord'], ['obs.record.resume', 'ResumeRecord'], ['obs.virtualcam.start', 'StartVirtualCam'], ['obs.virtualcam.stop', 'StopVirtualCam']]) {
      await obs.execute({ action, payload: {} });
      assert.equal(socket.messages.at(-1).d.requestType, requestType, action);
    }
    await obs.execute({ action: 'media.restart', payload: { inputName: 'Movie' } });
    assert.equal(socket.messages.at(-1).d.requestData.mediaAction, 'OBS_WEBSOCKET_MEDIA_INPUT_ACTION_RESTART');
    await obs.execute({ action: 'media.stop', payload: { inputName: 'Movie' } });
    assert.equal(socket.messages.at(-1).d.requestData.mediaAction, 'OBS_WEBSOCKET_MEDIA_INPUT_ACTION_STOP');
  } finally { obs.close(); }
});

test('relay, grant, and editor surfaces carry every contract action', () => {
  const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
  const relay = read('apps/companion/src/device-relay.ts');
  for (const [action, capability] of Object.entries(DEVICE_AUTOMATION_ACTIONS)) {
    assert.ok(relay.includes(`"${action}": "${capability}"`), `relay missing ${action}`);
  }
  const client = read('apps/streamweaver/src/web-client.ts');
  const choices = [...client.matchAll(/\['([a-z]+(?:\.[a-z]+)+)','([^']+)','([a-z]+\.[a-z]+)'\]/g)]
    .map((m) => [m[1], m[3]]);
  // Grant checkboxes and editor dropdown each list the full contract map.
  assert.equal(choices.length, 50);
  assert.deepEqual(Object.fromEntries(choices.slice(0, 25)), { ...DEVICE_AUTOMATION_ACTIONS });
  assert.deepEqual(Object.fromEntries(choices.slice(25)), { ...DEVICE_AUTOMATION_ACTIONS });
});
