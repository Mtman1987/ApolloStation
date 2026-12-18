const { spawn } = require('node:child_process');
const { mkdir } = require('node:fs/promises');
const { existsSync } = require('node:fs');
const { isAbsolute } = require('node:path');
const { performRestreamLogin, SUBMIT_LABELS } = require('./restream-login');

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

const START_LABELS = [
  /^go live$/i,
  /^start stream$/i,
  /^start streaming$/i,
];
const STOP_LABELS = [
  /^end stream$/i,
  /^stop stream$/i,
  /^stop streaming$/i,
  /^end live stream$/i,
];
const STOP_CONFIRM_LABELS = [
  /^end stream$/i,
  /^stop stream$/i,
  /^end live stream$/i,
  /^yes,? end stream$/i,
];
const START_CONFIRM_LABELS = [
  /^go live$/i,
  /^start stream$/i,
  /^start streaming$/i,
];
// Legacy spmt-live xbox-worker.cjs restreamState(): the Studio pre-screen
// shows "Enter Studio" before the Go Live control exists.
const ENTER_LABELS = [/^enter studio$/i];

// Legacy idle-media cleanup (spmt-live xbox-worker.cjs
// RESTREAM_MEDIA_OBSERVER + optimizeRestreamController, the mechanism that
// held Studio for weeks on Fly): observe every getUserMedia track,
// RTCPeerConnection and AudioContext from before Studio's own scripts run,
// so the live hold can later detach only proven-idle media instead of
// encoding a 1280x720 placeholder canvas + fake camera/mic on Node 2's
// 0.5 vCPU / 896MB. Observation only: originals are always called and
// their results returned untouched.
const MEDIA_OBSERVER = `(() => {
  if (window.__spmtControllerMedia) return;
  const state = window.__spmtControllerMedia = { tracks: [], peers: [], audioContexts: [] };
  const media = navigator.mediaDevices;
  if (media?.getUserMedia) {
    const original = media.getUserMedia.bind(media);
    media.getUserMedia = async function (constraints) {
      const stream = await original(constraints);
      for (const track of stream.getTracks()) { state.tracks.push(track); if (state.tracks.length > 32) state.tracks.shift(); }
      return stream;
    };
  }
  const OriginalAudioContext = window.AudioContext;
  if (OriginalAudioContext) window.AudioContext = class extends OriginalAudioContext {
    constructor(...args) { super(...args); state.audioContexts = state.audioContexts.filter(c => c.state !== 'closed').slice(-7); state.audioContexts.push(this); }
  };
  const Original = window.RTCPeerConnection;
  if (Original) window.RTCPeerConnection = class extends Original {
    constructor(...args) { super(...args); state.peers = state.peers.filter(peer => peer.connectionState !== 'closed').slice(-15); state.peers.push(this); }
  };
})()`;

