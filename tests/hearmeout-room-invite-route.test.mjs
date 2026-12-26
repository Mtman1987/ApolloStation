import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { createHearMeOutWebServer } from '../apps/hearmeout/dist/web-server-v3.js';

// Donor H04 room invites: inviteToRoom existed in room-media-core with no
// production HTTP caller (only voice-queue admit and crew-table provisioning
// reached it). POST /api/hearmeout/rooms/:id/invite wires the existing core:
// owner/admin invites an identity-bound member into a private room, the
// invitee then joins without the password, non-managers are refused, and a
// repeated idempotency-key replays the same invitation.

function stubSpmt() {
  const users = {
    'session=owner': { actorId: 'owner-1', tenantIds: ['tenant-a'], scopes: [], displayName: 'Owner' },
    'session=guest': { actorId: 'guest-1', tenantIds: ['tenant-a'], scopes: [], displayName: 'Guest' },
    'session=outsider': { actorId: 'outsider-1', tenantIds: ['tenant-a'], scopes: [], displayName: 'Outsider' },
  };
  const server = createServer((request, response) => {
    response.setHeader('content-type', 'application/json');
    const found = users[request.headers.cookie ?? ''];
    if (!found) { response.writeHead(401); response.end('{}'); return; }
    response.end(JSON.stringify(found));
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

test('room invite route: owner invites, invitee joins private room without password, replay and refusal hold', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'hmo-invite-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const auth = await stubSpmt();
  const host = createHearMeOutWebServer({ spmtOrigin: 'http://127.0.0.1:' + auth.address().port, databasePath: join(dir, 'rooms.sqlite'), port: 0 });
  await host.listen();
  t.after(async () => { await host.close?.(); await new Promise((resolve) => auth.close(resolve)); });
  const base = 'http://127.0.0.1:' + host.server.address().port;
  const post = (path, cookie, body, extra = {}) => fetch(base + path, { method: 'POST', headers: { cookie, 'content-type': 'application/json', ...extra }, body: JSON.stringify(body) });

  const created = await post('/api/hearmeout/rooms', 'session=owner', { name: 'Invite Only', privacy: 'private', password: 'correct-horse' });
  assert.equal(created.status, 201, await created.clone().text());
  const roomId = (await created.json()).roomId;

  // Uninvited guest cannot join the private room without the password.
  assert.notEqual((await post(`/api/hearmeout/rooms/${roomId}/join`, 'session=guest', {})).status, 200);
  // Non-manager cannot invite.
  assert.notEqual((await post(`/api/hearmeout/rooms/${roomId}/invite`, 'session=outsider', { inviteeUserId: 'guest-1' })).status, 201);
  // Unauthenticated never reaches the route.
  assert.equal((await fetch(base + `/api/hearmeout/rooms/${roomId}/invite`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"inviteeUserId":"guest-1"}' })).status, 401);

  const invited = await post(`/api/hearmeout/rooms/${roomId}/invite`, 'session=owner', { inviteeUserId: 'guest-1' }, { 'idempotency-key': 'invite-guest-1' });
  assert.equal(invited.status, 201, await invited.clone().text());
  const invitation = await invited.json();
  assert.equal(invitation.inviteeUserId, 'guest-1');
  assert.equal(invitation.roomId, roomId);
  assert.ok(Date.parse(invitation.expiresAt) > Date.now());

  // Same idempotency-key replays the same invitation, no duplicate.
  const replay = await post(`/api/hearmeout/rooms/${roomId}/invite`, 'session=owner', { inviteeUserId: 'guest-1' }, { 'idempotency-key': 'invite-guest-1' });
  assert.equal(replay.status, 201);
  assert.equal((await replay.json()).invitationId, invitation.invitationId);

  // Invitee joins on the invitation alone, no password.
  const joined = await post(`/api/hearmeout/rooms/${roomId}/join`, 'session=guest', {});
  assert.equal(joined.status, 200, await joined.clone().text());
  assert.equal((await joined.json()).roomId, roomId);
});
