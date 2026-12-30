import { createServer, request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { connect as netConnect } from 'node:net';
import { pathToFileURL } from 'node:url';
import { readRssSnapshot } from './process-rss-snapshot.mjs';

export function isNebulaPath(path) {
  if (path === '/api/quackverse/art' || path.startsWith('/api/quackverse/art/')) return true;
  // The donor card-pack overlay page is StreamWeaver's, not Nebula's: the
  // renderUrl both card-pack lanes build is /overlay/card-pack on Node 2,
  // and the generic /overlay/* Nebula rule below sent it to Nebula, which
  // 404'd it. Exact path only; every other /overlay/* stays Nebula's.
  if (path === '/overlay/card-pack') return false;
  // The kill-switch cover page and its state endpoint are StreamWeaver's
  // too, on the same terms: exact paths only; every other /overlay/*
  // stays Nebula's.
  if (path === '/overlay/kill-switch' || path === '/overlay/kill-switch/state') return false;
  return /^\/(?:apps\/nebula-arcade(?:\/|$)|api\/nebula-arcade(?:\/|$)|v1\/nebula(?:-arcade)?(?:\/|$)|assets\/nebula(?:-[^/]+)?(?:\/.*|$)|overlay(?:\/|$)|mosaic(?:-overlay)?$|health\/nebula-arcade$)/.test(path);
}

// Route to real app processes, retaining cookies and bearer credentials. Each
// upstream remains responsible for authentication and mutation validation.
export function isHearMeOutPath(path) {
  return path === '/apps/hearmeout' || path.startsWith('/apps/hearmeout/') ||
    path === '/api/hearmeout' || path.startsWith('/api/hearmeout/') ||
    path === '/api/watch' || path.startsWith('/api/watch/') ||
    path === '/api/internal/watch' || path.startsWith('/api/internal/watch/') || path === '/health/hearmeout' ||
    // Lounge media/activity surfaces: Node 1 integrated server forwards these
    // to the HearMeOut origin (Node 2); without them here they fell through to
    // StreamWeaver and 404'd inside the Lounge overlay iframes.
    path === '/activity' || path === '/activity-lite' || path === '/watch' ||
    path === '/lounge-media/player' || path === '/spotlight-media' || path.startsWith('/spotlight-media/') ||
    path === '/api/spotlight-media' || path.startsWith('/api/spotlight-media/') ||
    // Donor Lounge media session (PR #920): HearMeOut serves the exact
    // GET/POST /api/internal/lounge/media handler and the donor bridge
    // calls it on this Node 2 origin; without this exact path it fell
    // through to StreamWeaver and 404'd ("Unknown StreamWeaver route").
    // Exact only: subpaths stay unrouted, handler enforces service auth.
    path === '/api/internal/lounge/media' ||
    path === '/api/discord/interactions';
}

// The HearMeOut legacy worker reports a Lounge song it could not prepare to
// this exact donor path, owned by the Chat Gateway loopback receiver. It
// matches no app predicate, so without this rule it fell through to
// StreamWeaver and 404'd ("Unknown StreamWeaver route") — PR #922's receiver
// merged and deployed but was unreachable until the ingress named the path.
export function isLoungeSongUnavailablePath(path) {
  return path === '/api/internal/hearmeout/lounge-song-unavailable';
}

export function isMovieNightPath(path) {
  return path === '/movie-night' || path.startsWith('/movie-night/') ||
    path === '/api/movie-night' || path.startsWith('/api/movie-night/') || path === '/health/movie-night';
}

// Identity/OAuth lives on Node 1 (SPMT authority) but StreamWeaver's owner UI is
// served from Node 2 and calls it same-origin. Proxy those paths to the SPMT
// origin, forwarding cookies, so bot OAuth works through this one Hostless URL.
// The registered Twitch callback stays on Node 1 (/v1/onboarding/twitch/callback).
export function isIdentityPath(path) {
  return path === '/v1/identity' || path.startsWith('/v1/identity/');
}

// Core SPMT browser lanes the shared product surface calls same-origin from
// Node 2 (workspace/universal settings, personal overlay outputs, session).
// Without this they fell through to StreamWeaver and 404'd, so universal
// settings/theme/workspace controls were dead inside Node 2 apps.
const CORE_SPMT_PATHS = new Set(['/v1/workspace/profile', '/v1/overlay/tenant-outputs', '/v1/session', '/v1/auth/session/check']);
// Same-origin lanes StreamWeaver pages call from the Node 2 shell frame that
// live on Node 1: Commlink (Chat Desk), DiscordStreamHub control (check-in
// roles/members, Lounge overlay/state) and the shell product assets the app
// page references. Without these they fell through to StreamWeaver and
// 404'd ("Unknown StreamWeaver route"), so those pages broke inside the shell.
const CORE_SPMT_PREFIXES = ['/v1/commlink/', '/apps/discord-stream-hub/', '/api/discord-stream-hub/', '/assets/product/'];
export function isCoreSpmtPath(path) {
  return isIdentityPath(path) || CORE_SPMT_PATHS.has(path) ||
    path === '/v1/commlink' || path === '/apps/discord-stream-hub' || path === '/api/discord-stream-hub' ||
    CORE_SPMT_PREFIXES.some(prefix => path.startsWith(prefix));
}

// Apps are showcase surfaces inside the Apollo shell (universal header,
// rocket dock, universal settings, workspace tray on Node 1). A bare browser
// navigation to the app page must land in the shell with the app open, not
// on the raw standalone page. The shell iframe (surface=shell), an explicit
// standalone popout (surface=standalone), APIs, overlays and non-browser
// tooling (no text/html Accept) keep routing to the app itself.
const SHELL_APP_IDS = new Set(['streamweaver', 'nebula-arcade', 'hearmeout']);
export function shellRedirectAppId(path, searchParams, accept) {
  const match = /^\/apps\/([^/]+)\/?$/.exec(path);
  if (!match || !SHELL_APP_IDS.has(match[1])) return null;
  if (searchParams.has('surface')) return null;
  if (!String(accept || '').includes('text/html')) return null;
  return match[1];
}

// Discord Activity iframe framing: strip same-origin CORP/COOP/XFO
// that Chromium blocks with ERR_BLOCKED_BY_RESPONSE (MT 2026-12-22).
export function isDiscordActivityRequest(url) {
  return ['/activity','/activity-lite','/watch'].includes(url.pathname) ||
    url.searchParams.has('frame_id') || url.searchParams.has('instance_id');
}
export function discordActivityHeaders(headers) {
  const out = { ...headers };
  delete out['x-frame-options'];
  delete out['cross-origin-opener-policy'];
  delete out['cross-origin-embedder-policy'];
  out['cross-origin-resource-policy'] = 'cross-origin';
  out['content-security-policy'] = 'frame-ancestors https://discord.com https://*.discord.com https://*.discordsays.com';
  out['permissions-policy'] = 'camera=(self), microphone=(self), autoplay=(self), display-capture=(self)';
  return out;
}
export function createNode2Ingress({ streamweaverPort = 3202, nebulaPort = 3100, hearMeOutPort = 3203, movieNightPort = 3204, loungeSongPort = 3217, healthUpstreamTimeoutMs = 10000, spmtOrigin = process.env.SPMT_ORIGIN || 'https://apollo-node-1.hostless.app', shellOrigin = process.env.APOLLO_SHELL_ORIGIN || 'https://apollo-node-1.hostless.app' } = {}) {
  const server = createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://localhost');
    const shellAppId = (req.method === 'GET' || req.method === 'HEAD') ? shellRedirectAppId(url.pathname, url.searchParams, req.headers.accept) : null;
    if (shellAppId && shellOrigin) {
      const target = new URL('/', shellOrigin);
      target.searchParams.set('app', shellAppId);
      for (const [key, value] of url.searchParams) target.searchParams.append(key, value);
      res.writeHead(302, { location: target.toString(), 'cache-control': 'no-store' });
      res.end();
      return;
    }
    // The Node 2 root is StreamWeaver's standalone face (the app server
    // answers / with its product page): a bare browser navigation there
    // is the same second landing page as /apps/streamweaver, so it takes
    // the same road into the shell. Surface loads, APIs, health checks
    // and non-browser tooling fall through untouched.
    if ((req.method === 'GET' || req.method === 'HEAD') && url.pathname === '/' && !url.searchParams.has('surface') && String(req.headers.accept || '').includes('text/html') && shellOrigin) {
      const target = new URL('/', shellOrigin);
      for (const [key, value] of url.searchParams) if (key !== 'app') target.searchParams.append(key, value);
      target.searchParams.set('app', 'streamweaver');
      res.writeHead(302, { location: target.toString(), 'cache-control': 'no-store' });
      res.end();
      return;
    }
    if (url.pathname === '/health/process-rss') {
      const snapshot = readRssSnapshot();
      res.writeHead(snapshot ? 200 : 503, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify(snapshot ? { service: 'apollo-node-2', ...snapshot } : { error: 'rss_snapshot_unavailable', service: 'apollo-node-2', role: 'node2' }));
      return;
    }
    if (isCoreSpmtPath(url.pathname) && spmtOrigin) {
      let target;
      try { target = new URL(req.url || '/', spmtOrigin); } catch { target = null; }
      if (target) {
        const send = target.protocol === 'https:' ? httpsRequest : httpRequest;
        const headers = { ...req.headers, host: target.host };
        const upstream = send({ hostname: target.hostname, port: target.port || (target.protocol === 'https:' ? 443 : 80), path: target.pathname + target.search, method: req.method, headers }, reply => {
          res.writeHead(reply.statusCode || 502, reply.headers);
          reply.pipe(res);
        });
        upstream.on('error', () => {
          if (!res.headersSent) {
            res.writeHead(503, { 'content-type': 'application/json', 'cache-control': 'no-store' });
            res.end(JSON.stringify({ error: 'app_unavailable', appId: 'spmt-identity' }));
          } else res.destroy();
        });
        req.on('aborted', () => upstream.destroy());
        req.pipe(upstream);
        return;
      }
    }
    const loungeSong = isLoungeSongUnavailablePath(url.pathname);
    const hearMeOut = !loungeSong && isHearMeOutPath(url.pathname);
    const movieNight = !hearMeOut && !loungeSong && isMovieNightPath(url.pathname);
    const nebula = !hearMeOut && !movieNight && !loungeSong && isNebulaPath(url.pathname);
    const path = url.pathname === '/health/nebula-arcade' || url.pathname === '/health/hearmeout' ? '/health/ready' + url.search : req.url;
    const port = loungeSong ? loungeSongPort : hearMeOut ? hearMeOutPort : movieNight ? movieNightPort : nebula ? nebulaPort : streamweaverPort;
    const upstream = httpRequest({ hostname: '127.0.0.1', port, path, method: req.method, headers: req.headers }, reply => {
      res.writeHead(reply.statusCode || 502, isDiscordActivityRequest(url) ? discordActivityHeaders(reply.headers) : reply.headers);
      reply.pipe(res);
    });
    const appId = loungeSong ? 'chat-gateway' : hearMeOut ? 'hearmeout' : movieNight ? 'movie-night' : nebula ? 'nebula-arcade' : 'streamweaver';
    upstream.on('error', () => {
      if (!res.headersSent) {
        res.writeHead(503, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(JSON.stringify({ error: 'app_unavailable', appId }));
      } else res.destroy();
    });
    if (url.pathname.startsWith('/health/')) {
      upstream.setTimeout(healthUpstreamTimeoutMs, () => {
        upstream.destroy();
        if (!res.headersSent) {
          res.writeHead(503, { 'content-type': 'application/json', 'cache-control': 'no-store' });
          res.end(JSON.stringify({ error: 'app_unavailable', appId, detail: 'health upstream timeout' }));
        } else res.destroy();
      });
    }
    req.on('aborted', () => upstream.destroy());
    req.pipe(upstream);
  });
  // HearMeOut RTC uses an authenticated WebSocket on the same app origin.
  // Preserve the original upgrade headers and tunnel bytes without decoding audio.
  server.on('upgrade', (req, client, head) => {
    const url = new URL(req.url || '/', 'http://localhost');
    if (url.pathname !== '/api/hearmeout/rtc') return client.destroy();
    const upstream = netConnect(hearMeOutPort, '127.0.0.1', () => {
      const headers = Object.entries(req.headers).map(([key, value]) =>
        value === undefined ? '' : key + ': ' + (Array.isArray(value) ? value.join(', ') : value)).filter(Boolean);
      upstream.write(req.method + ' ' + req.url + ' HTTP/' + req.httpVersion + '\r\n' + headers.join('\r\n') + '\r\n\r\n');
      if (head.length) upstream.write(head);
      client.pipe(upstream).pipe(client);
    });
    upstream.on('error', () => client.destroy());
    upstream.on('close', () => client.destroy());
    client.on('error', () => upstream.destroy());
    client.on('close', () => upstream.destroy());
  });
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const server = createNode2Ingress({ streamweaverPort: Number(process.env.STREAMWEAVER_WEB_PORT || 3202), nebulaPort: Number(process.env.NEBULA_ARCADE_PORT || 3100), hearMeOutPort: Number(process.env.HEARMEOUT_WEB_PORT || 3203), movieNightPort: Number(process.env.MOVIE_NIGHT_PORT || 3204), loungeSongPort: Number(process.env.LOUNGE_SONG_UNAVAILABLE_PORT || 3217) });
  server.listen(Number(process.env.PORT || 8000), '0.0.0.0');
  for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => server.close());
}
