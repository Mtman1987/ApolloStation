// Lounge watchdog, monitor mode (gap #14) — browser-free liveness watch.
//
// The full restream-control service needs express/playwright + Chromium,
// which cannot install on the tiny Node 2 (verified live 2026-12-16:
// "service dependencies could not be installed"). Monitor mode must never
// touch the live Studio session anyway, so it needs no browser and no
// Restream credentials: it watches the Lounge source Restream renders
// (Node 1 lounge state + overlay) and, best-effort, Twitch live status via
// a public uptime endpoint. It only observes, logs transitions, and writes
// the status file surfaced on Node 2 /health/movie-night.
//
// Active self-healing (vaulted re-login + Go Live) still lives in
// services/restream-control and arms only when its deps can run and MT
// flips RESTREAM_WATCHDOG_MODE=active + RESTREAM_AUTOMATION_ENABLED=true.
import { writeFileSync } from "node:fs";

export const MONITOR_STATUS_PATH =
  process.env.RESTREAM_WATCHDOG_STATUS_PATH || "/tmp/restream-watchdog-status.json";

export function createLoungeMonitor({
  fetchImpl = fetch,
  log = console,
  now = Date.now,
  stateUrl = process.env.LOUNGE_STATE_URL ||
    "https://apollo-node-1.hostless.app/apps/discord-stream-hub/api/lounge/state?tenant=spacemountainlive",
  overlayUrl = process.env.LOUNGE_OVERLAY_URL ||
    "https://apollo-node-1.hostless.app/apps/discord-stream-hub/overlay/lounge?tenant=spacemountainlive",
  twitchUptimeUrl = process.env.LOUNGE_TWITCH_UPTIME_URL ||
    "https://decapi.me/twitch/uptime/spacemountainlive",
  onStatus,
} = {}) {
  let lastState = null;

  async function probe(url) {
    const res = await fetchImpl(url, {
      headers: { "user-agent": "Mozilla/5.0 (SpaceMountain Lounge watchdog monitor)" },
      signal: AbortSignal.timeout ? AbortSignal.timeout(15000) : undefined,
    });
    return res;
  }

  async function tick() {
    let state = "unknown";
    const detail = {};
    try {
      const [stateRes, overlayRes] = await Promise.all([probe(stateUrl), probe(overlayUrl)]);
      detail.loungeStateHttp = stateRes.status;
      detail.overlayHttp = overlayRes.status;
      if (stateRes.ok && overlayRes.ok) {
        const body = await stateRes.json().catch(() => ({}));
        detail.broadcastStartedAt = body?.broadcast?.startedAt || null;
        detail.programSlot = body?.program?.slot?.id || null;
        state = "source-ready";
      } else {
        state = "source-degraded";
      }
    } catch (error) {
      state = "source-unreachable";
      detail.error = String(error?.message || error).slice(0, 200);
    }
    // Best-effort Twitch liveness; never gates the source state.
    try {
      const res = await probe(twitchUptimeUrl);
      const text = (await res.text()).trim().slice(0, 120);
      detail.twitch = /offline/i.test(text) ? "offline" : text ? "live" : "unknown";
      detail.twitchDetail = text || null;
    } catch {
      detail.twitch = "unknown";
    }
    if (state !== lastState) {
      log.info?.("[Lounge] watchdog monitor: " + state +
        " (twitch=" + detail.twitch + ", no action taken)");
      lastState = state;
    }
    const status = { mode: "monitor", state, checkedAt: new Date(now()).toISOString(), ...detail };
    try { onStatus?.(status); } catch {}
    return status;
  }

  return { tick };
}

if (process.env.LOUNGE_WATCHDOG_MONITOR === "1") {
  const intervalMs = Number(process.env.LOUNGE_WATCHDOG_INTERVAL_MS || 60000);
  const monitor = createLoungeMonitor({
    onStatus: (status) => {
      try { writeFileSync(MONITOR_STATUS_PATH, JSON.stringify(status)); } catch {}
    },
  });
  console.info("[Lounge] watchdog monitor running (" + Math.round(intervalMs / 1000) +
    "s checks, observe-only; active self-healing not armed)");
  const run = () => { monitor.tick().catch((error) => console.warn("[Lounge] monitor tick failed: " + error.message)); };
  run();
  setInterval(run, intervalMs);
}
