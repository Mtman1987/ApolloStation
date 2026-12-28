// Movie Night: simple search-and-play page for MT and Lainee, backed by the
// real Xtream catalog (HEARMEOUT_XTREAM_* secrets, Node 2 only). No chat, no
// room: sign in per person, search, click, whole movie fullscreen. Provider
// credentials never reach the browser: catalog reads and the video stream
// are proxied server-side. Per-person continue-watching lives in a local
// JSON file (ephemeral on Hostless; acceptable for dev phase).
import { createServer } from "node:http";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync, existsSync, writeFileSync, mkdirSync, createWriteStream, openSync, readSync, closeSync, statSync, unlinkSync } from "node:fs";
import { dirname } from "node:path";
import { devStoreEnabled, devStoreLoad, devStoreSave, devStoreStatus } from "./dev-store.mjs";

const PORT = Number(process.env.MOVIE_NIGHT_PORT || 3204);
const BASE = (process.env.HEARMEOUT_XTREAM_BASE_URL || "").replace(/\/+$/, "");
const USERNAME = process.env.HEARMEOUT_XTREAM_USERNAME || "";
const PASSWORD = process.env.HEARMEOUT_XTREAM_PASSWORD || "";
const STATE_PATH = process.env.MOVIE_NIGHT_STATE_PATH || "/tmp/apollo-movie-night.json";
const CATALOG_TTL_MS = 30 * 60 * 1000;

let state = { profiles: {}, sessions: {} };
try { state = { ...state, ...JSON.parse(readFileSync(STATE_PATH, "utf8")) }; } catch {}
const saveState = () => {
  try { mkdirSync(dirname(STATE_PATH), { recursive: true }); writeFileSync(STATE_PATH, JSON.stringify(state)); } catch {}
};
const hashPassword = (salt, password) => createHash("sha256").update(salt + ":" + password).digest("hex");
// Cast receivers cannot send our session cookie, so cast stream URLs carry a
// short-lived HMAC token scoped to one title (keyed by the provider password,
// which never leaves the server).
const castToken = (kind, id, ext, exp) =>
  createHmac("sha256", PASSWORD).update(`${kind}:${id}.${ext}:${exp}`).digest("hex").slice(0, 32);
const validCastToken = (kind, id, ext, exp, token) => {
  if (!token || !Number.isFinite(exp) || exp < Date.now()) return false;
  const expected = Buffer.from(castToken(kind, id, ext, exp));
  const given = Buffer.from(String(token));
  return expected.length === given.length && timingSafeEqual(expected, given);
};

let catalog = null;
let catalogAt = 0;
async function playerApi(action, extra = {}) {
  const url = new URL(BASE + "/player_api.php");
  url.searchParams.set("username", USERNAME);
  url.searchParams.set("password", PASSWORD);
  if (action) url.searchParams.set("action", action);
  for (const [k, v] of Object.entries(extra)) url.searchParams.set(k, String(v));
  let lastError;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(url, { headers: { "user-agent": "Mozilla/5.0", "accept-encoding": "gzip" } });
      if (!res.ok) throw new Error("provider HTTP " + res.status);
      return await res.json();
    } catch (error) {
      lastError = error;
      await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
    }
  }
  throw lastError;
}
// The full catalog is tens of MB and the free-tier container OOMs if it is
// materialized. Stream the provider response and extract only the fields
// search needs, discarding text as it passes; load lazily on first search,
// never at boot.
const field = (chunk, name) => {
  const m = new RegExp('"' + name + '"\\s*:\\s*(?:"((?:[^"\\\\]|\\\\.)*)"|([0-9.]+))').exec(chunk);
  if (!m) return "";
  if (m[2] !== undefined) return m[2];
  try { return JSON.parse('"' + m[1] + '"'); } catch { return m[1]; }
};
async function fetchCatalogKind(action, kind) {
  const url = new URL(BASE + "/player_api.php");
  url.searchParams.set("username", USERNAME);
  url.searchParams.set("password", PASSWORD);
  url.searchParams.set("action", action);
  const res = await fetch(url, { headers: { "user-agent": "Mozilla/5.0", "accept-encoding": "gzip" } });
  if (!res.ok || !res.body) throw new Error("provider HTTP " + res.status);
  const idField = kind === "movie" ? "stream_id" : "series_id";
  const items = [];
  const decoder = new TextDecoder();
  let buffer = "";
  const consume = (final) => {
    const parts = buffer.split(/\},\s*\{/);
    buffer = final ? "" : parts.pop();
    for (const chunk of parts) {
      const id = field(chunk, idField);
      const title = field(chunk, "name");
      if (!id || !title) continue;
      const quality = /\b(4k|2160p?)\b/i.test(title) ? "4K"
        : /\b1080p?\b/i.test(title) ? "1080p"
        : /\b720p?\b/i.test(title) ? "720p"
        : /\b(480p?|sd)\b/i.test(title) ? "480p" : "";
      items.push({
        kind, id: String(id), title, quality,
        ext: kind === "movie" ? String(field(chunk, "container_extension") || "mp4").toLowerCase() : "mp4",
        rating: String(field(chunk, "rating") || ""), poster: "",
      });
    }
  };
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    if (buffer.length > 262144) consume(false);
  }
  buffer += decoder.decode();
  consume(true);
  return items;
}
let catalogLoading = null;
async function loadCatalog() {
  if (catalog && Date.now() - catalogAt < CATALOG_TTL_MS) return catalog;
  if (catalogLoading) return catalogLoading;
  catalogLoading = (async () => {
    const movies = await fetchCatalogKind("get_vod_streams", "movie");
    const series = await fetchCatalogKind("get_series", "series");
    catalog = { movies, series };
    catalogAt = Date.now();
    console.info("[movie-night] catalog loaded: " + movies.length + " movies, " + series.length + " series");
    return catalog;
  })().finally(() => { catalogLoading = null; });
  return catalogLoading;
}

