import assert from "node:assert/strict";
import test from "node:test";
import { createHearMeOutWorkerTokenProvider } from "../apps/hearmeout/dist/execution-worker.js";

// Fix Batch 1, item 2 (Slice 21 / HMO-1): the HearMeOut worker's token
// provider ignored the SDK's force-refresh. After every Node 1 restart its
// cached service session was dead, the SDK retried with forceRefresh set
// (packages/sdk: a 401/403 re-sends with send(true)), and the provider
// handed back the same dead token until its stated expiry — up to 15
// minutes wedged per restart (Slice 18). Chat Gateway's provider honors
// the argument; this pins HearMeOut to the same behavior.

function fakeAuthServer() {
  let issued = 0;
  const fetchImpl = async () => {
    issued += 1;
    return {
      ok: true,
      status: 200,
      json: async () => ({
        accessToken: `token-${issued}`,
        accessExpiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
      }),
    };
  };
  return { fetchImpl, issuedCount: () => issued };
}

test("cached token is reused while fresh, without a new exchange", async () => {
  const server = fakeAuthServer();
  const provider = createHearMeOutWorkerTokenProvider({ spmtOrigin: "http://127.0.0.1:3000", credential: "test-credential", fetchImpl: server.fetchImpl });
  assert.equal(await provider(), "token-1");
  assert.equal(await provider(), "token-1");
  assert.equal(server.issuedCount(), 1);
});

test("forceRefresh bypasses the cache and exchanges a new token", async () => {
  const server = fakeAuthServer();
  const provider = createHearMeOutWorkerTokenProvider({ spmtOrigin: "http://127.0.0.1:3000", credential: "test-credential", fetchImpl: server.fetchImpl });
  assert.equal(await provider(), "token-1");
  // The SDK's post-403 retry: send(true) -> getAccessToken(true).
  assert.equal(await provider(true), "token-2");
  assert.equal(server.issuedCount(), 2);
  // And the refreshed token is the one cached afterwards.
  assert.equal(await provider(), "token-2");
  assert.equal(server.issuedCount(), 2);
});
