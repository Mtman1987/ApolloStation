import test from "node:test";
import assert from "node:assert/strict";
import { readinessStatus } from "../tools/apollo-bulletin/readiness.mjs";

test("Hostless cron readiness requires a dedicated token and durable recent completion proof", () => {
  const now = 1_800_000_000_000;
  const required = { cronRequired: true, cronCredentialConfigured: true, lastCronSuccessAt: now - 20_000, now };
  assert.equal(readinessStatus(required).statusCode, 200);
  assert.equal(readinessStatus({ ...required, cronCredentialConfigured: false }).statusCode, 503);
  assert.equal(readinessStatus({ ...required, lastCronSuccessAt: null }).statusCode, 503);
  assert.equal(readinessStatus({ ...required, lastCronSuccessAt: now - 181_000 }).statusCode, 503);
  assert.equal(readinessStatus({ ...required, lastCronSuccessAt: now + 1 }).statusCode, 503);
});