const json = (res, status, body) => {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
};
const readBody = (req) => new Promise((resolve) => {
  let data = "";
  req.on("data", (c) => { data += c; if (data.length > 65536) req.destroy(); });
  req.on("end", () => { try { resolve(JSON.parse(data || "{}")); } catch { resolve({}); } });
});
const sessionUser = (req) => {
  const cookie = /(?:^|;\s*)mn_session=([a-f0-9]+)/.exec(req.headers.cookie || "");
  return cookie ? state.sessions[cookie[1]] : undefined;
};

async function handleApi(req, res, url) {
  const path = url.pathname;
  if (path === "/api/movie-night/login" && req.method === "POST") {
    const { name, password } = await readBody(req);
    const key = String(name || "").trim().toLowerCase();
    if (!key || !password) return json(res, 400, { error: "name and password required" });
    let profile = state.profiles[key];
    if (!profile) {
      const salt = randomBytes(8).toString("hex");
      profile = state.profiles[key] = { name: String(name).trim(), salt, hash: hashPassword(salt, password), progress: {} };
    } else {
      const attempt = Buffer.from(hashPassword(profile.salt, password));
      const stored = Buffer.from(profile.hash);
      if (attempt.length !== stored.length || !timingSafeEqual(attempt, stored)) {
        return json(res, 401, { error: "wrong password for " + profile.name });
      }
    }
    if (devStoreEnabled && !profile.fromDevStore) {
      try {
        const saved = await devStoreLoad("movie-night:" + key);
        if (saved && saved.hash) {
          const attempt = Buffer.from(hashPassword(saved.salt, password));
          const stored = Buffer.from(saved.hash);
          if (attempt.length !== stored.length || !timingSafeEqual(attempt, stored)) {
            return json(res, 401, { error: "wrong password for " + saved.name });
          }
          profile = state.profiles[key] = { ...saved, fromDevStore: true };
        }
      } catch (error) { console.error("[movie-night] dev-store load failed: " + error.message); }
    }
    const token = randomBytes(24).toString("hex");
    state.sessions[token] = key;
    saveState();
    if (devStoreEnabled) devStoreSave("movie-night:" + key, { name: profile.name, salt: profile.salt, hash: profile.hash, progress: profile.progress });
    res.writeHead(200, {
      "content-type": "application/json", "cache-control": "no-store",
      "set-cookie": `mn_session=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${60 * 60 * 24 * 90}`,
    });
    return res.end(JSON.stringify({ name: profile.name, progress: profile.progress }));
  }
  if (path === "/api/movie-night/stream" && url.searchParams.get("t")) {
    const kind = url.searchParams.get("kind") === "series" ? "series" : "movie";
    const id = (url.searchParams.get("id") || "").replace(/[^0-9]/g, "");
    const ext = (url.searchParams.get("ext") || "mp4").replace(/[^a-z0-9]/gi, "").toLowerCase() || "mp4";
    if (!validCastToken(kind, id, ext, Number(url.searchParams.get("exp")), url.searchParams.get("t"))) {
      return json(res, 401, { error: "cast link expired; tap cast again" });
    }
    return streamTitle(req, res, kind, id, ext);
  }
  const user = sessionUser(req);
  if (!user) return json(res, 401, { error: "sign in first" });
  const profile = state.profiles[user];
  if (path === "/api/movie-night/me") return json(res, 200, { name: profile.name, progress: profile.progress });
  if (path === "/api/movie-night/search") {
    const q = (url.searchParams.get("q") || "").trim().toLowerCase();
    if (q.length < 2) return json(res, 200, { movies: [], series: [] });
    const cat = await loadCatalog();
    const match = (item) => item.title.toLowerCase().includes(q);
    return json(res, 200, {
      movies: cat.movies.filter(match).slice(0, 60),
      series: cat.series.filter(match).slice(0, 60),
    });
  }
  if (path === "/api/movie-night/series") {
    const id = url.searchParams.get("id") || "";
    const info = await playerApi("get_series_info", { series_id: id });
    const episodes = [];
    for (const [season, list] of Object.entries(info?.episodes || {})) {
      for (const ep of Array.isArray(list) ? list : []) {
        episodes.push({
          id: String(ep.id), season: Number(ep.season ?? season), episode: Number(ep.episode_num ?? 0),
          title: String(ep.title || ""), ext: String(ep.container_extension || "mp4").toLowerCase(),
        });
      }
    }
    episodes.sort((a, b) => a.season - b.season || a.episode - b.episode);
    return json(res, 200, { episodes });
  }
  if (path === "/api/movie-night/resolve") {
    // Athena command path: resolve a spoken title/episode to a deep link
    // WITHOUT pulling the stream (resolving stays free; pulls are for playback).
    const q = (url.searchParams.get("title") || url.searchParams.get("q") || "").trim().toLowerCase();
    const season = Number(url.searchParams.get("season") || url.searchParams.get("s") || 0);
    const episode = Number(url.searchParams.get("episode") || url.searchParams.get("e") || 0);
    if (q.length < 2) return json(res, 400, { error: "title required" });
    const cat = await loadCatalog();
    const norm = (t) => t.toLowerCase().replace(/[^a-z0-9 ]/g, " ").replace(/\s+/g, " ").trim();
    const score = (item) => { const t = norm(item.title), nq = norm(q);
      if (t === nq) return 100; if (t.startsWith(nq)) return 80;
      return nq.split(" ").filter((w) => t.includes(w)).length * 10 - Math.abs(t.length - nq.length) / 100; };
    const series = cat.series.filter((i) => score(i) > 0).sort((a, b) => score(b) - score(a));
    const movies = cat.movies.filter((i) => score(i) > 0).sort((a, b) => score(b) - score(a));
    const wantSeries = season > 0 || episode > 0 || url.searchParams.get("kind") === "series";
    const pick = wantSeries ? series[0] : (movies[0] && (!series[0] || score(movies[0]) >= score(series[0])) ? movies[0] : series[0]);
    if (!pick) return json(res, 404, { error: "not in catalog", title: q });
    let ep = null;
    if (pick.kind === "series" && (season || episode)) {
      const info = await playerApi("get_series_info", { series_id: pick.id });
      for (const [sn, list] of Object.entries(info?.episodes || {}))
        for (const e of Array.isArray(list) ? list : [])
          if (Number(e.season ?? sn) === (season || 1) && Number(e.episode_num ?? 0) === (episode || 1))
            ep = { id: String(e.id), season: Number(e.season ?? sn), episode: Number(e.episode_num ?? 0), title: String(e.title || ""), ext: String(e.container_extension || "mp4").toLowerCase() };
      if (!ep) return json(res, 404, { error: "episode not in catalog", title: pick.title, season, episode });
    }
    const link = "/movie-night?title=" + encodeURIComponent(pick.title) +
      (ep ? "&season=" + ep.season + "&episode=" + ep.episode : "") + "&autoplay=1&cast=1";
    return json(res, 200, { title: pick.title, kind: pick.kind, id: pick.id, episode: ep, deepLink: link,
      alternatives: [...series.slice(0, 3), ...movies.slice(0, 3)].map((i) => i.title) });
  }
  if (path === "/api/movie-night/progress" && req.method === "POST") {
    const body = await readBody(req);
    if (body.key && body.remove) {
      delete profile.progress[String(body.key)];
      saveState();
    } else if (body.key) {
      profile.progress[String(body.key)] = { ...body.value, at: new Date().toISOString() };
      saveState();
    }
    if (devStoreEnabled) devStoreSave("movie-night:" + user, { name: profile.name, salt: profile.salt, hash: profile.hash, progress: profile.progress });
    return json(res, 200, { progress: profile.progress });
  }
  if (path === "/api/movie-night/cast-url") {
    const kind = url.searchParams.get("kind") === "series" ? "series" : "movie";
    const id = (url.searchParams.get("id") || "").replace(/[^0-9]/g, "");
    const ext = (url.searchParams.get("ext") || "mp4").replace(/[^a-z0-9]/gi, "").toLowerCase() || "mp4";
    if (!id) return json(res, 400, { error: "id required" });
    const exp = Date.now() + 6 * 60 * 60 * 1000;
    return json(res, 200, { url: `/api/movie-night/stream?kind=${kind}&id=${id}&ext=${ext}&exp=${exp}&t=${castToken(kind, id, ext, exp)}` });
  }
  if (path === "/api/movie-night/stream") {
    const kind = url.searchParams.get("kind") === "series" ? "series" : "movie";
    const id = (url.searchParams.get("id") || "").replace(/[^0-9]/g, "");
    const ext = (url.searchParams.get("ext") || "mp4").replace(/[^a-z0-9]/gi, "").toLowerCase() || "mp4";
    if (!id) return json(res, 400, { error: "id required" });
    return streamTitle(req, res, kind, id, ext);
  }
  return json(res, 404, { error: "not found" });
}

