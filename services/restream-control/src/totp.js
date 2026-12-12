'use strict';

// Minimal RFC 4226 (HOTP) / RFC 6238 (TOTP) implementation for the Restream
// login routine. Authenticator-app two-factor secrets are base32; the code is
// the standard 6-digit, 30-second SHA-1 TOTP every authenticator app computes.
// Only node:crypto is used. The secret is never logged or returned.

const { createHmac } = require('node:crypto');

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32Decode(value) {
  const text = String(value || '').toUpperCase().replace(/[\s=-]+/g, '');
  if (!text || /[^A-Z2-7]/.test(text)) throw new Error('TOTP secret is not valid base32');
  let bits = 0;
  let bitCount = 0;
  const bytes = [];
  for (const char of text) {
    bits = (bits << 5) | BASE32_ALPHABET.indexOf(char);
    bitCount += 5;
    if (bitCount >= 8) {
      bytes.push((bits >>> (bitCount - 8)) & 0xff);
      bitCount -= 8;
    }
  }
  return Buffer.from(bytes);
}

function hotp(secretBuffer, counter, digits = 6) {
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(counter));
  const digest = createHmac('sha1', secretBuffer).update(message).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const binary = ((digest[offset] & 0x7f) << 24) | ((digest[offset + 1] & 0xff) << 16)
    | ((digest[offset + 2] & 0xff) << 8) | (digest[offset + 3] & 0xff);
  return String(binary % (10 ** digits)).padStart(digits, '0');
}

function totp(base32Secret, { at = Date.now(), periodSeconds = 30, digits = 6 } = {}) {
  const counter = Math.floor(at / 1000 / periodSeconds);
  return hotp(base32Decode(base32Secret), counter, digits);
}

module.exports = { base32Decode, hotp, totp };
