import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuthDeniedError } from "../packages/auth-core/dist/index.js";
import { createSpmtService } from "../apps/spmt-service/dist/index.js";

// The crew seats' SPMT wiring: createSpmtService reconciles one service
// identity per seat (athena, stella, hermes) from the seat credentials,
// each pinned to the spacemountainlive tenant by allow-list — the one
// deliberate departure from the worker identities, which range over any
// tenant. No credential configured means no identity exists.

const credentials = {
  athena: "athena-crew-seat-credential-0123456789",
  stella: "stella-crew-seat-credential-0123456789",
  hermes: "hermes-crew-seat-credential-0123456789",
};

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "spmt-crew-seats-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "spmt.sqlite");
}

async function startService(t, path, options = {}) {
  const service = createSpmtService({
    databasePath: path,
    webhookKey: Buffer.alloc(32, 8),
    host: "127.0.0.1",
    port: 0,
    ...options,
  });
  await service.listen();
  // The service's close is not idempotent (a second call never settles),
  // so every service built here is closed through this guard exactly once.
  let closed = false;
  const close = async () => { if (closed) return; closed = true; await service.close().catch(() => {}); };
  t.after(close);
  return { service, close };
}

test("seat credentials reconcile one allow-listed identity per seat, pinned to the owner tenant", async (t) => {
  const { service } = await startService(t, fixture(t), {
    athenaWorkerCredential: credentials.athena,
    stellaWorkerCredential: credentials.stella,
    hermesWorkerCredential: credentials.hermes,
  });
  for (const seat of ["athena", "stella", "hermes"]) {
    const issued = service.auth.issueServiceAccess(seat, credentials[seat]);
    assert.ok(issued.accessToken);
    const principal = service.auth.authenticateAccessToken(issued.accessToken);
    assert.equal(principal.actorType, "service");
    assert.equal(principal.actorId, seat);
    assert.equal(principal.tenantMode, "allow-list");
    assert.deepEqual(principal.tenantIds, ["spacemountainlive"]);
    assert.deepEqual(principal.scopes, ["identity:read"]);
    // The seat's token authorizes inside its one tenant and nowhere else.
    assert.equal(service.auth.authorize(issued.accessToken, "identity:read", "spacemountainlive").actorId, seat);
    assert.throws(() => service.auth.authorize(issued.accessToken, "identity:read", "someone-elses-tenant"), AuthDeniedError);
    // One seat's credential never issues another seat's access.
    const other = seat === "athena" ? "stella" : "athena";
    assert.throws(() => service.auth.issueServiceAccess(other, credentials[seat]), AuthDeniedError);
    assert.throws(() => service.auth.issueServiceAccess(seat, "not-the-seat-credential-0000000000"), AuthDeniedError);
  }
});

test("reconciling the seats again on the same database preserves live seat access", async (t) => {
  const path = fixture(t);
  const options = {
    athenaWorkerCredential: credentials.athena,
    stellaWorkerCredential: credentials.stella,
    hermesWorkerCredential: credentials.hermes,
  };
  const first = await startService(t, path, options);
  const issued = first.service.auth.issueServiceAccess("athena", credentials.athena);
  await first.close();
  const second = await startService(t, path, options);
  const principal = second.service.auth.authenticateAccessToken(issued.accessToken);
  assert.equal(principal?.actorId, "athena");
  assert.deepEqual(principal?.tenantIds, ["spacemountainlive"]);
});

test("without a seat credential the seat identity does not exist", async (t) => {
  const { service } = await startService(t, fixture(t), {});
  for (const seat of ["athena", "stella", "hermes"]) {
    assert.throws(() => service.auth.issueServiceAccess(seat, credentials[seat]), AuthDeniedError);
  }
});