// Read-ahead spools, one per title. A player (especially Chromecast)
// opens many range requests and the provider stalls when they all hit it
// directly, so each title is pulled once, sequentially, into its own
// spool file and every range request for that title is served from the
// spool, waiting for the download to reach the requested offset. Viewers
// of the SAME title share that title's spool — one upstream pull per
// title, never one per viewer. DIFFERENT titles pull at the same time:
// the provider's reported one-connection limit lives in the provider's
// own app, not on this road (proven 2026-12-27 — see
// movie-night-concurrency-test/RESULTS.md in the workspace), and the old
// single global spool was the real reason two different movies could
// never play at once through this backend: starting a second title
// aborted the first title's pull and deleted its file.
const SPOOL_DIR = process.env.MOVIE_NIGHT_SPOOL_DIR || "/tmp";
try { mkdirSync(SPOOL_DIR, { recursive: true }); } catch {}
// Concurrency cap, sized for the small node. The design point is 3
// simultaneous titles: one Movie Night viewer, a second viewer on a
// different title, and the Lounge movie lane, whose playback is designed
// to resolve through this backend (apps/discord-stream-hub
// lounge-media-lanes queues !wr requests against /api/movie-night/search
// with a streamPath slot for this backend's stream route). Each spool is
// hard-capped at SPOOL_MAX_BYTES, so the worst case on disk is
// MAX_SPOOLS x SPOOL_MAX_BYTES, and only while that many titles are
// actively watched inside one idle window; idle spools are swept.
const MAX_SPOOLS = Math.max(1, Number(process.env.MOVIE_NIGHT_MAX_SPOOLS || 3) || 3);
const SPOOL_MAX_BYTES = 420 * 1024 * 1024;
const SPOOL_IDLE_MS = Math.max(1000, Number(process.env.MOVIE_NIGHT_SPOOL_IDLE_MS || 10 * 60 * 1000) || 10 * 60 * 1000);
const SPOOL_SWEEP_MS = Math.max(250, Number(process.env.MOVIE_NIGHT_SPOOL_SWEEP_MS || 60 * 1000) || 60 * 1000);
const spools = new Map();
const spoolPath = (kind, id, ext) => `${SPOOL_DIR}/apollo-movie-night-spool-${kind}-${id}-${ext}.bin`;

