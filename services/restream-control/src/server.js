'use strict';

const express = require('express');
const { createServer: createHttpServer } = require('node:http');
const { createServer: createHttpsServer } = require('node:https');
const { timingSafeEqual } = require('node:crypto');
const { mkdir, open, readFile, stat, unlink, writeFile } = require('node:fs/promises');
const { isAbsolute, join } = require('node:path');
const { chromium } = require('playwright');
const { createRestreamControl } = require('./restream-control');
const { loginConfigFromEnv } = require('./restream-login');

function secretsMatch(actual, expected) {
  const left = Buffer.from(String(actual || ''));
  const right = Buffer.from(String(expected || ''));
  return left.length === right.length && timingSafeEqual(left, right);
}

function sanitizeOptimization(value) {
  if (!value || typeof value !== 'object') return null;
  const cleanup = value.idleMediaCleanup && typeof value.idleMediaCleanup === 'object' ? value.idleMediaCleanup : {};
  const count = key => {
    const n = Number(cleanup[key]);
    return Number.isFinite(n) ? Math.max(0, Math.min(64, Math.trunc(n))) : 0;
  };
  return {
    applied: value.applied === true,
    at: typeof value.at === 'string' ? value.at.slice(0, 32) : null,
    observerActive: cleanup.observerActive === true,
    cameraDisabled: cleanup.cameraDisabled === true,
    microphoneMuted: cleanup.microphoneMuted === true,
    fakeTracksStopped: count('fakeTracksStopped'),
    greyCanvasesStopped: count('greyCanvasesStopped'),
    detachedEndedAudioSenders: count('detachedEndedAudioSenders'),
    localAudioReceiversDisabled: count('localAudioReceiversDisabled'),
    suspendedAudioContexts: count('suspendedAudioContexts'),
    activeOutgoingAudio: count('activeOutgoingAudio'),
    outgoingLiveVideoTracks: count('outgoingLiveVideoTracks'),
  };
}

function createRestreamService({ control, credential, automationEnabled = false }) {
  if (typeof credential !== 'string' || credential.length < 32) {
    throw new Error('RESTREAM_CONTROL_CREDENTIAL must contain at least 32 characters');
  }
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '2kb', strict: true }));
  app.get('/healthz', (_req, res) => res.json({ ok: true, service: 'restream-control' }));

  app.use('/restream', (req, res, next) => {
    const header = String(req.get('authorization') || '');
    const supplied = header.startsWith('Bearer ') ? header.slice(7) : '';
    if (!secretsMatch(supplied, credential)) return res.status(401).json({ error: 'Unauthorized' });
    return next();
  });

  app.get('/restream/status', async (_req, res) => {
    // Monitor mode must never launch the browser: status polling alone
    // wedged Node 2 (provisioning/Chromium on 0.5 vCPU, 2026-12-17).
    if (!automationEnabled) {
      return res.json({ configured: true, automationEnabled: false, state: 'unknown', recognized: { start: [], stop: [] }, error: null });
    }
    try {
      const result = await control.status();
      return res.json({
        configured: result.configured === true,
        automationEnabled: automationEnabled === true,
        state: ['offline', 'live', 'login_required', 'prestudio', 'unknown', 'ambiguous', 'error'].includes(result.state) ? result.state : 'unknown',
        recognized: {
          start: Array.isArray(result.recognized?.start) ? result.recognized.start.slice(0, 4) : [],
          stop: Array.isArray(result.recognized?.stop) ? result.recognized.stop.slice(0, 4) : [],
        },
        // Bounded counts only: proof the live hold detached its idle
        // media, with no page content, labels, or profile data.
        optimization: sanitizeOptimization(result.optimization),
        error: result.error ? 'Restream browser status is unavailable' : null,
      });
    } catch {
      return res.status(502).json({ error: 'Restream status unavailable' });
    }
  });

  app.post('/restream/login', async (_req, res) => {
    if (!automationEnabled) return res.status(423).json({ ok: false, error: 'Restream automation is disabled' });
    if (typeof control.login !== 'function') return res.status(409).json({ ok: false, error: 'Restream login is not configured' });
    try {
      const result = await control.login();
      if (result?.ok !== true || result?.after?.state === 'login_required') {
        return res.status(409).json({ ok: false, error: 'Restream sign-in is still required' });
      }
      return res.json({ ok: true, action: result.action || 'login', state: result.after.state });
    } catch {
      return res.status(409).json({ ok: false, error: 'Restream login failed; inspect authenticated status' });
    }
  });

  app.post('/restream/start', async (_req, res) => {
    if (!automationEnabled) return res.status(423).json({ ok: false, error: 'Restream automation is disabled' });
    try {
      const result = await control.controlledStart();
      if (result?.ok !== true || result?.after?.state !== 'live') return res.status(409).json({ ok: false, error: 'Restream did not verify live state' });
      return res.json({ ok: true, action: 'controlled-start', state: 'live' });
    } catch {
      return res.status(409).json({ ok: false, error: 'Restream start failed; inspect authenticated status' });
    }
  });

  app.post('/restream/reset', async (req, res) => {
    if (!automationEnabled) return res.status(423).json({ ok: false, error: 'Restream automation is disabled' });
    const holdMs = req.body?.holdMs === undefined ? 15000 : Number(req.body.holdMs);
    if (!Number.isInteger(holdMs) || holdMs < 5000 || holdMs > 30000) {
      return res.status(400).json({ ok: false, error: 'holdMs must be an integer from 5000 to 30000' });
    }
    try {
      const result = await control.controlledReset({ holdMs });
      if (result?.ok !== true || result?.after?.state !== 'live') return res.status(409).json({ ok: false, error: 'Restream reset did not verify live state' });
      return res.json({ ok: true, action: 'controlled-reset', state: 'live' });
    } catch {
      return res.status(409).json({ ok: false, error: 'Restream reset failed; inspect authenticated status' });
    }
  });

  app.use((error, _req, res, _next) => {
    if (error?.type === 'entity.too.large') return res.status(413).json({ error: 'Request body too large' });
    return res.status(400).json({ error: 'Invalid request' });
  });
  return app;
}

