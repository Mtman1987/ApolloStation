'use strict';

// Entry point for the Lounge broadcast watchdog under the Hostless Node 2
// supervisor (scripts/hostless/start-node.mjs). The supervisor starts this
// process only when the restream-control credential and the vaulted Restream
// login secrets are provisioned. If configuration is somehow incomplete,
// this process logs the problem and stays alive without acting — the
// supervisor is fail-fast, and a watchdog configuration gap must never take
// the whole node down.
//
// Mode: RESTREAM_WATCHDOG_MODE=active arms self-healing (login/Go Live);
// anything else — including unset — is monitor: status checks only, never
// touching the live Studio session. Monitor is the armed-by-default state
// while the Lounge is live; active is an explicit owner step (README §10).

const { writeFileSync } = require('node:fs');
const { createLoungeWatchdog } = require('./watchdog');

const origin = String(process.env.RESTREAM_CONTROL_ORIGIN || 'http://127.0.0.1:3018');
const credential = String(process.env.RESTREAM_CONTROL_CREDENTIAL || '');
const mode = process.env.RESTREAM_WATCHDOG_MODE === 'active' ? 'active' : 'monitor';
const statusPath = String(process.env.RESTREAM_WATCHDOG_STATUS_PATH || '/tmp/restream-watchdog-status.json');

function writeStatus(status) {
  try { writeFileSync(statusPath, JSON.stringify(status)); } catch {}
}

let watchdog = null;
try {
  watchdog = createLoungeWatchdog({
    origin, credential, mode, onStatus: writeStatus,
    twitch: {
      clientId: String(process.env.TWITCH_CLIENT_ID || '').trim(),
      clientSecret: String(process.env.TWITCH_CLIENT_SECRET || '').trim(),
      login: String(process.env.STREAM_CONTINUITY_TWITCH_LOGIN || 'spacemountainlive').trim().toLowerCase(),
    },
  });
} catch (error) {
  console.error('[Lounge] Watchdog disabled: ' + (error?.message || String(error)));
  writeStatus({ mode, state: 'disabled', error: String(error?.message || error).slice(0, 200), checkedAt: new Date().toISOString() });
}

if (watchdog) {
  writeStatus({ mode, state: 'starting', checkedAt: new Date().toISOString() });
  watchdog.start();
  console.log('[Lounge] Broadcast watchdog running against ' + origin + ' in ' + mode + ' mode (' +
    (mode === 'active' ? '30s Helix' : '60s') + ' checks, 30s failure backoff).');
  process.once('SIGTERM', () => watchdog.stop());
  process.once('SIGINT', () => watchdog.stop());
} else {
  // Stay alive and visible in logs rather than exiting into the fail-fast
  // supervisor. A redeploy with the secrets provisioned starts the real
  // watchdog.
  setInterval(() => {}, 60000);
}