function dropSpool(current) {
  if (spools.get(current.key) === current) spools.delete(current.key);
  try { current.abort?.abort(); } catch {}
  try { unlinkSync(current.path); } catch {}
}

function evictSpoolForRoom() {
  // Free a slot for a new title: finished pulls first, then the
  // least-recently-used spool. A spool with an active reader is never
  // evicted from under its viewer.
  const idle = [...spools.values()].filter((s) => s.readers === 0);
  idle.sort((a, b) => Number(b.done) - Number(a.done) || a.lastUsed - b.lastUsed);
  if (!idle.length) return false;
  dropSpool(idle[0]);
  return true;
}

async function ensureSpool(kind, id, ext, startAt) {
  const key = kind + ":" + id + "." + ext;
  const existing = spools.get(key);
  if (existing) {
    const covers = startAt >= existing.base && startAt < existing.base + existing.downloaded + 64 * 1024 * 1024;
    if (covers && !(existing.error && !existing.downloaded)) {
      existing.lastUsed = Date.now();
      return existing;
    }
    // This title's spool cannot serve the offset (a seek back before its
    // base, or its pull died before a single byte arrived): replace only
    // this title's spool. Every other title keeps playing untouched.
    dropSpool(existing);
  }
  while (spools.size >= MAX_SPOOLS) {
    if (!evictSpoolForRoom()) return null; // every slot is actively serving a viewer
  }
  const path = spoolPath(kind, id, ext);
  const abort = new AbortController();
  const current = { key, path, base: startAt, downloaded: 0, total: 0, done: false, error: null, abort, readers: 0, lastUsed: Date.now(), contentType: ext === "mkv" ? "video/x-matroska" : "video/mp4" };
  spools.set(key, current);
  (async () => {
    try {
      const upstreamUrl = `${BASE}/${kind}/${encodeURIComponent(USERNAME)}/${encodeURIComponent(PASSWORD)}/${id}.${ext}`;
      const upstream = await fetch(upstreamUrl, {
        headers: { "user-agent": "Mozilla/5.0", range: `bytes=${startAt}-` },
        redirect: "follow", signal: abort.signal,
      });
      if (!upstream.ok && upstream.status !== 206) throw new Error("provider HTTP " + upstream.status);
      const range = upstream.headers.get("content-range");
      const totalMatch = range && /\/(\d+)$/.exec(range);
      current.total = totalMatch ? Number(totalMatch[1]) : startAt + Number(upstream.headers.get("content-length") || 0);
      if (upstream.headers.get("content-type")) current.contentType = upstream.headers.get("content-type");
      const out = createWriteStream(path);
      const reader = upstream.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!out.write(Buffer.from(value))) await new Promise((r) => out.once("drain", r));
        current.downloaded += value.length;
        // Keep each spool bounded on the small /tmp: pause pulling when far
        // ahead of the playhead is handled by TCP backpressure on drain;
        // hard-stop only near the tmp ceiling.
        if (current.downloaded > SPOOL_MAX_BYTES) break;
      }
      out.end();
      current.done = true;
    } catch (error) {
      if (!abort.signal.aborted) current.error = error;
      current.done = true;
    }
  })();
  return current;
}