// Legacy idle cleanup, run only once Studio is verified live. Safety
// guards are the legacy ones, unchanged: a video sender is detached with
// replaceTrack(null) ONLY when its track is a disconnected 1280x720 canvas
// proven static and >90% uniform grey across two samples 2s apart (the
// idle placeholder, never the changing browser-source picture); ended
// fake/dummy audio senders are detached; local audio receivers and
// AudioContexts are only quieted when NO live outgoing audio remains, so
// real program audio is never touched.
const IDLE_MEDIA_CLEANUP = `(async () => {
  const all = () => [...document.querySelectorAll('button,[role="button"]')].filter(el => !el.disabled && el.getBoundingClientRect().width > 0);
  const label = el => (el.getAttribute('aria-label') || el.getAttribute('title') || el.textContent || '').trim().toLowerCase();
  const clickOne = pattern => { const matches = all().filter(el => pattern.test(label(el))); if (matches.length === 1) { matches[0].click(); return true; } return false; };
  const cameraDisabled = clickOne(/^(turn off camera|stop camera|disable camera)(?:\\s*\\([^)]*\\))?$/);
  const microphoneMuted = clickOne(/^(mute|mute microphone|turn off microphone)(?:\\s*\\([^)]*\\))?$/);
  const media = window.__spmtControllerMedia;
  const peers = (media?.peers || []).filter(peer => peer.connectionState !== 'closed');
  const output = window.__spmtPersistentIdleCleanup || (window.__spmtPersistentIdleCleanup = { canvases: [], captureTracksStopped: 0, detachedAudioSenders: 0 });
  let fakeTracksStopped = 0;
  for (const track of media?.tracks || []) {
    if (track.readyState === 'live' && /fake|dummy/i.test(track.label || '')) { track.stop(); fakeTracksStopped++; }
  }
  const videoSenders = peers.flatMap(peer => peer.getSenders()).filter(sender => sender.track?.kind === 'video' && sender.track.readyState === 'live');
  let greyCanvasesStopped = 0;
  for (const sender of videoSenders.slice(0, 2)) {
    const track = sender.track, settings = track.getSettings(), canvas = track.canvas;
    if (!canvas || canvas.isConnected || settings.width !== 1280 || settings.height !== 720) continue;
    const small = document.createElement('canvas'); small.width = 64; small.height = 36;
    const ctx2d = small.getContext('2d', { willReadFrequently: true });
    const read = () => { ctx2d.drawImage(canvas, 0, 0, 64, 36); return ctx2d.getImageData(0, 0, 64, 36).data; };
    let first, last;
    try { first = read(); await new Promise(resolve => setTimeout(resolve, 2000)); last = read(); } catch { continue; }
    let changed = 0, uniform = 0;
    for (let i = 0; i < last.length; i += 4) {
      if (Math.abs(last[i] - first[i]) + Math.abs(last[i + 1] - first[i + 1]) + Math.abs(last[i + 2] - first[i + 2]) > 12) changed++;
      if (last[i] === last[0] && last[i + 1] === last[1] && last[i + 2] === last[2]) uniform++;
    }
    if (changed || uniform / (last.length / 4) < 0.9 || Math.max(last[0], last[1], last[2]) - Math.min(last[0], last[1], last[2]) > 2) continue;
    const canvasCtx = canvas.getContext('2d');
    if (!canvasCtx) continue;
    await sender.replaceTrack(null);
    if (!output.canvases.includes(canvas)) { canvasCtx.drawImage = function () {}; output.canvases.push(canvas); }
    track.stop(); output.captureTracksStopped++; greyCanvasesStopped++;
  }
  for (const sender of peers.flatMap(peer => peer.getSenders())) {
    const track = sender.track;
    if (track?.kind === 'audio' && track.readyState === 'ended' && /fake|dummy/i.test(track.label || '')) { await sender.replaceTrack(null); output.detachedAudioSenders++; }
  }
  const activeOutgoingAudio = peers.flatMap(peer => peer.getSenders()).filter(sender => sender.track?.kind === 'audio' && sender.track.readyState === 'live').length;
  let localAudioReceiversDisabled = 0, suspendedAudioContexts = 0;
  if (activeOutgoingAudio === 0) {
    for (const peer of peers) for (const receiver of peer.getReceivers()) {
      if (receiver.track?.kind === 'audio' && receiver.track.readyState === 'live') { receiver.track.enabled = false; localAudioReceiversDisabled++; }
    }
    for (const ctx of media?.audioContexts || []) if (ctx.state === 'running') { await ctx.suspend(); suspendedAudioContexts++; }
  }
  return {
    observerActive: Boolean(media), cameraDisabled, microphoneMuted, fakeTracksStopped,
    greyCanvasesStopped, captureTracksStopped: output.captureTracksStopped,
    greyDrawingSuppressed: output.canvases.length,
    detachedEndedAudioSenders: output.detachedAudioSenders,
    localAudioReceiversDisabled, suspendedAudioContexts, activeOutgoingAudio,
    outgoingLiveVideoTracks: peers.flatMap(peer => peer.getSenders()).filter(sender => sender.track?.kind === 'video' && sender.track.readyState === 'live').length,
  };
})()`;

// Legacy maintenance ran every 30s; 60s halves the wakeups on the tiny
// node and still catches a placeholder canvas Studio recreates. The first
// cleanup runs immediately when live is verified, so the steady-state
// hold is the detached one either way.
const OPTIMIZE_INTERVAL_MS = 60000;

