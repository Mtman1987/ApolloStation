import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const route = await readFile(new URL('../apps/discord-stream-hub/src/card-pack-render-route.ts', import.meta.url), 'utf8');
const webServer = await readFile(new URL('../apps/discord-stream-hub/src/web-server.ts', import.meta.url), 'utf8');
const integrated = await readFile(new URL('../apps/spacemountain-web/src/integrated-server.ts', import.meta.url), 'utf8');
const client = await readFile(new URL('../apps/streamweaver/src/automation/card-pack-render-client.ts', import.meta.url), 'utf8');

test('card-pack receiver serves the donor path and fails closed without a credential', () => {
  assert.ok(route.includes('url.pathname !== "/api/internal/card-pack/render"'));
  assert.ok(route.includes('card_pack_render_unconfigured'));
  assert.ok(route.includes('timingSafeEqual'));
});

test('card-pack receiver kicks the existing render worker and publishes via the media store', () => {
  assert.ok(route.includes('new DshCardPackRenderWorker'));
  assert.ok(route.includes('/apps/discord-stream-hub/api/media/'));
  assert.ok(route.includes('"https://apollo-node-2.hostless.app"'));
});

test('DSH web server and Node 1 integrated server both route the receiver', () => {
  assert.ok(webServer.includes('cardPackRender.route.handle'));
  assert.ok(integrated.includes("url.pathname==='/api/internal/card-pack/render'"));
});

test('StreamWeaver client sends tenantId with the render request', () => {
  assert.ok(client.includes('...(tenantId ? { tenantId } : {})'));
});
