'use strict';
// Lounge keeper (MT automation design, 2026-12-16): a persistent headless
// browser holds the Restream Studio session open in the background (no visual
// render needed), watches Twitch via Helix app-token (bot id+secret), and
// clicks Go Live whenever the channel is down — Twitch 48h kick, server
// restart, lost connection: back live in ~5 minutes, session saved by
// re-login with sealed credentials. Runs on GitHub Actions (public repo,
// free runners) in ~5.5h holds chained run-to-run; Hostless nodes stay light.
const { performRestreamLogin, loginConfigFromEnv } = require('./restream-login');

const STUDIO_URL = process.env.RESTREAM_STUDIO_URL || 'https://studio.restream.io/efp-tnpw-ulf';
const CHANNEL = process.env.TWITCH_CHANNEL || 'spacemountainlive';
const HOLD_MS = Number(process.env.KEEPER_HOLD_MINUTES || 335) * 60000;
const CHECK_MS = Number(process.env.KEEPER_CHECK_SECONDS || 30) * 1000;
const OFFLINE_GRACE_MS = Number(process.env.KEEPER_OFFLINE_GRACE_SECONDS || 300) * 1000;
const DRY_RUN = process.env.KEEPER_DRY_RUN === '1';
// Session seeding (2026-12-16, stream down >1h): Restream rejects password
// login from datacenter runner IPs ("An error has occurred"), so the keeper
// could never reach Go Live. A signed-in session captured from a real
// browser (device/MT) is sealed into the RESTREAM_SESSION_STATE Actions
// secret (base64 Playwright storageState JSON, cookies+origins) and seeded
// into the keeper context — no login form, no Turnstile. When the seeded
// session expires, re-seed (docs/lounge-keeper-session-seed.md); password
// login remains only as a backoff-throttled fallback.
function sessionStateFromEnv(env = process.env) {
  const raw = env.RESTREAM_SESSION_STATE;
  if (!raw) return null;
  try {
    const text = raw.trim().startsWith('{') ? raw : Buffer.from(raw.trim(), 'base64').toString('utf8');
    const parsed = JSON.parse(text);
    if (!parsed || !Array.isArray(parsed.cookies)) return null;
    const cookies = parsed.cookies.filter(c => c && c.name && c.value && /(^|\.)restream\.io$/.test(String(c.domain || '').replace(/^\./, '')));
    if (!cookies.length) return null;
    const origins = (Array.isArray(parsed.origins) ? parsed.origins : []).filter(o => o && /(^|\.)restream\.io$/i.test(String(o.origin||'').replace(/^https?:\/\//,'').split('/')[0]));
    return { cookies, origins };
  } catch { return null; }
}
const delay = ms => new Promise(r => setTimeout(r, ms));
const log = (event, extra = {}) => console.log(JSON.stringify({ t: new Date().toISOString(), event, ...extra }));
let lastReported = '';
let loginFailures = 0, nextLoginAt = 0;
const loginBackoffMs = n => Math.min(30 * 60000, 60000 * 2 ** Math.min(n, 5));
async function reportStatus(text) {
  if (!process.env.GH_TOKEN || text === lastReported) return;
  lastReported = text;
  try {
    await fetch('https://api.github.com/repos/Mtman1987/ApolloStation/issues/734/comments', {
      method: 'POST', headers: { authorization: 'Bearer ' + process.env.GH_TOKEN, accept: 'application/vnd.github+json' },
      body: JSON.stringify({ body: text }),
    });
  } catch {}
}

// --- Twitch Helix live check (app access token from bot id+secret) ---
let twitchToken = null, twitchTokenExp = 0;
async function twitchLive(fetchImpl = fetch) {
  const id = process.env.TWITCH_CLIENT_ID, secret = process.env.TWITCH_CLIENT_SECRET;
  if (!id || !secret) return null;
  if (!twitchToken || Date.now() > twitchTokenExp) {
    const res = await fetchImpl('https://id.twitch.tv/oauth2/token', {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: id, client_secret: secret, grant_type: 'client_credentials' }),
    });
    if (!res.ok) { log('twitch-token-failed', { status: res.status }); return null; }
    const body = await res.json();
    twitchToken = body.access_token; twitchTokenExp = Date.now() + (body.expires_in - 300) * 1000;
  }
  const res = await fetchImpl('https://api.twitch.tv/helix/streams?user_login=' + encodeURIComponent(CHANNEL), {
    headers: { 'Client-Id': id, Authorization: 'Bearer ' + twitchToken },
  });
  if (!res.ok) { log('twitch-helix-failed', { status: res.status }); return null; }
  const body = await res.json();
  return Array.isArray(body.data) && body.data.length > 0;
}

// --- Studio page state / clicks (known labels only) ---
const START = [/^go live$/i, /^start stream$/i, /^start streaming$/i];
const STOP = [/^end stream$/i, /^stop stream$/i, /^end live stream$/i, /^end$/i];
async function visibleButtons(page) {
  const rows = [];
  for (const frame of page.frames()) {
    const labels = await frame.evaluate(() => Array.from(document.querySelectorAll('button,[role="button"]')).map(el => {
      const s = getComputedStyle(el), r = el.getBoundingClientRect();
      const vis = s.display !== 'none' && s.visibility !== 'hidden' && r.width > 0 && r.height > 0;
      const label = String(el.textContent || el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
      return vis && label ? label + (el.disabled ? ' (disabled)' : '') : null;
    }).filter(Boolean)).catch(() => []);
    rows.push(...labels);
  }
  return rows;
}
function classify(labels, url, text = '') {
  if (/unable to connect to the room|connection.*firewall|firewall.*connection/i.test(text)) return 'room_blocked';
  if (/\/(login|signin|auth)(\/|$|\?)/i.test(new URL(url).pathname)) return 'login_required';
  if (labels.some(l => START.some(re => re.test(l.replace(/ \(disabled\)$/i, ''))) && /\(disabled\)$/i.test(l))) return 'go_live_disabled';
  const start = labels.filter(l => START.some(re => re.test(l)));
  const stop = labels.filter(l => STOP.some(re => re.test(l)));
  if (start.length >= 1 && stop.length === 0) return 'offline';
  if (stop.length >= 1 && start.length === 0) return 'live';
  if (labels.some(l => /^(log in|sign in)$/i.test(l))) return 'login_required';
  return 'unknown';
}
async function clickLabel(page, patterns) {
  for (const frame of page.frames()) {
    const clicked = await frame.evaluate(pats => {
      const res = pats.map(p => new RegExp(p.source, p.flags));
      const els = Array.from(document.querySelectorAll('button,[role="button"]'));
      for (const el of els) {
        const s = getComputedStyle(el), r = el.getBoundingClientRect();
        if (s.display === 'none' || s.visibility === 'hidden' || r.width === 0 || el.disabled) continue;
        const label = String(el.textContent || el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
        if (res.some(re => re.test(label))) { el.click(); return label; }
      }
      return null;
    }, patterns.map(re => ({ source: re.source, flags: re.flags }))).catch(() => null);
    if (clicked) return clicked;
  }
  return null;
}
async function studioState(page) { const text = await page.evaluate(() => document.body ? document.body.innerText.slice(0, 2000) : '').catch(() => ''); return classify(await visibleButtons(page), page.url(), text); }

async function ensureSignedIn(page) {
  let state = await studioState(page);
  if (state !== 'login_required') { loginFailures = 0; return state; }
  if (Date.now() < nextLoginAt) return state; // throttled: don't hammer login
  const config = loginConfigFromEnv();
  if (!config) throw new Error('login_required and RESTREAM_EMAIL/PASSWORD not configured');
  log('login-start');
  await page.goto('https://app.restream.io/login', { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
  await delay(6000);
  await reportStatus('keeper login page ' + page.url() + ' buttons=' + (await visibleButtons(page)).slice(0, 12).join(' | '));
  // Real keyboard input (React forms ignore synthetic value-set fills).
  const emailSel = 'input[type="email"], input[name="email"], input[autocomplete="username"]';
  const passSel = 'input[type="password"]';
  if (await page.locator(emailSel).first().isVisible().catch(() => false)) {
    await page.locator(emailSel).first().click();
    await page.keyboard.type(config.email, { delay: 30 });
  }
  if (!(await page.locator(passSel).first().isVisible().catch(() => false))) {
    await clickLabel(page, [/^continue$/i, /^log in$/i, /^sign in$/i]);
    await delay(4000);
  }
  if (await page.locator(passSel).first().isVisible().catch(() => false)) {
    await page.locator(passSel).first().click();
    await page.keyboard.type(config.password, { delay: 30 });
  }
  await delay(3000); // let Turnstile settle if present
  await clickLabel(page, [/^log in$/i, /^sign in$/i, /^continue$/i]);
  // Login shows "Loading..." — wait for redirect away from /login (up to 45s)
  // instead of interrupting it by navigating to Studio.
  for (let i = 0; i < 15 && /\/login/.test(page.url()); i++) await delay(3000);
  await reportStatus('keeper after login submit url=' + page.url() + ' buttons=' + (await visibleButtons(page)).slice(0, 12).join(' | ') + ' text=' + (await page.evaluate(() => document.body.innerText.replace(/\s+/g, ' ').slice(0, 300)).catch(() => '')));
  await page.goto(STUDIO_URL, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
  await delay(8000);
  state = await studioState(page);
  log('login-done', { state });
  if (state === 'login_required') {
    loginFailures += 1;
    nextLoginAt = Date.now() + loginBackoffMs(loginFailures);
    log('login-rejected-backoff', { failures: loginFailures, retryInMinutes: Math.round((nextLoginAt - Date.now()) / 60000) });
    await reportStatus('keeper: Restream login rejected from runner (attempt ' + loginFailures + '); backing off, session seed needed — see docs/lounge-keeper-session-seed.md');
  } else loginFailures = 0;
  return state;
}

async function goLive(page) {
  if (DRY_RUN) { log('dry-run-would-click-go-live'); return true; }
  const label = await clickLabel(page, START);
  log('go-live-clicked', { label });
  await delay(6000);
  // Confirmation dialog may repeat the Go Live control.
  if (await studioState(page) === 'offline') {
    const again = await clickLabel(page, START);
    if (again) log('go-live-confirm-clicked', { label: again });
    await delay(6000);
  }
  return await studioState(page) === 'live';
}

async function main() {
  const { chromium } = require('playwright');
  const browser = await chromium.launch({
    executablePath: process.env.CHROME_PATH || undefined,
    headless: process.env.KEEPER_HEADED !== '1',
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu',
      '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream',
      '--autoplay-policy=no-user-gesture-required',
      '--disable-background-timer-throttling', '--disable-renderer-backgrounding',
      '--disable-backgrounding-occluded-windows',
      '--disable-features=CalculateNativeWinOcclusion,IntensiveWakeUpThrottling,TabDiscarding'], 
  });
  const seeded = sessionStateFromEnv();
  const expiries = seeded ? seeded.cookies.map(c => c.expires).filter(e => e && e > 0) : [];
  log('session-seed', { present: Boolean(seeded), cookies: seeded ? seeded.cookies.length : 0, earliestExpiry: expiries.length ? new Date(Math.min(...expiries) * 1000).toISOString() : null });
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, permissions: ['camera', 'microphone'], ...(seeded ? { storageState: seeded } : {}) });
  const page = await context.newPage();
  // Keep-alive (old-app behaviour MT asked for): wake lock + visibility
  // spoof + periodic no-op so the tab/browser is never treated as idle,
  // discarded, or timer-throttled while it holds the broadcast session.
  await page.addInitScript(() => {
    try { Object.defineProperty(document, 'visibilityState', { get: () => 'visible' }); } catch {}
    try { Object.defineProperty(document, 'hidden', { get: () => false }); } catch {}
    const lock = async () => { try { await navigator.wakeLock?.request('screen'); } catch {} };
    lock(); setInterval(lock, 60000);
    setInterval(() => { try { document.dispatchEvent(new Event('visibilitychange')); } catch {} }, 30000);
  }).catch(() => {});
  const deadline = Date.now() + HOLD_MS;
  let offlineSince = null, lastStartAt = 0;
  log('keeper-start', { studio: STUDIO_URL, channel: CHANNEL, holdMinutes: HOLD_MS / 60000, dryRun: DRY_RUN });
  await page.goto(STUDIO_URL, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(e => log('goto-error', { error: String(e.message).slice(0, 160) }));
  await delay(10000);
  while (Date.now() < deadline) {
    try {
      let state = await ensureSignedIn(page);
      if (state === 'unknown') { await delay(10000); state = await studioState(page); }
      const live = await twitchLive().catch(() => null);
      log('check', { studio: state, twitchLive: live });
      await page.bringToFront().catch(() => {});
      // Transition-only status (was: a comment every 30s check).
      const key = state + '/' + live;
      if (key !== reportStatus._key) { reportStatus._key = key; await reportStatus('keeper check ' + new Date().toISOString() + ' studio=' + state + ' twitchLive=' + live + ' url=' + page.url()); }
      if (state === 'unknown' || state === 'room_blocked' || state === 'go_live_disabled') { await page.evaluate(() => document.querySelectorAll('input').forEach(i => { i.value = ''; })).catch(() => {}); await page.screenshot({ path: 'keeper-unknown.png' }).catch(() => {}); }
      if (state === 'offline') {
        if (await goLive(page)) { lastStartAt = Date.now(); offlineSince = null; log('stream-started'); await reportStatus('keeper: Go Live clicked, studio live at ' + new Date().toISOString()); }
      } else if (state === 'live' && live === false && Date.now() - lastStartAt > 10 * 60000) {
        // Studio thinks live, Twitch says down (48h kick / dropped link):
        // after grace, end + restart so it returns ~5 min later.
        offlineSince = offlineSince || Date.now();
        if (Date.now() - offlineSince >= OFFLINE_GRACE_MS && !DRY_RUN) {
          log('twitch-offline-restart');
          await clickLabel(page, STOP); await delay(6000);
          await clickLabel(page, STOP); await delay(6000);
          offlineSince = null;
        }
      } else if (live === true) offlineSince = null;
    } catch (e) {
      log('keeper-error', { error: String(e.message || e).slice(0, 200) }); await reportStatus('keeper error: ' + String(e.message || e).slice(0, 200) + ' url=' + page.url());
      await page.goto(STUDIO_URL, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
      await delay(10000);
    }
    await delay(CHECK_MS);
  }
  log('keeper-hold-complete');
  await browser.close().catch(() => {});
}
if (require.main === module) main().catch(e => { log('keeper-fatal', { error: String(e.message || e).slice(0, 200) }); process.exit(1); });
module.exports = { classify, twitchLive, sessionStateFromEnv, loginBackoffMs };
