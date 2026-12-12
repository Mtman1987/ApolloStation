'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { loginConfigFromEnv, performRestreamLogin } = require('../src/restream-login');

const config = { email: 'lounge@example.com', password: 'correct horse battery staple', totpSecret: null };

// Scripted form: `fields` is the set of currently visible field kinds;
// onSubmit advances the script. fillField records what was typed.
function fakeForm(script) {
  const state = { fields: new Set(script[0] || []), filled: {}, clicks: 0, step: 0 };
  const interactions = {
    hasField: async (_page, kind) => state.fields.has(kind),
    fillField: async (_page, kind, value) => {
      if (!state.fields.has(kind)) return false;
      state.filled[kind] = value;
      return true;
    },
  };
  const clickSubmit = async () => {
    state.clicks++;
    state.step++;
    state.fields = new Set(script[state.step] || []);
    return 'Log in';
  };
  const page = { goto: async () => {}, url: () => 'https://app.restream.io/login' };
  return { state, interactions, clickSubmit, page };
}

test('login configuration requires both vaulted secrets and trims only the email', () => {
  assert.equal(loginConfigFromEnv({}), null);
  assert.equal(loginConfigFromEnv({ RESTREAM_EMAIL: 'a@b.c' }), null);
  assert.equal(loginConfigFromEnv({ RESTREAM_PASSWORD: 'x' }), null);
  assert.deepEqual(
    loginConfigFromEnv({ RESTREAM_EMAIL: '  a@b.c ', RESTREAM_PASSWORD: ' keep my spaces ' }),
    { email: 'a@b.c', password: ' keep my spaces ', totpSecret: null },
  );
  assert.equal(
    loginConfigFromEnv({ RESTREAM_EMAIL: 'a@b.c', RESTREAM_PASSWORD: 'x', RESTREAM_TOTP_SECRET: ' JBSWY3DPEHPK3PXP ' }).totpSecret,
    'JBSWY3DPEHPK3PXP',
  );
});

test('single-step form: fills email and password, submits once', async () => {
  const form = fakeForm([['email', 'password'], []]);
  const result = await performRestreamLogin(form.page, config, {
    clickSubmit: form.clickSubmit, interactions: form.interactions, waitMs: 0,
  });
  assert.equal(result.ok, true);
  assert.equal(form.state.filled.email, config.email);
  assert.equal(form.state.filled.password, config.password);
  assert.equal(form.state.clicks, 1);
});

test('two-step form: email first, password on the next step', async () => {
  const form = fakeForm([['email'], ['password'], []]);
  const result = await performRestreamLogin(form.page, config, {
    clickSubmit: form.clickSubmit, interactions: form.interactions, waitMs: 0,
  });
  assert.equal(result.ok, true);
  assert.equal(form.state.filled.email, config.email);
  assert.equal(form.state.filled.password, config.password);
  assert.equal(form.state.clicks, 2);
});

test('authenticator challenge is answered from the vaulted TOTP secret', async () => {
  const form = fakeForm([['email', 'password'], ['code'], []]);
  const result = await performRestreamLogin(form.page, { ...config, totpSecret: 'JBSWY3DPEHPK3PXP' }, {
    clickSubmit: form.clickSubmit, interactions: form.interactions, waitMs: 0,
    totpCode: secret => { assert.equal(secret, 'JBSWY3DPEHPK3PXP'); return '123456'; },
  });
  assert.equal(result.ok, true);
  assert.equal(form.state.filled.code, '123456');
});

test('a verification code without a TOTP secret stops for a human', async () => {
  const form = fakeForm([['email', 'password'], ['code']]);
  await assert.rejects(
    performRestreamLogin(form.page, config, {
      clickSubmit: form.clickSubmit, interactions: form.interactions, waitMs: 0,
    }),
    /human sign-in required/,
  );
});

test('an unrecognized page raises a bounded error and never echoes credentials', async () => {
  const form = fakeForm([[]]);
  const error = await performRestreamLogin(form.page, config, {
    clickSubmit: form.clickSubmit, interactions: form.interactions, waitMs: 0,
  }).catch(e => e);
  assert.match(error.message, /not recognized/);
  assert.equal(error.message.includes(config.password), false);
  assert.equal(error.message.includes(config.email), false);
});
