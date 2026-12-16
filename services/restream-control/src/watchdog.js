'use strict';

// Lounge broadcast watchdog.
//
// Mirrors the original Fly worker's keep-alive pattern (keepLoungeRunning in
// hearmeout-main/worker/src/server.js): run immediately, re-check on an
// unref'd timer, never overlap checks, and back off 30 seconds after a
// failure with a warning instead of crashing. The target is the Restream
// broadcast itself, through the restream-control service.
//
// Modes (Wave 1A, 2026-12-16 — protect the live Lounge):
//   monitor (DEFAULT): status checks only. Never POSTs login/start, so it
//     cannot restart, kill, or otherwise touch the live Restream Studio
//     session. Logs state transitions and reports via onStatus.
//   active: the original self-healing behavior —
//       login_required -> POST /restream/login  (vaulted re-login)
//       offline        -> POST /restream/start  (the auto Go Live click)
//       live           -> nothing
//     Active mode additionally requires RESTREAM_AUTOMATION_ENABLED=true on
//     the control service; without it login/start answer 423. Arming active
//     mode is an explicit owner step (see README §10), never a default.
//
// The watchdog is a plain HTTP client of the service's existing contract; it
// holds no browser and no Restream credentials of its own — only the
// service's dedicated bearer credential, which it never logs.

const DEFAULT_INTERVAL_MS = 15000;
const MONITOR_INTERVAL_MS = 60000;
const DEFAULT_BACKOFF_MS = 30000;

function createLoungeWatchdog({
  origin,
  credential,
  mode = 'monitor',
  fetchImpl = fetch,
  log = console,
  now = Date.now,
  intervalMs,
  backoffMs = DEFAULT_BACKOFF_MS,
  onStatus,
} = {}) {
  const base = String(origin || '').replace(/\/+$/, '');
  if (!base) throw new Error('Lounge watchdog requires the restream-control origin');
  if (typeof credential !== 'string' || credential.length < 32) {
    throw new Error('Lounge watchdog requires the dedicated restream-control credential');
  }
  const active = mode === 'active';
  const effectiveIntervalMs = intervalMs ?? (active ? DEFAULT_INTERVAL_MS : MONITOR_INTERVAL_MS);
  const headers = { authorization: 'Bearer ' + credential, 'content-type': 'application/json' };

  let checking = false;
  let retryAt = 0;
  let timer = null;
  let lastState = null;

  async function request(path, method = 'GET') {
    // Bounded: a hung control service (Chromium launch) must surface as
    // 'unreachable' + backoff, never stall the watchdog silently.
    const response = await fetchImpl(base + path, {
      method, headers, body: method === 'POST' ? '{}' : undefined,
      signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(20000) : undefined,
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error('restream-control ' + path + ' answered ' + response.status + (body?.error ? ': ' + body.error : ''));
    return body;
  }

  function report(state, extra = {}) {
    if (state !== lastState) {
      log.info?.('[Lounge] Restream state: ' + state + (active ? ' (watchdog active)' : ' (watchdog monitor — no action taken)'));
      lastState = state;
    }
    try { onStatus?.({ mode: active ? 'active' : 'monitor', state, checkedAt: new Date(now()).toISOString(), ...extra }); } catch {}
  }

  // One watchdog pass. Never throws: failures arm the backoff and log a
  // warning, exactly like the original worker's keep-alive loops.
  async function tick() {
    if (checking || now() < retryAt) return;
    checking = true;
    try {
      const status = await request('/restream/status');
      const state = typeof status.state === 'string' ? status.state : 'unknown';
      report(state, { automationEnabled: status.automationEnabled === true });
      if (active && state === 'login_required') {
        log.info?.('[Lounge] Restream session needs sign-in; running the vaulted login routine.');
        await request('/restream/login', 'POST');
      } else if (active && state === 'offline') {
        log.info?.('[Lounge] Restream is offline; pressing Go Live.');
        await request('/restream/start', 'POST');
      }
      retryAt = 0;
    } catch (error) {
      retryAt = now() + backoffMs;
      report('unreachable', { error: String(error?.message || error).slice(0, 200) });
      log.warn?.('[Lounge] Broadcast check failed; retrying in 30s:', error?.message || String(error));
    } finally {
      checking = false;
    }
  }

  function start() {
    if (timer) return;
    void tick();
    timer = setInterval(() => { void tick(); }, effectiveIntervalMs);
    timer.unref?.();
  }

  function stop() {
    if (timer) clearInterval(timer);
    timer = undefined;
  }

  return { tick, start, stop, mode: active ? 'active' : 'monitor' };
}

module.exports = { createLoungeWatchdog, DEFAULT_INTERVAL_MS, MONITOR_INTERVAL_MS, DEFAULT_BACKOFF_MS };