async function acquireProfileLock(profileDir, { createMarker = false } = {}) {
  await mkdir(profileDir, { recursive: true, mode: 0o700 });
  const marker = process.env.RESTREAM_PROFILE_VOLUME_MARKER || join(profileDir, '.restream-profile-volume');
  try {
    await stat(marker);
  } catch {
    // Ephemeral mode is an explicit owner-directed opt-in for hosts without
    // durable storage (Hostless): the profile is expected to be wiped, and
    // the vaulted-credential login routine is the compensating control that
    // signs back in. It is never enabled implicitly.
    if (!createMarker) throw new Error('Persistent Restream profile volume marker is missing; refusing ephemeral storage');
    await writeFile(marker, 'ephemeral-profile: vaulted re-login configured\n', { mode: 0o600 });
  }
  const lockPath = join(profileDir, '.restream-control.lock');
  const handle = await open(lockPath, 'wx', 0o600).catch(error => {
    if (error?.code === 'EEXIST') throw new Error('Restream profile is already owned by another controller');
    throw error;
  });
  await handle.writeFile(JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
  await handle.sync();
  return async () => {
    await handle.close().catch(() => {});
    const lock = await readFile(lockPath, 'utf8').catch(() => '');
    if (lock.includes('"pid":' + process.pid)) await unlink(lockPath).catch(() => {});
  };
}

function isLoopbackHost(host) {
  return host === '127.0.0.1' || host === 'localhost' || host === '::1';
}

async function start() {
  const credential = String(process.env.RESTREAM_CONTROL_CREDENTIAL || '');
  if (credential.length < 32) throw new Error('RESTREAM_CONTROL_CREDENTIAL must be at least 32 characters');
  const profileDir = String(process.env.RESTREAM_PROFILE_DIR || '');
  if (!isAbsolute(profileDir)) throw new Error('RESTREAM_PROFILE_DIR must be an absolute mounted-volume path');
  const login = loginConfigFromEnv(process.env);
  const ephemeralProfile = process.env.RESTREAM_PROFILE_EPHEMERAL === '1';
  if (ephemeralProfile && !login) {
    throw new Error('RESTREAM_PROFILE_EPHEMERAL requires the vaulted Restream login secrets (RESTREAM_EMAIL/RESTREAM_PASSWORD)');
  }
  const host = process.env.HOST || '0.0.0.0';
  const certFile = String(process.env.RESTREAM_TLS_CERT_FILE || '');
  const keyFile = String(process.env.RESTREAM_TLS_KEY_FILE || '');
  let tls = null;
  if (certFile || keyFile) {
    if (!isAbsolute(certFile) || !isAbsolute(keyFile)) throw new Error('RESTREAM_TLS_CERT_FILE and RESTREAM_TLS_KEY_FILE must be absolute mounted secret paths');
    tls = { cert: await require('node:fs/promises').readFile(certFile), key: await require('node:fs/promises').readFile(keyFile) };
  } else if (!isLoopbackHost(host)) {
    // Plain HTTP is acceptable only on a loopback bind (the Hostless Node 2
    // composition, where every caller is a sibling process on the same
    // node). Any other bind keeps the original private-HTTPS requirement.
    throw new Error('RESTREAM_TLS_CERT_FILE and RESTREAM_TLS_KEY_FILE are required when HOST is not a loopback address');
  }
  const releaseLock = await acquireProfileLock(profileDir, { createMarker: ephemeralProfile });
  const control = createRestreamControl({
    chromiumPath: process.env.PLAYWRIGHT_EXECUTABLE_PATH || '/usr/bin/chromium',
    chromium,
    profileDir,
    login,
  });
  const app = createRestreamService({
    control, credential,
    automationEnabled: process.env.RESTREAM_AUTOMATION_ENABLED === 'true',
  });
  const server = tls ? createHttpsServer(tls, app) : createHttpServer(app);
  server.listen(Number(process.env.PORT || 3018), host);
  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    server.close();
    await control.close().catch(() => {});
    await releaseLock();
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
  server.on('error', async error => { await shutdown(); throw error; });
}

if (require.main === module) {
  start().catch(error => {
    process.stderr.write('[restream-control] startup failed: ' + (error?.message || 'unknown error') + '\n');
    process.exitCode = 1;
  });
}

module.exports = { createRestreamService, secretsMatch, acquireProfileLock, isLoopbackHost };
