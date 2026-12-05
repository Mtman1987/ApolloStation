'use strict';

// Entry point for the Lounge broadcast watchdog under the Hostless Node 2
// supervisor (scripts/hostless/start-node.mjs). The supervisor starts this
// process only when the restream-control credential and the vaulted Restream
// login secrets are provisioned. If configuration is somehow incomplete,
// this process logs the problem and stays alive without acting — the
// supervisor is fail-fast, and a watchdog configuration gap must never take
// the whole node down.

const { createLoungeWatchdog } = require('./watchdog');

const origin = String(process.env.RESTREAM_CONTROL_ORIGIN || 'http://127.0.0.1:3018');
const credential = String(process.env.RESTREAM_CONTROL_CREDENTIAL || '');

let watchdog = null;
try {
  watchdog = createLoungeWatchdog({ origin, credential });
} catch (error) {
  console.error('[Lounge] Watchdog disabled: ' + (error?.message || String(error)));
}

if (watchdog) {
  watchdog.start();
  console.log('[Lounge] Broadcast watchdog running against ' + origin + ' (15s checks, 30s failure backoff).');
  process.once('SIGTERM', () => watchdog.stop());
  process.once('SIGINT', () => watchdog.stop());
} else {
  // Stay alive and visible in logs rather than exiting into the fail-fast
  // supervisor. A redeploy with the secrets provisioned starts the real
  // watchdog.
  setInterval(() => {}, 60000);
}
