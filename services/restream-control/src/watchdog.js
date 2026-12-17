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
  twitch = null,
} = {}) {
  const base = String(origin || '').replace(/\/+$/, '');
  if (!base) throw new Error('Lounge watchdog requires the restream-control origin');
  if (typeof credential !== 'string' || credential.length < 32) {
    throw new Error('Lounge watchdog requires the dedicated restream-control credential');
  }
  const active = mode === 'active';
  // Legacy watcher cadence: Helix every 30s in active mode.
  const effectiveIntervalMs = intervalMs ?? (active ? 30000 : MONITOR_INTERVAL_MS);
  const twitchLogin = String(twitch?.login || 'spacemountainlive').toLowerCase();
  const helixReady = Boolean(active && twitch?.clientId && twitch?.clientSecret);
  let helixToken = '';
  let helixTokenUntil = 0;
  let offlineSince = 0;
  let lastAttemptAt = 0;

  async function twitchLiveState() {
    if (!helixToken || now() >= helixTokenUntil) {
      const tokenResponse = await fetchImpl('https://id.twitch.tv/oauth2/token', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ client_id: twitch.clientId, client_secret: twitch.clientSecret, grant_type: 'client_credentials' }),
        signal: AbortSignal.timeout ? AbortSignal.timeout(10000) : undefined,
      });
      const tokenBody = await tokenResponse.json().catch(() => ({}));
      if (!tokenResponse.ok || !tokenBody.access_token) throw new Error('Twitch app token unavailable');
      helixToken = tokenBody.access_token;
      helixTokenUntil = now() + Math.max(60, Number(tokenBody.expires_in || 3600) - 60) * 1000;
    }
    const response = await fetchImpl('https://api.twitch.tv/helix/streams?user_login=' + encodeURIComponent(twitchLogin), {
      headers: { 'client-id': twitch.clientId, authorization: 'Bearer ' + helixToken, accept: 'application/json' },
      signal: AbortSignal.timeout ? AbortSignal.timeout(10000) : undefined,
    });
    const body = await response.json().catch(() => null);
    if (!response.ok || !Array.isArray(body?.data)) throw new Error('Twitch Helix HTTP ' + response.status);
    return body.data.length > 0;
  }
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
      signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(method === 'POST' ? 120000 : 20000) : undefined,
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
      if (helixReady) {
        // Legacy runAutomaticStreamRecoveryCheck: watch Twitch itself.
        // Live -> do nothing (never touch a broadcasting Studio). Offline
        // past the grace -> one start attempt per cooldown, then verify
        // on Helix. A failed probe never triggers a click.
        const isLive = await twitchLiveState();
        if (isLive) {
          offlineSince = 0;
          report('live', { twitch: 'live' });
          retryAt = 0;
          return;
        }
        const at = now();
        if (!offlineSince) offlineSince = at;
        report('offline', { twitch: 'offline', offlineForMs: at - offlineSince });
        const graceMs = Math.max(15000, Number(process.env.STREAM_AUTO_START_GRACE_MS || 240000));
        const cooldownMs = Math.max(30000, Number(process.env.STREAM_AUTO_START_COOLDOWN_MS || 300000));
        if (at - offlineSince >= graceMs && at - lastAttemptAt >= cooldownMs) {
          lastAttemptAt = at;
          log.info?.('[Lounge] Twitch ' + twitchLogin + ' offline; pressing Go Live in the persistent Studio browser.');
          await request('/restream/start', 'POST');
          for (let attempt = 0; attempt < 18; attempt += 1) {
            await new Promise(resolve => setTimeout(resolve, 5000));
            if (await twitchLiveState().catch(() => false)) {
              offlineSince = 0;
              report('live', { twitch: 'live', recovered: true });
              break;
            }
          }
        }
        retryAt = 0;
        return;
      }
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
