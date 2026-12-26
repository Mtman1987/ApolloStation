import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { createHearMeOutWebServer, HearMeOutRoomConsoleStore } from '../apps/hearmeout/dist/web-server-v3.js';
import { SqliteHearMeOutRoomMediaRuntime } from '../apps/hearmeout/dist/room-media-core.js';
import { CREW_TABLE_ROOM_ID, crewServicePrincipal, ensureCrewTableRoom } from '../apps/hearmeout/dist/crew-table.js';

// The crew table: one permanent private HearMeOut room for MT and the three
// crew Muse seats. Covers the Bearer service-actor road with server-stamped
// provenance, the read cursor past the 150-message window, the mediation
// packet gate, per-seat read receipts, and idempotent provisioning.

const owner = { tenantId: 'crew', userId: 'mt-owner', displayName: 'MT', roles: ['admin'] };
const athena = crewServicePrincipal('crew', 'athena');
const stella = crewServicePrincipal('crew', 'stella');

function stubSpmt() {
  const services = {
    'athena-token': { actorType: 'service', actorId: 'athena', tenantIds: ['crew'], tenantMode: 'list', scopes: ['hearmeout:use'] },
    'stella-token': { actorType: 'service', actorId: 'stella', tenantIds: ['crew'], tenantMode: 'list', scopes: ['hearmeout:use'] },
    'hermes-token': { actorType: 'service', actorId: 'hermes', tenantIds: ['crew'], tenantMode: 'list', scopes: ['hearmeout:use'] },
    'streamweaver-token': { actorType: 'service', actorId: 'streamweaver', tenantIds: ['crew'], tenantMode: 'list', scopes: [] },
    'user-token': { actorType: 'user', actorId: 'someone', tenantIds: ['crew'], scopes: [] },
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

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'hmo-crew-table-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return join(dir, 'rooms.sqlite');
}

async function hostWithCrewRoom(t, path) {
  const runtime = new SqliteHearMeOutRoomMediaRuntime(path);
  ensureCrewTableRoom(runtime, owner);
  runtime.close();
  const auth = await stubSpmt();
  const host = createHearMeOutWebServer({ spmtOrigin: 'http://127.0.0.1:' + auth.address().port, databasePath: path, port: 0 });
  await host.listen();
  t.after(async () => { await host.close(); await new Promise((resolve) => auth.close(resolve)); });
  return 'http://127.0.0.1:' + host.server.address().port;
}

const bearer = (token) => ({ authorization: `Bearer ${token}`, 'content-type': 'application/json' });
const asAthena = () => bearer('athena-token');
const asStella = () => bearer('stella-token');
const asHermes = () => bearer('hermes-token');
const asOwner = () => ({ cookie: 'session=owner', 'content-type': 'application/json' });
const asOutsider = () => ({ cookie: 'session=outsider', 'content-type': 'application/json' });
const post = (base, path, headers, body) => fetch(base + path, { method: 'POST', headers, body: JSON.stringify(body) });
const get = (base, path, headers) => fetch(base + path, { headers });
const chatPath = `/api/hearmeout/rooms/${CREW_TABLE_ROOM_ID}/chat`;

test('crew table provisioning is idempotent: run twice, exactly one room and one seat set', async (t) => {
  const path = await fixture(t);
  const runtime = new SqliteHearMeOutRoomMediaRuntime(path);
  t.after(() => runtime.close());
  const first = ensureCrewTableRoom(runtime, owner);
  const second = ensureCrewTableRoom(runtime, owner);
  const third = ensureCrewTableRoom(runtime, owner);
  assert.equal(first.roomId, CREW_TABLE_ROOM_ID);
  assert.equal(second.roomId, CREW_TABLE_ROOM_ID);
  assert.equal(third.instanceId, first.instanceId);
  assert.equal(first.privacy, 'private');
  assert.equal(first.systemRoom, true);
  assert.equal(first.ownerUserId, 'mt-owner');
  assert.equal(runtime.listRooms(owner).filter((room) => room.roomId === CREW_TABLE_ROOM_ID).length, 1);
  const members = runtime.listMembers('crew', CREW_TABLE_ROOM_ID).map((member) => member.userId).sort();
  assert.deepEqual(members, ['mt-owner', 'service:athena', 'service:hermes', 'service:stella']);
  assert.throws(() => ensureCrewTableRoom(runtime, { tenantId: 'crew', userId: 'x', displayName: 'X', roles: ['member'] }), /admin principal/);
});

test('Bearer road binds one credential to one seat and provenance is server-stamped', async (t) => {
  const base = await hostWithCrewRoom(t, await fixture(t));
  const created = await post(base, chatPath, asAthena(), { id: 'msg-athena-1', text: 'Keeper creation was refused on Account 1.', meta: { seat: 'stella', scope: 'crew-rules', relayOf: { seat: 'mt', messageId: 'msg-mt-0' } } });
  assert.equal(created.status, 201, await created.clone().text());
  const message = (await created.json()).message;
  assert.equal(message.userId, 'service:athena');
  assert.equal(message.displayName, 'Athena');
  assert.equal(message.kind, 'service');
  // The body claimed seat "stella"; the server stamped the authenticated seat.
  assert.equal(message.meta.seat, 'athena');
  assert.equal(message.meta.scope, 'crew-rules');
  assert.deepEqual(message.meta.relayOf, { seat: 'mt', messageId: 'msg-mt-0' });

  const stellaPost = await post(base, chatPath, asStella(), { id: 'msg-stella-1', text: 'Holding position in the packet.', meta: { seat: 'athena' } });
  assert.equal((await stellaPost.json()).message.meta.seat, 'stella');

  const ownerPost = await post(base, chatPath, asOwner(), { id: 'msg-mt-1', text: 'Rule one way or the other.', meta: { seat: 'athena', scope: 'crew-rules' } });
  const ownerMessage = (await ownerPost.json()).message;
  assert.equal(ownerMessage.userId, 'mt-owner');
  assert.equal(ownerMessage.kind, 'human');
  assert.equal(ownerMessage.meta.seat, 'mt');

  // A service identity that is not a crew seat, a non-service Bearer token,
  // and an unknown token are all refused before any room is touched.
  assert.equal((await post(base, chatPath, bearer('streamweaver-token'), { text: 'not a seat' })).status, 403);
  assert.equal((await post(base, chatPath, bearer('user-token'), { text: 'not a service' })).status, 403);
  assert.equal((await post(base, chatPath, bearer('bogus-token'), { text: 'unknown' })).status, 401);

  // Membership still gates the room: a signed-in non-member reads nothing.
  assert.equal((await get(base, chatPath, asOutsider())).status, 403);
  const read = await get(base, chatPath, asHermes());
  assert.equal(read.status, 200);
  const ids = (await read.json()).messages.map((entry) => entry.id);
  assert.deepEqual(ids, ['msg-athena-1', 'msg-stella-1', 'msg-mt-1']);
});

test('chat cursor pages past the 150-message window with no gaps for a reader who slept', async (t) => {
  const path = await fixture(t);
  const runtime = new SqliteHearMeOutRoomMediaRuntime(path);
  runtime.createRoom(owner, { roomId: 'cursor-room', name: 'Cursor room', privacy: 'public', operationId: 'cursor-room:create' });
  runtime.joinRoom(athena, 'cursor-room', 'cursor-room:join-athena');
  runtime.joinRoom(crewServicePrincipal('crew', 'hermes'), 'cursor-room', 'cursor-room:join-hermes');
  runtime.close();
  const auth = await stubSpmt();
  const host = createHearMeOutWebServer({ spmtOrigin: 'http://127.0.0.1:' + auth.address().port, databasePath: path, port: 0 });
  await host.listen();
  t.after(async () => { await host.close(); await new Promise((resolve) => auth.close(resolve)); });
  const base = 'http://127.0.0.1:' + host.server.address().port;
  const roomChat = '/api/hearmeout/rooms/cursor-room/chat';
  const total = 520;
  const expected = [];
  for (let index = 1; index <= total; index++) {
    const id = `bulk-${String(index).padStart(4, '0')}`;
    expected.push(id);
    const response = await post(base, roomChat, asAthena(), { id, text: `message ${index}` });
    assert.equal(response.status, 201);
  }
  // The plain window still shows only the newest 150: a sleeping reader
  // using it alone would silently lose the oldest 370.
  const window = await (await get(base, roomChat, asHermes())).json();
  assert.equal(window.messages.length, 150);
  assert.equal(window.messages[0].id, 'bulk-0371');
  assert.equal(window.messages[149].id, 'bulk-0520');
  // The cursor walk from the beginning recovers every message, in order,
  // with no duplicates and no gaps, and the page size is capped at 500.
  const walked = [];
  let after = '';
  for (let page = 0; page < 4; page++) {
    const result = await (await get(base, `${roomChat}?after=${encodeURIComponent(after)}&limit=10000`, asHermes())).json();
    assert.ok(result.messages.length <= 500, 'page respects the 500 cap');
    walked.push(...result.messages.map((entry) => entry.id));
    if (!result.messages.length) break;
    after = result.nextAfter;
    if (result.messages.length < 500) break;
  }
  assert.deepEqual(walked, expected);
  assert.equal(new Set(walked).size, total);
  const tail = await (await get(base, `${roomChat}?after=bulk-0520`, asHermes())).json();
  assert.deepEqual(tail.messages, []);
  assert.equal((await get(base, `${roomChat}?after=msg-nope`, asHermes())).status, 404);
  assert.equal((await get(base, `${roomChat}?limit=abc`, asHermes())).status, 400);
});

test('packet gate is structural: escalation refuses until the mediation evidence exists, naming the missing field', async (t) => {
  const path = await fixture(t);
  const runtime = new SqliteHearMeOutRoomMediaRuntime(path);
  ensureCrewTableRoom(runtime, owner);
  runtime.close();
  const store = new HearMeOutRoomConsoleStore(path);
  t.after(() => store.close());
  const packet = store.createPacket(athena, CREW_TABLE_ROOM_ID, { packetId: 'pkt-keeper', issue: 'Deploy the keeper on Account 1 or wait for Node 3?', scope: 'lounge-keeper' });
  assert.equal(packet.openedBy, 'athena');
  assert.equal(packet.status, 'open');
  assert.deepEqual(packet.majority.undecided, ['athena', 'hermes', 'mt', 'stella']);
  // Idempotent create: the same packet id returns the same packet.
  assert.equal(store.createPacket(stella, CREW_TABLE_ROOM_ID, { packetId: 'pkt-keeper', issue: 'different words', scope: 'lounge-keeper' }).issue, packet.issue);

  assert.throws(() => store.escalatePacket(athena, CREW_TABLE_ROOM_ID, 'pkt-keeper'), /missing field "positions"/);
  const oneSeat = store.appendPacketPosition(athena, CREW_TABLE_ROOM_ID, 'pkt-keeper', { stance: 'sign', body: 'Deploy on Account 1, dormant.', evidence: ['PR #916 check run'] });
  assert.equal(oneSeat.positions[0].seat, 'athena');
  assert.throws(() => store.escalatePacket(athena, CREW_TABLE_ROOM_ID, 'pkt-keeper'), /missing field "positions"/);
  const twoSeats = store.appendPacketPosition(stella, CREW_TABLE_ROOM_ID, 'pkt-keeper', { stance: 'sign', body: 'Agreed, at the small default size.', evidence: [] });
  assert.equal(twoSeats.status, 'majority');
  assert.deepEqual(twoSeats.majority.signing, ['athena', 'stella']);
  assert.throws(() => store.escalatePacket(athena, CREW_TABLE_ROOM_ID, 'pkt-keeper'), /missing field "attempts"/);
  store.appendPacketAttempt(athena, CREW_TABLE_ROOM_ID, 'pkt-keeper', { what: 'Put the pool objection to the test on paper; the small size fits.' });
  assert.throws(() => store.escalatePacket(athena, CREW_TABLE_ROOM_ID, 'pkt-keeper'), /missing field "riskOfActing"/);
  store.setPacketFields(athena, CREW_TABLE_ROOM_ID, 'pkt-keeper', { riskOfActing: 'A refused creation costs one dispatch; nothing live is touched.' });
  assert.throws(() => store.escalatePacket(athena, CREW_TABLE_ROOM_ID, 'pkt-keeper'), /missing field "riskOfWaiting"/);
  store.setPacketFields(athena, CREW_TABLE_ROOM_ID, 'pkt-keeper', { riskOfWaiting: 'The Lounge stays offline behind an account rule.', rulingNeeded: 'Rule: deploy on Account 1 now, or hold for Node 3.' });
  const escalated = store.escalatePacket(athena, CREW_TABLE_ROOM_ID, 'pkt-keeper');
  assert.equal(escalated.status, 'escalated');
  // Positions are closed once a packet is with MT; the record stands as written.
  assert.throws(() => store.appendPacketPosition(stella, CREW_TABLE_ROOM_ID, 'pkt-keeper', { stance: 'hold', body: 'late' }), /closed/);
  const ruled = store.recordPacketRuling(owner, CREW_TABLE_ROOM_ID, 'pkt-keeper', { text: 'Deploy on Account 1 at small size.', messageId: 'msg-mt-ruling' });
  assert.equal(ruled.status, 'ruled');
  assert.equal(ruled.ruling.recordedBy, 'mt');
  assert.ok(ruled.closedAt);
});

test('packets ride the room routes, membership-gated, with the gate enforced over HTTP', async (t) => {
  const base = await hostWithCrewRoom(t, await fixture(t));
  const packetsPath = `/api/hearmeout/rooms/${CREW_TABLE_ROOM_ID}/packets`;
  const created = await post(base, packetsPath, asHermes(), { packetId: 'pkt-http', issue: 'Which node carries the keeper?', scope: 'lounge-keeper' });
  assert.equal(created.status, 201, await created.clone().text());
  assert.equal((await created.json()).packet.openedBy, 'hermes');
  const refused = await post(base, packetsPath, asHermes(), { packetId: 'pkt-http', action: 'escalate' });
  assert.equal(refused.status, 400);
  assert.match((await refused.json()).message, /missing field "positions"/);
  const read = await get(base, `${packetsPath}/pkt-http`, asStella());
  assert.equal(read.status, 200);
  assert.equal((await read.json()).packet.packetId, 'pkt-http');
  assert.equal((await get(base, `${packetsPath}/pkt-http`, asOutsider())).status, 403);
  assert.equal((await get(base, `${packetsPath}/pkt-missing`, asStella())).status, 404);
});

test('read receipts are separate per-seat records with a waiting state', async (t) => {
  const base = await hostWithCrewRoom(t, await fixture(t));
  const receiptsPath = `${chatPath}/receipts`;
  const initial = (await (await get(base, receiptsPath, asAthena())).json()).receipts;
  assert.equal(initial.length, 4);
  assert.deepEqual(initial.map((receipt) => receipt.userId).sort(), ['mt-owner', 'service:athena', 'service:hermes', 'service:stella']);
  assert.ok(initial.every((receipt) => receipt.state === 'waiting'));
  assert.deepEqual(initial.map((receipt) => receipt.seat).sort(), ['athena', 'hermes', 'mt', 'stella']);

  await post(base, chatPath, asAthena(), { id: 'msg-r1', text: 'First table message.' });
  const afterPost = (await (await get(base, receiptsPath, asStella())).json()).receipts;
  const byUser = Object.fromEntries(afterPost.map((receipt) => [receipt.userId, receipt]));
  assert.equal(byUser['service:athena'].state, 'read');
  assert.equal(byUser['service:athena'].lastReadMessageId, 'msg-r1');
  assert.equal(byUser['service:stella'].state, 'waiting');
  assert.equal(byUser['service:hermes'].state, 'waiting');
  assert.equal(byUser['mt-owner'].state, 'waiting');

  // Stella reads the room; only her own record moves.
  await get(base, chatPath, asStella());
  const afterRead = (await (await get(base, receiptsPath, asAthena())).json()).receipts;
  const byUser2 = Object.fromEntries(afterRead.map((receipt) => [receipt.userId, receipt]));
  assert.equal(byUser2['service:stella'].state, 'read');
  assert.equal(byUser2['service:stella'].lastReadMessageId, 'msg-r1');
  assert.equal(byUser2['service:hermes'].state, 'waiting');

  // A new message puts every other seat back to waiting; the poster is read.
  await post(base, chatPath, asHermes(), { id: 'msg-r2', text: 'Second table message.' });
  const afterSecond = (await (await get(base, receiptsPath, asAthena())).json()).receipts;
  const byUser3 = Object.fromEntries(afterSecond.map((receipt) => [receipt.userId, receipt]));
  assert.equal(byUser3['service:hermes'].state, 'read');
  assert.equal(byUser3['service:hermes'].lastReadMessageId, 'msg-r2');
  assert.equal(byUser3['service:athena'].state, 'waiting');
  assert.equal(byUser3['service:athena'].lastReadMessageId, 'msg-r1');
  assert.equal(byUser3['service:stella'].state, 'waiting');
});

test('provisioning route admits the crew seats beside the admin, and refuses everyone else', async (t) => {
  const path = await fixture(t);
  const auth = await stubSpmt();
  const host = createHearMeOutWebServer({ spmtOrigin: 'http://127.0.0.1:' + auth.address().port, databasePath: path, port: 0, crewTable: { tenantId: 'crew', ownerUserId: 'mt-owner', ownerDisplayName: 'MT' } });
  await host.listen();
  t.after(async () => { await host.close(); await new Promise((resolve) => auth.close(resolve)); });
  const base = 'http://127.0.0.1:' + host.server.address().port;
  const provisionPath = '/api/hearmeout/crew-table/provision';
  // Each crew seat can call the route the table exists for. The ensure runs
  // under the configured owner principal, so the room is MT's no matter
  // which seat calls — and it stays exactly one room across every call.
  for (const asSeat of [asAthena, asStella, asHermes]) {
    const response = await post(base, provisionPath, asSeat(), {});
    assert.equal(response.status, 200, await response.clone().text());
    const room = (await response.json()).room;
    assert.equal(room.roomId, CREW_TABLE_ROOM_ID);
    assert.equal(room.ownerUserId, 'mt-owner');
  }
  // The admin road is unchanged.
  assert.equal((await post(base, provisionPath, asOwner(), {})).status, 200);
  // A signed-in non-member, a non-seat service identity, and an unknown
  // token are all still refused before any provisioning happens.
  assert.equal((await post(base, provisionPath, asOutsider(), {})).status, 403);
  assert.equal((await post(base, provisionPath, bearer('streamweaver-token'), {})).status, 403);
  assert.equal((await post(base, provisionPath, bearer('bogus-token'), {})).status, 401);
});