// Idle sweep: a title nobody has touched for SPOOL_IDLE_MS gives its
// slot and its file back. A spool with an active reader is pinned, so a
// movie is never swept out from under its viewer.
const spoolSweeper = setInterval(() => {
  const now = Date.now();
  for (const current of [...spools.values()]) {
    if (current.readers === 0 && now - current.lastUsed > SPOOL_IDLE_MS) dropSpool(current);
  }
}, SPOOL_SWEEP_MS);
spoolSweeper.unref?.();

async function streamTitle(req, res, kind, id, ext) {
  const rangeHeader = req.headers.range || "";
  const m = /bytes=(\d*)-(\d*)/.exec(rangeHeader);
  let start = m && m[1] ? Number(m[1]) : 0;
  let end = m && m[2] ? Number(m[2]) : null;
  const current = await ensureSpool(kind, id, ext, start);
  if (!current) return json(res, 503, { error: "too many titles playing at once; try again in a moment" });
  current.readers++;
  try {
    // Wait briefly for total size (and the spool file) so headers are correct.
    for (let i = 0; i < 100 && (!current.total || !existsSync(current.path)) && !current.done; i++) await new Promise((r) => setTimeout(r, 100));
    if (current.error && !current.downloaded) return json(res, 502, { error: "provider stream failed" });
    const total = current.total || 0;
    if (end === null || (total && end >= total)) end = total ? total - 1 : start + 16 * 1024 * 1024 - 1;
    const length = Math.max(0, end - start + 1);
    res.writeHead(total ? 206 : 200, {
      "content-type": current.contentType,
      "accept-ranges": "bytes",
      "cache-control": "no-store",
      ...(total ? { "content-range": `bytes ${start}-${end}/${total}`, "content-length": String(length) } : {}),
    });
    let offset = start;
    const fd = openSync(current.path, "r");
    try {
      while (offset <= end) {
        const available = current.base + current.downloaded;
        if (offset >= available) {
          if (current.done) break;
          await new Promise((r) => setTimeout(r, 120));
          if (res.destroyed) return;
          continue;
        }
        const want = Math.min(256 * 1024, end - offset + 1, available - offset);
        const buf = Buffer.alloc(want);
        const read = readSync(fd, buf, 0, want, offset - current.base);
        if (!read) { await new Promise((r) => setTimeout(r, 60)); continue; }
        offset += read;
        if (!res.write(buf.subarray(0, read))) await new Promise((r) => res.once("drain", r));
        if (res.destroyed) return;
      }
    } finally {
      closeSync(fd);
    }
    return res.end();
  } finally {
    current.readers--;
    current.lastUsed = Date.now();
  }
}

