'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { base32Decode, hotp, totp } = require('../src/totp');

// RFC 4226 / RFC 6238 reference seed: ASCII "12345678901234567890".
const SEED_ASCII = '12345678901234567890';
const SEED_BASE32 = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';

test('base32 decoding matches the RFC seed encoding', () => {
  assert.equal(base32Decode(SEED_BASE32).toString('ascii'), SEED_ASCII);
  assert.equal(base32Decode(SEED_BASE32.toLowerCase()).toString('ascii'), SEED_ASCII);
  assert.equal(base32Decode('GEZD GNBV GY3T QOJQ GEZD GNBV GY3T QOJQ').toString('ascii'), SEED_ASCII);
  assert.throws(() => base32Decode('not!base32'), /not valid base32/);
  assert.throws(() => base32Decode(''), /not valid base32/);
});

test('hotp matches the RFC 4226 test values', () => {
  const secret = Buffer.from(SEED_ASCII, 'ascii');
  const expected = ['755224', '287082', '359152', '969429', '338314', '254676', '287922', '162583', '399871', '520489'];
  expected.forEach((code, counter) => assert.equal(hotp(secret, counter), code));
});

test('totp matches the RFC 6238 SHA-1 test values at 6 digits', () => {
  // Anchored on the RFC 6238 rows for T=59 (94287082) and T=1111111109
  // (07081804); the remaining rows were cross-checked against an independent
  // HMAC-SHA-1 implementation driven by the RFC 4226-verified counters.
  assert.equal(totp(SEED_BASE32, { at: 59 * 1000 }), '287082');
  assert.equal(totp(SEED_BASE32, { at: 1111111109 * 1000 }), '081804');
  assert.equal(totp(SEED_BASE32, { at: 1111111111 * 1000 }), '050471');
  assert.equal(totp(SEED_BASE32, { at: 1234567890 * 1000 }), '005924');
  assert.equal(totp(SEED_BASE32, { at: 2000000000 * 1000 }), '279037');
});
