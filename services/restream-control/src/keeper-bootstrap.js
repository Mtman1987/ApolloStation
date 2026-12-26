'use strict';

// Node 3 entry point for the Lounge keeper.
//
// Started by the Node 3 block of scripts/hostless/start-node.mjs in place of
// server.js directly. It fetches the Restream login triple from SPMT's
// keeper-login endpoint (POST /v1/provider-grants/keeper-login), validates
// it through the login routine's own reader (loginConfigFromEnv in
// ./restream-login), and spawns server.js as a child process with the
// values in its environment — exactly the delivery contract in
// restream-login.js's header: credentials reach the keeper process only as
// RESTREAM_EMAIL / RESTREAM_PASSWORD / RESTREAM_TOTP_SECRET, never logged,
// never returned, never written.
//
// This is the first-run trigger: the first keeper start and every later
// start run this same path, so a re-filled card takes effect at the next
// keeper start and a Node 3 redeploy re-fetches on its way up. If SPMT
// cannot be reached, the bootstrap retries with backoff and exits without
// starting the keeper; the supervisor's restartOnExit brings it back. It
// never starts the keeper credential-less and keeps no cached copy.

const { spawn } = require('node:child_process');
const { join } = require('node:path');

const KEEPER_LOGIN_PATH = '/v1/provider-grants/keeper-login';
const SERVICE_TOKEN_PATH = '/v1/auth/service-token';
const SERVICE_ID = 'restream-control';
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

// SPMT's keeper-login route authorizes access tokens, not the raw service
// credential: the sealed credential (SPMT_KEEPER_SERVICE_TOKEN) is first
// exchanged at /v1/auth/service-token for a short-lived access token — the
// contract every other first-party service consumer follows — and that
// token is what the keeper-login call presents. (Before 2026-12-26 the
// bootstrap presented the credential itself and the route refused it:
// the two halves of the keeper build did not fit at this seam.)
async function exchangeServiceToken({ origin, serviceToken, fetchImpl = fetch, timeoutMs = 20000 } = {}) {
  const base = String(origin || '').replace(/\/+$/, '');
  if (!base) throw new Error('SPMT origin is not configured for the keeper login fetch');
  if (!serviceToken) throw new Error('SPMT keeper service token is not configured');
  let response;
  try {
    response = await fetchImpl(base + SERVICE_TOKEN_PATH, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ serviceId: SERVICE_ID, credential: serviceToken }),
      signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(timeoutMs) : undefined,
    });
  } catch {
    throw new Error('SPMT service-token exchange could not be completed');
  }
  if (!response.ok) throw new Error('SPMT service-token exchange answered ' + response.status);
  const body = await response.json().catch(() => null);
  if (!body || typeof body.accessToken !== 'string' || !body.accessToken) {
    throw new Error('SPMT service-token exchange response was not a usable token');
  }
  return body.accessToken;
}

// One bounded fetch of the login triple. Errors carry only the HTTP status
// or a shape verdict — never a response body, never a value.
async function fetchKeeperLogin({ origin, serviceToken, tenantId, email, fetchImpl = fetch, timeoutMs = 20000 } = {}) {
  const base = String(origin || '').replace(/\/+$/, '');
  if (!base) throw new Error('SPMT origin is not configured for the keeper login fetch');
  if (!serviceToken) throw new Error('SPMT keeper service token is not configured');
  if (!tenantId) throw new Error('SPMT tenant is not configured for the keeper login fetch');
  if (!email) throw new Error('Restream account email is not configured for the keeper login fetch');
  const accessToken = await exchangeServiceToken({ origin, serviceToken, fetchImpl, timeoutMs });
  let response;
  try {
    response = await fetchImpl(base + KEEPER_LOGIN_PATH, {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + accessToken,
        'x-spmt-tenant': tenantId,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ providerUserId: email }),
      signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(timeoutMs) : undefined,
    });
  } catch {
    throw new Error('SPMT keeper-login request could not be completed');
  }
  if (!response.ok) throw new Error('SPMT keeper-login answered ' + response.status);
  const body = await response.json().catch(() => null);
  if (!body || typeof body.email !== 'string' || typeof body.password !== 'string' || !body.password) {
    throw new Error('SPMT keeper-login response was not a usable login');
  }
  return {
    email: body.email,
    password: body.password,
    totpSecret: typeof body.totpSecret === 'string' && body.totpSecret ? body.totpSecret : null,
  };
}

// Maps a fetched login onto a child-process environment and proves it
// against the login routine's own reader before anything is spawned.
function envForKeeper(baseEnv, login, loginConfigFromEnv) {
  if (typeof loginConfigFromEnv !== 'function') throw new Error('keeper bootstrap requires loginConfigFromEnv');
  const env = { ...baseEnv, RESTREAM_EMAIL: login.email, RESTREAM_PASSWORD: login.password };
  if (login.totpSecret) env.RESTREAM_TOTP_SECRET = login.totpSecret;
  else delete env.RESTREAM_TOTP_SECRET;
  const config = loginConfigFromEnv(env);
  if (!config || config.email !== login.email || config.password !== login.password) {
    throw new Error('The fetched Restream login did not satisfy the login routine configuration');
  }
  return env;
}

async function startKeeper({
  env = process.env,
  fetchImpl = fetch,
  spawnImpl = spawn,
  loginConfigFromEnv,
  log = console,
  attempts = 5,
  backoffMs = 15000,
  serverPath = join(__dirname, 'server.js'),
} = {}) {
  const request = {
    origin: env.SPMT_ORIGIN,
    serviceToken: env.SPMT_KEEPER_SERVICE_TOKEN,
    tenantId: env.SPMT_TENANT_ID,
    email: String(env.RESTREAM_EMAIL || '').trim(),
    fetchImpl,
  };
  let login = null;
  let lastError = null;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      login = await fetchKeeperLogin(request);
      break;
    } catch (error) {
      lastError = error;
      log.warn?.('[keeper-bootstrap] login fetch attempt ' + attempt + ' of ' + attempts + ' failed: ' + (error?.message || 'unknown error'));
      if (attempt < attempts) await delay(backoffMs);
    }
  }
  if (!login) throw lastError || new Error('SPMT keeper-login could not be fetched');
  const childEnv = envForKeeper(env, login, loginConfigFromEnv);
  log.info?.('[keeper-bootstrap] Restream login fetched from SPMT; starting the keeper service.');
  const child = spawnImpl(process.execPath, [serverPath], { env: childEnv, stdio: 'inherit' });
  const forward = signal => { try { child.kill(signal); } catch {} };
  const onSigterm = () => forward('SIGTERM');
  const onSigint = () => forward('SIGINT');
  process.once('SIGTERM', onSigterm);
  process.once('SIGINT', onSigint);
  return await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => {
      process.removeListener('SIGTERM', onSigterm);
      process.removeListener('SIGINT', onSigint);
      resolve({ code: code ?? 0, signal: signal ?? null });
    });
  });
}

if (require.main === module) {
  const { loginConfigFromEnv } = require('./restream-login');
  startKeeper({ loginConfigFromEnv }).then(({ code }) => {
    process.exitCode = code;
  }).catch(error => {
    process.stderr.write('[keeper-bootstrap] startup failed: ' + (error?.message || 'unknown error') + '\n');
    process.exitCode = 1;
  });
}

module.exports = { KEEPER_LOGIN_PATH, SERVICE_TOKEN_PATH, SERVICE_ID, exchangeServiceToken, fetchKeeperLogin, envForKeeper, startKeeper };