const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="theme-color" content="#0b0e1a">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-capable" content="yes">
<link rel="manifest" href="/movie-night/manifest.webmanifest">
<link rel="icon" href="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'><text y='.9em' font-size='90'>🎬</text></svg>">
<title>Movie Night</title>
<style>
body{margin:0;background:#0b0e1a;color:#eef;font-family:system-ui,sans-serif}
main{max-width:900px;margin:0 auto;padding:24px 16px 64px}
h1{font-size:28px} input,button{font-size:17px;padding:12px;border-radius:10px;border:1px solid #334;background:#151a2e;color:#eef}
button{background:#7c3aed;border:0;cursor:pointer}
#search{width:100%;box-sizing:border-box}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:14px;margin-top:16px}
.card{background:#151a2e;border-radius:12px;padding:10px;cursor:pointer}
.card img{width:100%;aspect-ratio:2/3;object-fit:cover;border-radius:8px;background:#222}
.card div{margin-top:8px;font-size:14px}
video{width:100%;background:#000}
.ep{display:block;width:100%;text-align:left;margin:6px 0;background:#151a2e}
.hidden{display:none}
</style></head><body><main>
<h1>🎬 Movie Night</h1>
<section id="login">
<p>Who's watching? First time sets your password.</p>
<input id="name" placeholder="Name" autocomplete="username">
<input id="password" type="password" placeholder="Password" autocomplete="current-password">
<button id="loginBtn">Sign in</button>
<p id="loginError"></p>
</section>
<section id="app" class="hidden">
<p id="hello"></p>
<div id="continue"></div>
<input id="search" placeholder="Search movies and shows…">
<label>Quality preference <select id="qualityPref"><option value="">Any</option><option value="720">720p or lower (smoothest)</option><option value="1080">1080p or lower</option></select></label>
<div id="results"></div>
<div id="episodes"></div>
<div id="castBar" class="hidden"><button id="castBtn">📺 Cast to TV</button> <span id="castStatus"></span></div>
<video id="player" controls class="hidden"></video>
</section>
</main>
<script src="https://www.gstatic.com/cv/js/sender/v1/cast_sender.js?loadCastFramework=1"></script>
<script>
const $=id=>document.getElementById(id);
let progress={};
async function api(path,opts){const r=await fetch(path,opts);const d=await r.json().catch(()=>({}));
if(r.status===401&&!path.endsWith("/login")){$("app").classList.add("hidden");$("login").classList.remove("hidden");
$("loginError").textContent="Session expired (the server restarted) — sign in again, same name and password."}
if(!r.ok)throw new Error(d.error||r.status);return d}
function showApp(name){$("login").classList.add("hidden");$("app").classList.remove("hidden");$("hello").textContent="Hi "+name+" — what are we watching?";renderContinue();deepLink()}
$("loginBtn").onclick=async()=>{try{const d=await api("/api/movie-night/login",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({name:$("name").value,password:$("password").value})});progress=d.progress||{};showApp(d.name)}catch(e){$("loginError").textContent=e.message}};
api("/api/movie-night/me").then(d=>{progress=d.progress||{};showApp(d.name)}).catch(()=>{});
function renderContinue(){const items=Object.values(progress).sort((a,b)=>String(b.at).localeCompare(String(a.at))).slice(0,8);
$("continue").innerHTML=items.length?"<h2>Continue watching</h2>":"";
for(const it of items){const row=document.createElement("div");row.style.display="flex";row.style.gap="8px";
const b=document.createElement("button");b.className="ep";b.style.flex="1";b.textContent="▶ "+it.label;b.onclick=()=>play(it);
const x=document.createElement("button");x.textContent="✕";x.title="Remove from Continue watching";
x.onclick=async()=>{delete progress[it.key];renderContinue();
api("/api/movie-night/progress",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({key:it.key,remove:true})}).catch(()=>{})};
row.appendChild(b);row.appendChild(x);$("continue").appendChild(row)}}
let timer,searchSeq=0;
$("search").oninput=()=>{clearTimeout(timer);timer=setTimeout(search,350)};
async function search(){const q=$("search").value.trim();if(q.length<2){$("results").innerHTML="";return}
const seq=++searchSeq;
$("results").textContent="Searching…";
try{const d=await api("/api/movie-night/search?q="+encodeURIComponent(q));
if(seq!==searchSeq)return;
$("results").innerHTML="";
const pref=Number($("qualityPref").value||0);
const qRank=q=>q==="4K"?2160:q==="1080p"?1080:q==="720p"?720:q==="480p"?480:0;
const movies=pref?d.movies.filter(it=>!qRank(it.quality)||qRank(it.quality)<=pref):d.movies;
for(const [label,items] of [["Movies",movies],["TV shows",d.series]]){
if(!items.length)continue;
const h=document.createElement("h2");h.textContent=label;$("results").appendChild(h);
const grid=document.createElement("div");grid.className="grid";
for(const it of items){const card=document.createElement("div");card.className="card";
card.innerHTML=(it.poster?'<img loading="lazy" src="'+it.poster.replace(/"/g,"")+'">':"")+"<div></div>";
card.querySelector("div").textContent=it.title+(it.rating?" · ★"+it.rating:"")+(it.quality?" · "+it.quality:"")+(it.ext?" · "+it.ext.toUpperCase():"");
card.onclick=()=>it.kind==="movie"?play({kind:"movie",id:it.id,ext:it.ext,label:it.title,key:"movie:"+it.id}):openSeries(it);
grid.appendChild(card)}
$("results").appendChild(grid)}
if(!movies.length&&!d.series.length)$("results").textContent="Nothing found for that (try Quality: Any)."}
catch(e){$("results").textContent=e.message}}
async function openSeries(show){$("episodes").textContent="Loading episodes…";
const d=await api("/api/movie-night/series?id="+encodeURIComponent(show.id));
$("episodes").innerHTML="<h2></h2>";$("episodes").querySelector("h2").textContent=show.title;
const saved=progress["series:"+show.id];
let lastSeason=null;
for(const ep of d.episodes){
if(ep.season!==lastSeason){lastSeason=ep.season;const h=document.createElement("h3");h.textContent="Season "+ep.season;$("episodes").appendChild(h)}
const label=show.title+" S"+String(ep.season).padStart(2,"0")+"E"+String(ep.episode).padStart(2,"0");
const b=document.createElement("button");b.className="ep";
b.textContent=(saved&&saved.episodeId===ep.id?"▶ Resume ":"")+label+(ep.title?" — "+ep.title:"")+(ep.ext?" · "+ep.ext.toUpperCase():"");
b.onclick=()=>play({kind:"series",id:ep.id,ext:ep.ext,label,key:"series:"+show.id,episodeId:ep.id});
$("episodes").appendChild(b)}
$("episodes").scrollIntoView({behavior:"smooth"});return d.episodes}
let current=null;
window.__onGCastApiAvailable=(ok)=>{if(ok&&window.cast){cast.framework.CastContext.getInstance().setOptions({receiverApplicationId:chrome.cast.media.DEFAULT_MEDIA_RECEIVER_APP_ID,autoJoinPolicy:chrome.cast.AutoJoinPolicy.ORIGIN_SCOPED})}};
$("castBtn").onclick=async()=>{if(!current)return;
try{const d=await api("/api/movie-night/cast-url?kind="+current.kind+"&id="+current.id+"&ext="+encodeURIComponent(current.ext||"mp4"));
const mediaUrl=new URL(d.url,location.origin).href;
const ctx=cast.framework.CastContext.getInstance();
let session=ctx.getCurrentSession();
if(!session){await ctx.requestSession();session=ctx.getCurrentSession()}
const info=new chrome.cast.media.MediaInfo(mediaUrl,(current.ext||"mp4")==="mkv"?"video/x-matroska":"video/mp4");
info.metadata=new chrome.cast.media.MovieMediaMetadata();info.metadata.title=current.label||"Movie Night";
await session.loadMedia(new chrome.cast.media.LoadRequest(info));
$("castStatus").textContent="Casting to "+(session.getCastDevice()?.friendlyName||"TV");
$("player").pause()}catch(e){$("castStatus").textContent="Cast failed: "+(e.message||e)}};
async function startCast(){if(!current)return false;
try{const d=await api("/api/movie-night/cast-url?kind="+current.kind+"&id="+current.id+"&ext="+encodeURIComponent(current.ext||"mp4"));
const mediaUrl=new URL(d.url,location.origin).href;const ctx=cast.framework.CastContext.getInstance();
let session=ctx.getCurrentSession();if(!session){await ctx.requestSession();session=ctx.getCurrentSession()}
const info=new chrome.cast.media.MediaInfo(mediaUrl,(current.ext||"mp4")==="mkv"?"video/x-matroska":"video/mp4");
info.metadata=new chrome.cast.media.MovieMediaMetadata();info.metadata.title=current.label||"Movie Night";
await session.loadMedia(new chrome.cast.media.LoadRequest(info));
$("castStatus").textContent="Casting to "+(session.getCastDevice()?.friendlyName||"TV");$("player").pause();return true}
catch(e){$("castStatus").textContent="Tap Cast to TV to send it to the living room ("+(e.message||e)+")";return false}}
let deepLinkDone=false;
async function deepLink(){if(deepLinkDone)return;const p=new URLSearchParams(location.search);
const title=p.get("title")||p.get("q");if(!title)return;deepLinkDone=true;
const season=Number(p.get("season")||p.get("s")||0),episode=Number(p.get("episode")||p.get("e")||0);
try{const r=await api("/api/movie-night/resolve?title="+encodeURIComponent(title)+(season?"&season="+season:"")+(episode?"&episode="+episode:""));
$("search").value=r.title;
if(p.get("autoplay")==="0"){$("results").textContent="Ready: "+r.title;return}
if(r.kind==="movie"){await play({kind:"movie",id:r.id,ext:"mp4",label:r.title,key:"movie:"+r.id})}
else{const eps=await openSeries({id:r.id,title:r.title});
const ep=r.episode?eps.find(e=>e.id===r.episode.id):eps[0];
if(ep)await play({kind:"series",id:ep.id,ext:ep.ext,label:r.title+" S"+String(ep.season).padStart(2,"0")+"E"+String(ep.episode).padStart(2,"0"),key:"series:"+r.id,episodeId:ep.id})}
if(p.get("cast")==="1")await startCast();
}catch(e){$("results").textContent="Deep link: "+e.message}}
async function play(it){current=it;const v=$("player");v.classList.remove("hidden");$("castBar").classList.remove("hidden");
v.src="/api/movie-night/stream?kind="+it.kind+"&id="+it.id+"&ext="+encodeURIComponent(it.ext||"mp4");
progress[it.key]={...it,at:new Date().toISOString()};renderContinue();
api("/api/movie-night/progress",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({key:it.key,value:it})}).catch(()=>{});
await v.play().catch(()=>{});
if(v.requestFullscreen)v.requestFullscreen().catch(()=>{})}
if("serviceWorker" in navigator)navigator.serviceWorker.register("/movie-night/sw.js").catch(()=>{});
</script></body></html>`;

const server = createServer(async (req, res) => {
  const url = new URL(req.url || "/", "http://localhost");
  try {
    if (url.pathname.startsWith("/api/movie-night/")) return await handleApi(req, res, url);
    if (url.pathname === "/movie-night" || url.pathname === "/movie-night/") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      return res.end(PAGE);
    }
    if (url.pathname === "/movie-night/manifest.webmanifest") {
      res.writeHead(200, { "content-type": "application/manifest+json", "cache-control": "no-store" });
      return res.end(JSON.stringify({
        name: "Movie Night", short_name: "Movie Night", start_url: "/movie-night",
        scope: "/movie-night", display: "standalone", background_color: "#0b0e1a", theme_color: "#0b0e1a",
        icons: [{ src: "data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'><text y='.9em' font-size='90'>🎬</text></svg>", sizes: "any", type: "image/svg+xml", purpose: "any" }],
      }));
    }
    if (url.pathname === "/movie-night/sw.js") {
      res.writeHead(200, { "content-type": "text/javascript", "cache-control": "no-store" });
      return res.end("self.addEventListener('fetch',e=>{e.respondWith(fetch(e.request))});");
    }
    if (url.pathname === "/health/movie-night") {
      const statusFile = (path) => { try { return JSON.parse(readFileSync(path, "utf8")); } catch { return null; } };
      return json(res, 200, {
        ready: Boolean(BASE && USERNAME && PASSWORD), app: "movie-night", devStore: devStoreStatus,
        // Wave 1A live proof surfaces (written by sibling Node 2 processes):
        loungeWatchdog: statusFile(process.env.RESTREAM_WATCHDOG_STATUS_PATH || "/tmp/restream-watchdog-status.json"),
        loungePersistence: statusFile(process.env.LOUNGE_PERSISTENCE_STATUS_PATH || "/tmp/lounge-persistence-status.json"),
      });
    }
    return json(res, 404, { error: "not found" });
  } catch (error) {
    if (!res.headersSent) json(res, 502, { error: String(error?.message || error).slice(0, 200) });
    else res.destroy();
  }
});
server.listen(PORT, "127.0.0.1", () => {
  console.info("[movie-night] listening on 127.0.0.1:" + PORT);
});
for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, () => server.close());