function normalizeLabel(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function allowedRestreamHost(value) {
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase();
    return url.protocol === 'https:' && !url.username && !url.password
      && (host === 'restream.io' || host.endsWith('.restream.io'));
  } catch {
    return false;
  }
}

function createRestreamControl({ chromiumPath: configuredChromiumPath, chromium, profileDir, spawnImpl = spawn, login = null }) {
  let chromiumPath = configuredChromiumPath;
  if (typeof profileDir !== 'string' || !isAbsolute(profileDir)) throw Error('RESTREAM_PROFILE_DIR must be an explicit absolute persistent-volume path');
  // Legacy CLOUD_XBOX_MODES.restream: studio root, not the channel page.
  const controlUrl = process.env.RESTREAM_CONTROL_URL || process.env.RESTREAM_STUDIO_URL || 'https://studio.restream.io/';
  const loginConfig = login && login.email && login.password ? login : null;
  let display;
  let context;
  let page;
  let launchTask;
  let startTask;
  let resetTask;
  let loginTask;
  let optimizeTask;
  let maintenanceTimer;
  let lastOptimization = null;
  let lastError = '';

  async function stopProcess(proc) {
    if (!proc?.pid || proc.exitCode !== null || proc.signalCode !== null) return;
    await new Promise(resolve => {
      const timer = setTimeout(() => proc.kill('SIGKILL'), 1500);
      proc.once('close', () => { clearTimeout(timer); resolve(); });
      proc.kill('SIGTERM');
    });
  }

  async function ensureBrowser() {
    if (context && page && !page.isClosed()) return page;
    if (launchTask) return launchTask;
    launchTask = (async () => {
      lastError = '';
      await context?.close().catch(() => {});
      context = undefined;
      page = undefined;
      await stopProcess(display);
      display = undefined;

      await mkdir(profileDir, { recursive: true });
      if (!chromiumPath || !existsSync(chromiumPath)) {
        // Lazy provisioning (min-max): download/extract the pinned Chromium
        // only when the browser is first needed, never at node boot.
        const { join: joinPath } = require('node:path');
        const setupScript = joinPath(process.cwd(), 'scripts/setup-local-browser.mjs');
        const candidate = await new Promise(resolveCandidate => {
          const child = spawnImpl(process.execPath, [setupScript], { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'inherit'] });
          let out = '';
          const timer = setTimeout(() => child.kill('SIGKILL'), 600000);
          child.stdout?.on('data', bytes => { out += bytes.toString(); });
          child.once('error', () => { clearTimeout(timer); resolveCandidate(''); });
          child.once('close', code => { clearTimeout(timer); resolveCandidate(code === 0 ? out.trim().split('\n').pop()?.trim() || '' : ''); });
        });
        if (candidate && existsSync(candidate)) chromiumPath = candidate;
        else throw Error('no Chromium executable could be provisioned');
      }
      // Legacy mechanism (spmt-live xbox-worker startSession + hearmeout-main
      // worker restream-control ensureBrowser): headed Chromium on Xvfb with
      // a persistent profile. Hostless's Node image ships no Xvfb and its
      // provisioned Chromium (@sparticuz) is headless, so use Xvfb when the
      // binary exists and headless otherwise — same profile, same clicks.
      const xvfbPath = ['/usr/bin/Xvfb', '/usr/local/bin/Xvfb'].find(candidate => existsSync(candidate));
      let env = { ...process.env };
      if (xvfbPath) {
        display = spawnImpl(xvfbPath, ['-displayfd', '3', '-screen', '0', '1280x720x24', '-nolisten', 'tcp', '-ac'], {
          stdio: ['ignore', 'ignore', 'pipe', 'pipe'],
        });
        const displayNumber = await new Promise((resolve, reject) => {
          let output = '';
          const timer = setTimeout(() => reject(Error('Restream display did not start')), 8000);
          display.once('error', () => { clearTimeout(timer); reject(Error('Restream display is unavailable')); });
          display.stdio[3].on('data', bytes => {
            output += bytes.toString();
            if (/^\d+\s*$/.test(output) && output.includes('\n')) {
              clearTimeout(timer);
              resolve(output.trim());
            }
          });
        });
        env = { ...process.env, DISPLAY: ':' + displayNumber };
      }
      context = await chromium.launchPersistentContext(profileDir, {
        executablePath: chromiumPath,
        headless: !xvfbPath,
        viewport: null,
        env,
        permissions: ['camera', 'microphone'],
        ignoreDefaultArgs: ['--enable-automation'],
        args: [
          '--no-sandbox',
          '--disable-setuid-sandbox',
          '--disable-dev-shm-usage',
          '--disable-gpu',
          '--disable-infobars',
          '--no-first-run',
          '--no-default-browser-check',
          // Legacy Studio-host flags: fake camera/mic so the WebRTC room
          // joins without hardware, autoplay for the browser source.
          '--use-fake-ui-for-media-stream',
          '--use-fake-device-for-media-stream',
          '--autoplay-policy=no-user-gesture-required',
          '--password-store=basic',
          '--use-gl=swiftshader',
          // Min-max Node 2 (0.5 vCPU / 896MB shared): lean renderer.
          '--mute-audio',
          '--disable-extensions',
          '--disable-sync',
          '--renderer-process-limit=1',
          '--js-flags=--max-old-space-size=128',
          '--window-size=800,450',
          '--force-device-scale-factor=1',
          '--disable-background-timer-throttling',
          '--disable-backgrounding-occluded-windows',
          '--disable-renderer-backgrounding',
        ],
      });
      // Lean session persistence across redeploys: if a seeded storageState
      // is provisioned (RESTREAM_SESSION_STATE, same secret the demoted
      // runner keeper used), restore its Restream cookies into the fresh
      // profile. Otherwise the vaulted re-login routine below is the
      // compensating control, exactly as designed for Hostless.
      const seed = process.env.RESTREAM_SESSION_STATE?.trim();
      if (seed) {
        try {
          const parsed = JSON.parse(Buffer.from(seed, 'base64').toString('utf8'));
          const cookies = (Array.isArray(parsed?.cookies) ? parsed.cookies : [])
            .filter(cookie => /(^|\.)restream\.io$/i.test(String(cookie?.domain || '').replace(/^\./, '')));
          if (cookies.length) await context.addCookies(cookies);
        } catch { lastError = 'Restream session seed could not be restored'; }
      }
      // Legacy Page.addScriptToEvaluateOnNewDocument: install the media
      // observer before Studio scripts create peers/tracks on any
      // navigation or popup in this context.
      try { await context.addInitScript({ content: MEDIA_OBSERVER }); } catch {}
      context.on('close', () => {
        lastError ||= 'Restream control browser disconnected';
        page = undefined;
        stopMaintenance();
      });
      page = context.pages()[0] || await context.newPage();
      // A profile-restored page may already be in Studio, past the init
      // script's reach for this document; legacy also evaluated the
      // observer immediately on the existing document.
      if (allowedRestreamHost(page.url())) await page.evaluate(MEDIA_OBSERVER).catch(() => {});
      await page.setViewportSize({ width: 800, height: 450 });
      if (!allowedRestreamHost(page.url())) {
        await page.goto(controlUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
      }
      if (!allowedRestreamHost(page.url())) throw Error('Restream control browser left the allowed Restream origin');
      return page;
    })().catch(error => {
      lastError = error?.message || String(error);
      throw error;
    }).finally(() => { launchTask = undefined; });
    return launchTask;
  }

  async function visibleButtons(targetPage) {
    const rows = [];
    for (let frameIndex = 0; frameIndex < targetPage.frames().length; frameIndex++) {
      const frame = targetPage.frames()[frameIndex];
      const labels = await frame.evaluate(() => Array.from(document.querySelectorAll('button,[role="button"]')).map((button, index) => {
        const style = getComputedStyle(button);
        const rect = button.getBoundingClientRect();
        const visible = style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity || '1') > 0 && rect.width > 0 && rect.height > 0 && !button.disabled;
        return visible ? {
          index,
          label: String(button.innerText || button.textContent || button.getAttribute('aria-label') || button.getAttribute('title') || '').replace(/\s+/g, ' ').trim(),
        } : null;
      }).filter(Boolean)).catch(() => []);
      for (const row of labels) rows.push({ frameIndex, index: row.index, label: normalizeLabel(row.label) });
    }
    return rows;
  }

  function classifyButtons(buttons, url) {
    const labels = buttons.map(row => row.label).filter(Boolean);
    const login = /\/(?:login|signin|auth)(?:\/|$|\?)/i.test(new URL(url).pathname)
      || labels.some(label => /^(?:log in|sign in|continue with google)$/i.test(label));
    const start = buttons.filter(row => START_LABELS.some(re => re.test(row.label)));
    const stop = buttons.filter(row => STOP_LABELS.some(re => re.test(row.label)));
    const enter = buttons.filter(row => ENTER_LABELS.some(re => re.test(row.label)));
    if (login) return { state: 'login_required', start, stop };
    if (enter.length && !start.length && !stop.length) return { state: 'prestudio', start, stop };
    if (start.length === 1 && stop.length === 0) return { state: 'offline', start, stop };
    if (stop.length === 1 && start.length === 0) return { state: 'live', start, stop };
    if (!start.length && !stop.length) return { state: 'unknown', start, stop };
    return { state: 'ambiguous', start, stop };
  }

  async function status() {
    try {
      const targetPage = await ensureBrowser();
      const url = targetPage.url();
      if (!allowedRestreamHost(url)) throw Error('Restream control browser is not on an allowed Restream origin');
      const buttons = await visibleButtons(targetPage);
      const classified = classifyButtons(buttons, url);
      return {
        configured: true,
        automationEnabled: process.env.RESTREAM_AUTOMATION_ENABLED === 'true',
        profileDir,
        url,
        title: await targetPage.title().catch(() => ''),
        state: classified.state,
        recognized: {
          start: classified.start.map(row => row.label),
          stop: classified.stop.map(row => row.label),
        },
        optimization: lastOptimization,
        error: lastError || null,
      };
    } catch (error) {
      lastError = error?.message || String(error);
      return {
        configured: true,
        automationEnabled: process.env.RESTREAM_AUTOMATION_ENABLED === 'true',
        profileDir,
        url: page?.url?.() || '',
        title: '',
        state: 'error',
        recognized: { start: [], stop: [] },
        error: lastError,
      };
    }
  }

  async function clickExactly(patterns) {
    const targetPage = await ensureBrowser();
    const buttons = await visibleButtons(targetPage);
    const matches = buttons.filter(row => patterns.some(re => re.test(row.label)));
    if (matches.length !== 1) throw Error('Expected exactly one recognized Restream control; found ' + matches.length);
    const match = matches[0];
    const frame = targetPage.frames()[match.frameIndex];
    const clicked = await frame.evaluate(({ index, allowed }) => {
      const buttons = Array.from(document.querySelectorAll('button,[role="button"]'));
      const button = buttons[index];
      if (!button) return false;
      const label = String(button.innerText || button.textContent || button.getAttribute('aria-label') || button.getAttribute('title') || '').replace(/\s+/g, ' ').trim();
      if (!allowed.includes(label.toLowerCase())) return false;
      const style = getComputedStyle(button);
      const rect = button.getBoundingClientRect();
      if (button.disabled || style.display === 'none' || style.visibility === 'hidden' || rect.width <= 0 || rect.height <= 0) return false;
      button.click();
      return true;
    }, { index: match.index, allowed: matches.map(row => row.label.toLowerCase()) }).catch(() => false);
    if (!clicked) throw Error('Recognized Restream control disappeared before it could be clicked');
    return match.label;
  }

  async function waitForState(expected, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    let current = await status();
    while (Date.now() < deadline) {
      if (current.state === expected) return current;
      if (['login_required', 'ambiguous', 'error'].includes(current.state)) return current;
      await delay(1500);
      current = await status();
    }
    return current;
  }

  async function maybeConfirm(patterns) {
    await delay(800);
    const targetPage = await ensureBrowser();
    const buttons = await visibleButtons(targetPage);
    const matches = buttons.filter(row => patterns.some(re => re.test(row.label)));
    if (matches.length !== 1) return false;
    await clickExactly(patterns);
    return true;
  }


  // Shrink the verified-live hold (legacy optimizeRestreamController):
  // 320x180 viewport (leaner than the legacy 640x360) plus the idle-media
  // track replacement above. Bounded by the legacy 8s evaluate budget; a
  // failed cleanup never fails the broadcast action that triggered it.
  async function optimizeLiveHold() {
    if (optimizeTask) return optimizeTask;
    optimizeTask = (async () => {
      const targetPage = await ensureBrowser();
      await targetPage.setViewportSize({ width: 320, height: 180 }).catch(() => {});
      let cleanup;
      try {
        cleanup = await Promise.race([
          targetPage.evaluate(IDLE_MEDIA_CLEANUP),
          delay(8000).then(() => { throw Error('Restream idle-media cleanup timed out'); }),
        ]);
      } catch {
        cleanup = { observerActive: false, verified: false };
      }
      lastOptimization = {
        applied: true,
        viewport: { width: 320, height: 180 },
        idleMediaCleanup: cleanup,
        at: new Date().toISOString(),
      };
      return lastOptimization;
    })().catch(() => ({ applied: false })).finally(() => { optimizeTask = undefined; });
    return optimizeTask;
  }

  function stopMaintenance() {
    if (maintenanceTimer) clearInterval(maintenanceTimer);
    maintenanceTimer = undefined;
  }

  // Legacy controllerMaintenance, leaner: only while a verified-live hold
  // exists, never overlapping a start/reset/login, and it stops itself the
  // first tick Studio is no longer live (the next controlled start
  // re-arms it). It never launches a browser: a closed page is a no-op,
  // so monitor/disabled compositions stay browser-free.
  async function maintainLiveHold() {
    if (!page || page.isClosed() || startTask || resetTask || loginTask) return;
    try {
      const classified = classifyButtons(await visibleButtons(page), page.url());
      if (classified.state !== 'live') { stopMaintenance(); return; }
      await optimizeLiveHold();
    } catch { /* legacy catch: next tick retries */ }
  }

  function armMaintenance() {
    if (maintenanceTimer) return;
    maintenanceTimer = setInterval(() => { void maintainLiveHold(); }, OPTIMIZE_INTERVAL_MS);
    maintenanceTimer.unref?.();
  }

  async function controlledStart() {
    if (process.env.RESTREAM_AUTOMATION_ENABLED !== 'true') throw Error('Restream automation is disabled');
    if (resetTask) throw Error('Restream reset is already in progress');
    if (startTask) return startTask;
    startTask = (async () => {
      // Legacy runControlledRestreamStart (spmt-live xbox-worker.cjs):
      // poll the Studio state for up to 60s — Enter Studio on the
      // pre-screen, Go Live when ready (one retry), live when the End
      // Stream control appears. Login is handled by the vaulted routine
      // once, then the loop continues into the Studio.
      const before = await status();
      const deadline = Date.now() + 90000;
      let enteredWith = null;
      let startedWith = null;
      let startClicked = false;
      let startRetried = false;
      let loginAttempted = false;
      let current = before;
      while (Date.now() < deadline) {
        current = await status();
        if (current.state === 'live') {
          // Legacy optimizeRestreamController: shrink the held Studio to
          // 320x180 and detach proven-idle media tracks once live, then
          // keep it shrunk with the maintenance tick. Restream renders
          // the browser source server-side; the local preview/placeholder
          // encode is pure cost on the tiny node.
          const optimization = await optimizeLiveHold();
          armMaintenance();
          return { ok: true, action: 'controlled-start', alreadyLive: !startClicked, enteredWith, startedWith, optimization, before, after: current };
        }
        if (current.state === 'login_required') {
          if (!loginConfig || loginAttempted) throw Error('Restream persistent browser requires login');
          loginAttempted = true;
          await login();
          continue;
        }
        if (current.state === 'prestudio') {
          if (startClicked) throw Error('Restream returned to the pre-studio screen after Go Live was clicked');
          enteredWith = await clickExactly(ENTER_LABELS);
          await delay(1500);
          continue;
        }
        if (current.state === 'offline') {
          if (!startClicked) {
            startedWith = await clickExactly(START_LABELS);
            startClicked = true;
            await delay(3500);
            continue;
          }
          if (!startRetried && Date.now() + 5000 < deadline) {
            const retry = await maybeConfirm(START_CONFIRM_LABELS);
            if (retry) { startRetried = true; await delay(3500); continue; }
          }
          await delay(1000);
          continue;
        }
        // unknown / ambiguous / error: Studio still loading; keep polling
        // until the deadline, like the legacy loop.
        await delay(1000);
      }
      throw Error(startClicked
        ? 'Restream Go Live was clicked but a live state was not confirmed'
        : 'Restream Studio did not become ready for a start-only action; current state is ' + current.state);
    })().finally(() => { startTask = undefined; });
    return startTask;
  }

  async function controlledReset({ holdMs = 15000 } = {}) {
    if (process.env.RESTREAM_AUTOMATION_ENABLED !== 'true') throw Error('Restream automation is disabled');
    if (startTask) throw Error('Restream start is already in progress');
    if (resetTask) return resetTask;
    resetTask = (async () => {
      const before = await status();
      if (before.state !== 'live') throw Error('Restream reset requires a recognized live state; current state is ' + before.state);

      const stopLabel = await clickExactly(STOP_LABELS);
      let stopped = await waitForState('offline', 12000);
      if (stopped.state !== 'offline') {
        await maybeConfirm(STOP_CONFIRM_LABELS);
        stopped = await waitForState('offline', 30000);
      }
      if (stopped.state !== 'offline') throw Error('Restream did not reach a recognized offline state after ' + stopLabel);

      await delay(Math.max(5000, Math.min(Number(holdMs) || 15000, 30000)));

      const startLabel = await clickExactly(START_LABELS);
      let started = await waitForState('live', 15000);
      if (started.state !== 'live') {
        await maybeConfirm(START_CONFIRM_LABELS);
        started = await waitForState('live', 45000);
      }
      if (started.state !== 'live') throw Error('Restream did not return to a recognized live state after ' + startLabel);

      const optimization = await optimizeLiveHold();
      armMaintenance();
      return {
        ok: true,
        action: 'controlled-reset',
        optimization,
        stoppedWith: stopLabel,
        startedWith: startLabel,
        holdMs: Math.max(5000, Math.min(Number(holdMs) || 15000, 30000)),
        before,
        after: started,
      };
    })().finally(() => { resetTask = undefined; });
    return resetTask;
  }

  // Vaulted-credential sign-in (owner design, 2026-11-25). Runs only when
  // the controller has classified the current page as login_required; the
  // reason for the sign-out is irrelevant and is never inspected. Email/SMS
  // verification is not automated — the login routine stops there and this
  // method reports that sign-in is still required, for a human to complete.
  async function login() {
    if (process.env.RESTREAM_AUTOMATION_ENABLED !== 'true') throw Error('Restream automation is disabled');
    if (!loginConfig) throw Error('Restream login credentials are not configured');
    if (resetTask) throw Error('Restream control action is already in progress');
    if (loginTask) return loginTask;
    loginTask = (async () => {
      const before = await status();
      if (before.state !== 'login_required') {
        return { ok: true, action: 'login-not-required', before, after: before };
      }
      const targetPage = await ensureBrowser();
      await performRestreamLogin(targetPage, loginConfig, {
        clickSubmit: patterns => clickExactly(patterns || SUBMIT_LABELS),
      });
      const deadline = Date.now() + 30000;
      let after = await status();
      while (after.state === 'login_required' && Date.now() < deadline) {
        await delay(1500);
        after = await status();
      }
      if (after.state === 'login_required') throw Error('Restream sign-in is still required after the login routine');
      return { ok: true, action: 'login', before, after };
    })().finally(() => { loginTask = undefined; });
    return loginTask;
  }

  async function close() {
    stopMaintenance();
    await context?.close().catch(() => {});
    context = undefined;
    page = undefined;
    await stopProcess(display);
    display = undefined;
  }

  return { status, controlledStart, controlledReset, login, close };
}

module.exports = { createRestreamControl, allowedRestreamHost, MEDIA_OBSERVER, IDLE_MEDIA_CLEANUP, OPTIMIZE_INTERVAL_MS };
