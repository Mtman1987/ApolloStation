import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const policy = JSON.parse(await readFile(new URL('../sandbox/sprites/network-policy.json', import.meta.url), 'utf8'));
const allowed = new Set(policy.rules.filter(r => r.action === 'allow').map(r => r.domain));

test('no dead Fly donor host is allow-listed', () => {
  for (const domain of allowed) assert.ok(!domain.endsWith('.fly.dev'), domain);
});

test('Apollo Hostless nodes are allow-listed for donor traffic', () => {
  assert.ok(allowed.has('apollo-node-1.hostless.app'));
  assert.ok(allowed.has('apollo-node-2.hostless.app'));
});

test('default deny stays last', () => {
  assert.deepEqual(policy.rules.at(-1), { domain: '*', action: 'deny' });
});
