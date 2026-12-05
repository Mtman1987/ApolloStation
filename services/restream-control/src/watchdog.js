'use strict';

// Lounge broadcast watchdog.
//
// Mirrors the original Fly worker's keep-alive pattern (keepLoungeRunning in
// hearmeout-main/worker/src/server.js): run immediately, re-check every 15
// seconds on an unref'd timer, never overlap checks, and back off 30 seconds
// after a failure with a warning instead of crashing. The difference is the
// target: the original kept a local renderer alive; this watchdog keeps the
// Restream broadcast itself alive through the restream-control service —
//
//   state login_required -> POST /restream/login  (vaulted re-login)
//   state offline        -> POST /restream/start  (the auto Go Live click)
//   state live           -> nothing
//   anything else        -> wait for the next tick
//
// The watchdog is a plain HTTP client of the service's existing contract; it
// holds no browser and no Restream credentials of its own — only the
// service's dedicated bearer credential, which it never logs.

const DEFAULT_INTERVAL_MS = 15000;
const DEFAULT_BACKOFF_MS = 30000;

function createLoungeWatchdog({
  origin,
  credential,
  fetchImpl = fetch,
  log = console,
  now = Date.now,
  intervalMs = DEFAULT_INTERVAL_MS,
  backoffMs = DEFAULT_BACKOFF_MS,
} = {}) {
  const base = String(origin || '').replace(/\/+$/, '');
  if (!base) throw new Error('Lounge watchdog requires the restream-control origin');
  if (typeof credential !== 'string' || credential.length < 32) {
    throw new Error('Lounge watchdog requires the dedicated restream-control credential');
  }
  const headers = { authorization: 'Bearer ' + credential, 'content-type': 'application/json' };

  let checking = false;
  let retryAt = 0;
  let timer = null;

  async function request(path, method = 'GET') {
    const response = await fetchImpl(base + path, { method, headers, body: method === 'POST' ? '{}' : undefined });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error('restream-control ' + path + ' answered ' + response.status + (body?.error ? ': ' + body.error : ''));
    return body;
  }

  // One watchdog pass. Never throws: failures arm the backoff and log a
  // warning, exactly like the original worker's keep-alive loops.
  async function tick() {
    if (checking || now() < retryAt) return;
    checking = true;
    try {
      const status = await request('/restream/status');
      if (status.state === 'login_required') {
        log.info?.('[Lounge] Restream session needs sign-in; running the vaulted login routine.');
        await request('/restream/login', 'POST');
      } else if (status.state === 'offline') {
        log.info?.('[Lounge] Restream is offline; pressing Go Live.');
        await request('/restream/start', 'POST');
      }
      retryAt = 0;
    } catch (error) {
      retryAt = now() + backoffMs;
      log.warn?.('[Lounge] Broadcast check failed; retrying in 30s:', error?.message || String(error));
    } finally {
      checking = false;
    }
  }

  function start() {
    if (timer) return;
    void tick();
    timer = setInterval(() => { void tick(); }, intervalMs);
    timer.unref?.();
  }

  function stop() {
    if (timer) clearInterval(timer);
    timer = undefined;
  }

  return { tick, start, stop };
}

module.exports = { createLoungeWatchdog, DEFAULT_INTERVAL_MS, DEFAULT_BACKOFF_MS };
