'use strict';

// Automated Restream sign-in for the Lounge broadcast controller.
//
// Owner design (MT, 2026-11-25): the controller's browser profile is
// ephemeral on Hostless, so re-login is automated instead of manual.
// Credentials live in the platform vault and reach this process only as the
// RESTREAM_EMAIL / RESTREAM_PASSWORD / RESTREAM_TOTP_SECRET environment
// secrets. They are never logged, never returned, and never written anywhere.
// The routine runs only when the controller has already classified the page
// as login_required — it is reason-agnostic (redeploy wipe, session expiry,
// or a Restream-side logout all look the same) and it does nothing at all
// when the session is still signed in.
//
// Authenticator-app (TOTP) challenges are answered from the vaulted secret.
// Email/SMS verification codes are deliberately NOT handled: that airgap
// stays human, by the owner's decision. If Restream demands one, this
// routine stops and reports it; a person completes the sign-in.

const { totp } = require('./totp');

const LOGIN_URL = 'https://app.restream.io/login';

const FIELD_SELECTORS = {
  email: ['input[type="email"]', 'input[name="email"]', 'input[autocomplete="username"]'],
  password: ['input[type="password"]', 'input[autocomplete="current-password"]'],
  code: ['input[autocomplete="one-time-code"]', 'input[name*="otp" i]', 'input[name*="totp" i]', 'input[inputmode="numeric"]'],
};

const SUBMIT_LABELS = [/^log in$/i, /^sign in$/i, /^continue$/i, /^verify$/i, /^submit$/i];

// In-page operations. They run inside a frame via evaluate and are kept as
// named top-level functions so tests can dispatch on the operation name.
// Visibility uses the same test as the controller's button recognition.
function findAndFillField({ selectors, value }) {
  const visible = el => {
    const style = getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0 && !el.disabled;
  };
  for (const selector of selectors) {
    for (const input of Array.from(document.querySelectorAll(selector))) {
      if (!visible(input)) continue;
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
      if (setter) setter.call(input, value); else input.value = value;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    }
  }
  return false;
}

function hasVisibleField({ selectors }) {
  const visible = el => {
    const style = getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0 && !el.disabled;
  };
  for (const selector of selectors) {
    for (const input of Array.from(document.querySelectorAll(selector))) {
      if (visible(input)) return true;
    }
  }
  return false;
}

async function acrossFrames(page, operation, arg) {
  for (const frame of page.frames()) {
    const result = await frame.evaluate(operation, arg).catch(() => false);
    if (result) return result;
  }
  return false;
}

function defaultInteractions() {
  return {
    fillField: (page, kind, value) => acrossFrames(page, findAndFillField, { selectors: FIELD_SELECTORS[kind], value }),
    hasField: (page, kind) => acrossFrames(page, hasVisibleField, { selectors: FIELD_SELECTORS[kind] }),
  };
}

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

// Reads the vaulted login configuration. Returns null when the email or
// password secret is absent; the TOTP secret is optional. Values are used
// verbatim (passwords may contain meaningful spaces) except the email and
// TOTP secret, which are trimmed of surrounding whitespace.
function loginConfigFromEnv(env = process.env) {
  const email = String(env.RESTREAM_EMAIL || '').trim();
  const password = String(env.RESTREAM_PASSWORD || '');
  if (!email || !password) return null;
  const totpSecret = String(env.RESTREAM_TOTP_SECRET || '').trim() || null;
  return { email, password, totpSecret };
}

// Drives the sign-in form on an already-open Restream page. `clickSubmit`
// is supplied by the controller (its exactly-one-recognized-button click),
// so this routine can only ever press a known Log in / Sign in / Continue /
// Verify / Submit control. Resolves with a bounded step summary; throws a
// bounded, credential-free error when the form is not recognized or a
// human-only verification step intervenes.
async function performRestreamLogin(page, config, { clickSubmit, interactions = defaultInteractions(), waitMs = 2500, totpCode = totp, retried = false } = {}) {
  if (!config?.email || !config?.password) throw new Error('Restream login credentials are not configured');
  if (typeof clickSubmit !== 'function') throw new Error('Restream login requires the controller click action');

  let steps = 0;
  let filledAny = false;
  // Restream may split sign-in into email -> password steps; handle up to
  // three form steps, filling whichever credential fields are visible.
  for (let step = 0; step < 3; step++) {
    let filledThisStep = false;
    if (await interactions.hasField(page, 'email')) {
      filledThisStep = await interactions.fillField(page, 'email', config.email) || filledThisStep;
    }
    if (await interactions.hasField(page, 'password')) {
      filledThisStep = await interactions.fillField(page, 'password', config.password) || filledThisStep;
    }
    if (!filledThisStep) break;
    filledAny = true;
    steps++;
    await clickSubmit(SUBMIT_LABELS);
    await delay(waitMs);
    if (!(await interactions.hasField(page, 'password')) && !(await interactions.hasField(page, 'email'))) break;
  }
  if (!filledAny) {
    // The classified login page may be a landing view; try the canonical
    // sign-in URL once before giving up.
    if (retried) throw new Error('Restream sign-in form was not recognized');
    await page.goto(LOGIN_URL, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
    await delay(waitMs);
    if (await interactions.hasField(page, 'email') || await interactions.hasField(page, 'password')) {
      return performRestreamLogin(page, config, { clickSubmit, interactions, waitMs, totpCode, retried: true });
    }
    throw new Error('Restream sign-in form was not recognized');
  }

  if (await interactions.hasField(page, 'code')) {
    if (!config.totpSecret) {
      throw new Error('Restream requested a verification code and no authenticator secret is configured; human sign-in required');
    }
    const filled = await interactions.fillField(page, 'code', totpCode(config.totpSecret));
    if (!filled) throw new Error('Restream verification code field was not recognized');
    steps++;
    await clickSubmit(SUBMIT_LABELS);
    await delay(waitMs);
  }
  return { ok: true, steps };
}

module.exports = {
  LOGIN_URL,
  FIELD_SELECTORS,
  SUBMIT_LABELS,
  findAndFillField,
  hasVisibleField,
  loginConfigFromEnv,
  performRestreamLogin,
};
