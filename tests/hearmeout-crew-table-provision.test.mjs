import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { createHearMeOutWebServer } from '../apps/hearmeout/dist/web-server-v3.js';
import { SqliteHearMeOutRoomMediaRuntime } from '../apps/hearmeout/dist/room-media-core.js';
import { CREW_TABLE_ROOM_ID } from '../apps/hearmeout/dist/crew-table.js';

// The provisioning route: POST /api/hearmeout/crew-table/provision invokes
// ensureCrewTableRoom under the caller's own principal. Only an SPMT admin
// principal (MT, from his signed-in session) can run it — a signed-in
// non-admin is refused, a crew seat's Bearer token is refused (service
// actors hold the member role on this road), and an unauthenticated caller
// never reaches the route. Running it twice is a verifying no-op.

const owner = { tenantId: 'crew', userId: 'mt-owner', displayName: 'MT', roles: ['admin'] };

function stubSpmt() {
  const services = {
    'athena-token': { actorType: 'service', actorId: 'athena', tenantIds: ['crew'], tenantMode: 'list', scopes: ['identity:read'] },
  };
  const server = createServer((request, response) => {
    response.setHeader('content-type', 'application/json');
    const authorization = request.headers.authorization ?? '';
    if (authorization.startsWith('Bearer ')) {
      const found = services[authorization.slice('Bearer '.length)];
      if (!found) { response.writeHead(401); response.end('{}'); return; }
      response.end(JSON.stringify(found));
      return;
    }
    if (request.headers.cookie === 'session=owner') { response.end(JSON.stringify({ actorId: 'mt-owner', tenantIds: ['crew'], scopes: ['admin'], displayName: 'MT' })); return; }
    if (request.headers.cookie === 'session=outsider') { response.end(JSON.stringify({ actorId: 'outsider', tenantIds: ['crew'], scopes: [], displayName: 'Outsider' })); return; }
    response.writeHead(401); response.end('{}');
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

async function hostWithoutCrewRoom(t) {
  const dir = await mkdtemp(join(tmpdir(), 'hmo-crew-provision-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'rooms.sqlite');
  const auth = await stubSpmt();
  const host = createHearMeOutWebServer({ spmtOrigin: 'http://127.0.0.1:' + auth.address().port, databasePath: path, port: 0 });
  await host.listen();
  t.after(async () => { await new Promise((resolve) => auth.close(resolve)); });
  return { base: 'http://127.0.0.1:' + host.server.address().port, path, host };
}

const asOwner = () => ({ cookie: 'session=owner', 'content-type': 'application/json' });
const asOutsider = () => ({ cookie: 'session=outsider', 'content-type': 'application/json' });
const asAthena = () => ({ authorization: 'Bearer athena-token', 'content-type': 'application/json' });
const provision = (base, headers) => fetch(base + '/api/hearmeout/crew-table/provision', { method: 'POST', headers });

test('provision route: owner provisions, non-owner and service actors are refused, second run is a no-op', async (t) => {
  const { base, path, host } = await hostWithoutCrewRoom(t);

  // Unauthenticated: the session road refuses before the route is reached.
  assert.equal((await provision(base, { 'content-type': 'application/json' })).status, 401);
  // Signed in but not an admin: refused.
  assert.equal((await provision(base, asOutsider())).status, 403);
  // A crew seat's Bearer token resolves to a member principal: refused.
  // There is no service-actor road into provisioning.
  assert.equal((await provision(base, asAthena())).status, 403);

  const first = await provision(base, asOwner());
  assert.equal(first.status, 200, await first.clone().text());
  const room = (await first.json()).room;
  assert.equal(room.roomId, CREW_TABLE_ROOM_ID);
  assert.equal(room.privacy, 'private');
  assert.equal(room.systemRoom, true);
  assert.equal(room.ownerUserId, 'mt-owner');

  // The room is live for a seat the moment it exists.
  const chat = await fetch(base + `/api/hearmeout/rooms/${CREW_TABLE_ROOM_ID}/chat`, { headers: asAthena() });
  assert.equal(chat.status, 200);

  // Second run under the owner: same room, verifying no-op.
  const second = await provision(base, asOwner());
  assert.equal(second.status, 200);
  assert.equal((await second.json()).room.instanceId, room.instanceId);

  await host.close();
  const runtime = new SqliteHearMeOutRoomMediaRuntime(path);
  t.after(() => runtime.close());
  assert.equal(runtime.listRooms(owner).filter((entry) => entry.roomId === CREW_TABLE_ROOM_ID).length, 1);
  const members = runtime.listMembers('crew', CREW_TABLE_ROOM_ID).map((member) => member.userId).sort();
  assert.deepEqual(members, ['mt-owner', 'service:athena', 'service:hermes', 'service:stella']);
});
