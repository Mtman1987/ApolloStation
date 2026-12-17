import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DshLoungeOverlayWeb } from '../apps/discord-stream-hub/dist/lounge-overlay.js';

// Lounge decoupling: static scene shell on spacemountain.live, Node 1 only
// serves panels + state. CORS for the static origins, ?api= absolute panel
// endpoint, keep-last-state polling, exact scene geometry in the shell.

async function withOverlay(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-lounge-decoupling-'));
  const overlay = new DshLoungeOverlayWeb(join(dir, 'state.sqlite'));
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://local');
    if (!await overlay.handle(req, res, url)) { res.writeHead(404); res.end(); }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { overlay.close(); await new Promise((resolve) => server.close(resolve)); rmSync(dir, { recursive: true, force: true }); });
  return 'http://127.0.0.1:' + server.address().port;
}

test('lounge state + advance lanes answer CORS for static shell origins only', async (t) => {
  const base = await withOverlay(t);
  const state = await fetch(base + '/apps/discord-stream-hub/api/lounge/state?tenant=spacemountainlive', {
    headers: { origin: 'https://spacemountain.live' },
  });
  assert.equal(state.status, 200);
  assert.equal(state.headers.get('access-control-allow-origin'), 'https://spacemountain.live');
  assert.equal(state.headers.get('access-control-allow-credentials'), null);

  const stranger = await fetch(base + '/apps/discord-stream-hub/api/lounge/state?tenant=spacemountainlive', {
    headers: { origin: 'https://evil.example' },
  });
  assert.equal(stranger.headers.get('access-control-allow-origin'), null);

  for (const path of ['/apps/discord-stream-hub/api/lounge/media/advance', '/apps/discord-stream-hub/api/lounge/stella/advance']) {
    const preflight = await fetch(base + path, {
      method: 'OPTIONS',
      headers: { origin: 'http://spacemountain.live', 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type' },
    });
    assert.equal(preflight.status, 204, path);
    assert.equal(preflight.headers.get('access-control-allow-origin'), 'http://spacemountain.live', path);
    assert.match(preflight.headers.get('access-control-allow-methods') || '', /POST/, path);
  }

  // Credentialed command ingress gets no CORS preflight.
  const command = await fetch(base + '/apps/discord-stream-hub/api/lounge/command', {
    method: 'OPTIONS',
    headers: { origin: 'https://spacemountain.live', 'access-control-request-method': 'POST' },
  });
  assert.equal(command.headers.get('access-control-allow-origin'), null);
});

test('panel ?api= pins state endpoint + starfield to absolute node origin', async (t) => {
  const base = await withOverlay(t);
  const html = await (await fetch(base + '/apps/discord-stream-hub/overlay/lounge?tenant=spacemountainlive&panel=main&api=https://apollo-node-1.hostless.app')).text();
  assert.match(html, /https:\/\/apollo-node-1\.hostless\.app\/apps\/discord-stream-hub\/api\/lounge\/state\?tenant=spacemountainlive/);
  assert.match(html, /https:\/\/apollo-node-1\.hostless\.app\/assets\/overlay-bay\/starfield-pingpong\.mp4/);
  // Keep-last-state: reconnecting placeholder only before first good tick.
  assert.match(html, /if\(!tickOk\)text\('detail','Community systems are reconnecting\./);

  const relative = await (await fetch(base + '/apps/discord-stream-hub/overlay/lounge?tenant=spacemountainlive&panel=main')).text();
  assert.match(relative, /"\/apps\/discord-stream-hub\/api\/lounge\/state\?tenant=spacemountainlive"/);

  const bogus = await (await fetch(base + '/apps/discord-stream-hub/overlay/lounge?tenant=spacemountainlive&api=javascript:alert(1)')).text();
  assert.doesNotMatch(bogus, /javascript:alert/);
});

test('static lounge scene shell replicates OverlayBay geometry and retry contract', () => {
  const shell = readFileSync(new URL('../static/spacemountain-entrance/lounge-scene/index.html', import.meta.url), 'utf8');
  assert.match(shell, /LOUNGE-SCENE-SHELL v1/);
  for (const panel of ['main', 'now', 'music', 'chat', 'tag', 'creator0', 'creator1', 'athena']) {
    assert.match(shell, new RegExp('data-panel="' + panel + '"'), panel);
  }
  // Exact live scene geometry (OverlayBay 24/7, /t/spacemountainlive/public).
  for (const geometry of [
    'left:2.5%;top:4.5%;width:69.5%;height:67%',
    'left:75.5%;top:4.5%;width:22%;height:7.5%',
    'left:75.5%;top:16%;width:22%;height:24%',
    'left:75.5%;top:44%;width:22%;height:49%',
    'left:2.5%;top:76%;width:21%;height:17%',
    'left:26.75%;top:76%;width:21%;height:17%',
    'left:51%;top:76%;width:21%;height:17%',
    'left:1%;top:36%;width:16%;height:42%',
  ]) assert.ok(shell.includes(geometry), geometry);
  assert.match(shell, /starfield-pingpong\.mp4/);
  assert.match(shell, /cdn\.jsdelivr\.net\/gh\/Mtman1987\/ApolloStation@main/);
  // Loaded panels are never reloaded; only suspect ones retry with backoff.
  assert.match(shell, /if \(entry\.good \|\| !entry\.started/);
  assert.match(shell, /api\/lounge\/state\?tenant=/);
  const script = shell.match(/<script>([\s\S]*?)<\/script>/)?.[1];
  assert.ok(script);
  assert.doesNotThrow(() => new Function(script));
});

test('product-web crossOriginApi lanes pass preflight + CORS for static origins only', async (t) => {
  const { createProductAppWebServer } = await import('../packages/app-foundation/dist/product-web.js');
  const app = createProductAppWebServer({
    descriptor: { appId: 'discord-stream-hub', name: 'DSH', kicker: 'k', tagline: 't', description: 'd', sceneUrl: '/x.webp', sections: [] },
    port: 0, host: '127.0.0.1',
    crossOriginApi: {
      paths: ['/api/discord-stream-hub/lounge/state', '/api/discord-stream-hub/lounge/media/advance'],
      origins: ['https://spacemountain.live', 'http://spacemountain.live'],
    },
    handleApi: (request, response) => { response.writeHead(200, { 'content-type': 'application/json' }); response.end('{}'); return true; },
  });
  await app.listen();
  t.after(() => app.close());
  const base = 'http://127.0.0.1:' + app.server.address().port;

  const preflight = await fetch(base + '/apps/discord-stream-hub/api/lounge/media/advance', {
    method: 'OPTIONS',
    headers: { origin: 'http://spacemountain.live', 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type' },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), 'http://spacemountain.live');
  assert.match(preflight.headers.get('access-control-allow-methods') || '', /POST/);
  assert.equal(preflight.headers.get('access-control-allow-credentials'), null);

  const state = await fetch(base + '/apps/discord-stream-hub/api/lounge/state?tenant=spacemountainlive', {
    headers: { origin: 'https://spacemountain.live' },
  });
  assert.equal(state.status, 200);
  assert.equal(state.headers.get('access-control-allow-origin'), 'https://spacemountain.live');

  const stranger = await fetch(base + '/apps/discord-stream-hub/api/lounge/media/advance', {
    method: 'OPTIONS',
    headers: { origin: 'https://evil.example', 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type' },
  });
  assert.equal(stranger.status, 403);
  assert.equal(stranger.headers.get('access-control-allow-origin'), null);
});
