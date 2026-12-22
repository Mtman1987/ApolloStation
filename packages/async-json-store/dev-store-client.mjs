// Discord dev-store client: MT's dev-override persistence while Turso writes
// are quota-blocked. One DM message per store key in MT's inbox carries a
// gzipped JSON file attachment; edits replace the file in place (stable
// message ID, no inbox pile-up). Bot token stays server-side only, never in
// the browser. Sandbox scope: MT + Lainee only — both store messages live in
// MT's DMs (Lainee has no Discord); no other users. Later this becomes the
// user-opted-in data transparency/recovery export: same mechanism, per-user
// DM, code-verified ownership.
//
// Canonical home is this package so Nebula/StreamWeaver (via the async
// record-store factory) and scripts/hostless (Movie Night, Lounge) share one
// client instead of drifting copies.
import { gzipSync, gunzipSync } from "node:zlib";

const API = "https://discord.com/api/v10";
const MT_USER_ID = "767875979561009173"; // MT, dev sandbox owner (not a secret)
const MT_DM_CHANNEL_ID = "1416041303707353119"; // MT's DM with the bot (not a secret)
const MAX_FIND_PAGES = 50; // 50 pages x 100 = 5000 DM messages searched

export function createDevStoreClient(options = {}) {
  const token = options.token ?? process.env.DISCORD_BOT_TOKEN ?? "";
  const userId = options.userId ?? process.env.DEV_STORE_DISCORD_USER_ID ?? MT_USER_ID;
  const fetchImpl = options.fetchImpl ?? fetch;
  const debounceMs = options.debounceMs ?? 3000;
  // Channel safety: the hardcoded channel is MT's DM and is only used for the
  // default MT sandbox. If DEV_STORE_DISCORD_USER_ID is explicitly set (e.g. a
  // bot-own store for round-trip tests), never fall back to MT's channel —
  // open that user's DM instead, unless a channel is explicitly given.
  let channelId = options.channelId ?? process.env.DEV_STORE_CHANNEL_ID
    ?? (process.env.DEV_STORE_DISCORD_USER_ID ? "" : MT_DM_CHANNEL_ID);
  const enabled = Boolean(token && userId);
  const status = { enabled, lastSaveAt: null, lastSaveKey: null, lastError: null, lastLoadAt: null, lastFlushAt: null };
  const messageCache = new Map(); // key -> message {id, attachments}
  const negativeCache = new Map(); // key -> timestamp of last not-found search
  const pending = new Map(); // key -> {value, timer}
  // Burst cache (MT 2026-12-22 rate-limit storm): one user action used
  // to load the same record 4-6 times (loadState -> persist load ->
  // save load -> read-back), each a Discord REST call in the same DM
  // channel, on top of every other dev-store consumer on both nodes.
  // Loads within 1.5s of a load/write return the cached value, and
  // concurrent loads of one key share a single flight. Cross-process
  // edits land on the next load after the window.
  const valueCache = new Map(); // key -> {value, atMs}
  const loadFlights = new Map(); // key -> Promise
  const VALUE_CACHE_MS = 1500;
  // One history scan finds EVERY marker message: at boot each key used
  // to paginate the DM history separately (up to 50 pages), and with
  // frequent deploys that alone kept the channel bucket drained.
  let markerScan = null; // {atMs, markers: Map<key, message>}
  let markerScanFlight = null;
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  async function discord(path, init = {}) {
    // Discord rate-limits DM history reads (429) when several processes
    // paginate at boot. Honor retry_after with bounded retries instead of
    // failing the load (a failed load blocks persist by design).
    for (let attempt = 0; ; attempt += 1) {
      const res = await fetchImpl(API + path, {
        ...init,
        headers: { authorization: `Bot ${token}`, "user-agent": "DiscordBot (https://spacemountain.live, 1.0)", ...(init.headers || {}) },
      });
      if (res.ok) return res.status === 204 ? null : res.json();
      if (res.status === 429) {
        let retryAfterMs = 1000;
        let global = false;
        try {
          const body = await res.json();
          if (Number(body?.retry_after) > 0) retryAfterMs = Number(body.retry_after) * 1000;
          global = body?.global === true;
        } catch {}
        // Log WHICH bucket and HOW LONG (was silent): a limit that
        // "never lifts" is usually us re-draining it — the old 10s
        // cap retried before retry_after elapsed and earned a fresh
        // 429 every time.
        console.warn("[dev-store] discord 429 bucket="
          + (res.headers.get("x-ratelimit-bucket") ?? "?")
          + " scope=" + (res.headers.get("x-ratelimit-scope") ?? (global ? "global" : "?"))
          + " retry_after=" + (retryAfterMs / 1000).toFixed(2) + "s route="
          + (init.method ?? "GET") + " " + path.split("?")[0].replace(/\/\d{5,30}/g, "/:id")
          + " attempt=" + (attempt + 1));
        if (attempt < 4 && retryAfterMs <= 60000) {
          await sleep(retryAfterMs + 100 + attempt * 250);
          continue;
        }
        const error = new Error(`discord ${path} HTTP 429 retry_after=${(retryAfterMs / 1000).toFixed(2)}s`);
        error.status = 429;
        error.retryAfterMs = retryAfterMs;
        throw error;
      }
      const error = new Error(`discord ${path} HTTP ${res.status}`);
      error.status = res.status;
      throw error;
    }
  }

  async function dmChannel() {
    if (channelId) return channelId;
    const channel = await discord("/users/@me/channels", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ recipient_id: userId }),
    });
    channelId = channel.id;
    return channelId;
  }

  const marker = (key) => `spacemountain-dev-store:${key}`;

  // Paginated search: the old limit=50 lookup silently missed store messages
  // once MT's DM history grew past 50 messages, which made loads return null
  // and the next save fork a duplicate message.
  // Single shared history scan: paginate once, collect every
  // spacemountain-dev-store:* marker message, serve all keys from it.
  // Scan results are reused for 60s; concurrent callers share the
  // flight. Stops early once the page is older than every marker we
  // already know about is NOT assumed — store messages can be old —
  // but one scan total replaces one scan per key per process.
  async function scanMarkers() {
    if (markerScan && Date.now() - markerScan.atMs < 60000) return markerScan.markers;
    if (markerScanFlight) return markerScanFlight;
    markerScanFlight = (async () => {
      const channel = await dmChannel();
      const markers = new Map();
      let before = "";
      for (let page = 0; page < MAX_FIND_PAGES; page += 1) {
        const query = before ? `?limit=100&before=${before}` : "?limit=100";
        const messages = await discord(`/channels/${channel}/messages${query}`);
        if (!Array.isArray(messages) || messages.length === 0) break;
        for (const m of messages) {
          const match = /^spacemountain-dev-store:(.+)$/.exec(m.content ?? "");
          if (match && m.attachments?.length && !markers.has(match[1])) {
            markers.set(match[1], m);
          }
        }
        if (messages.length < 100) break;
        before = messages[messages.length - 1].id;
        await sleep(350); // pace pagination under Discord rate limits
      }
      markerScan = { atMs: Date.now(), markers };
      return markers;
    })();
    try { return await markerScanFlight; }
    finally { markerScanFlight = null; }
  }

  async function findMessage(key, { fresh = false } = {}) {
    if (!fresh && messageCache.has(key)) return messageCache.get(key);
    // Negative cache: a not-yet-created store file would otherwise trigger
    // a full DM-history pagination on every load/persist re-read.
    if (!fresh && Date.now() - (negativeCache.get(key) ?? 0) < 30000) return null;
    if (fresh) markerScan = null;
    const markers = await scanMarkers();
    const found = markers.get(key) ?? null;
    if (found) {
      messageCache.set(key, found);
      negativeCache.delete(key);
      return found;
    }
    messageCache.delete(key);
    negativeCache.set(key, Date.now());
    return null;
  }

  // A cached message object carries the attachment URL from when it was
  // cached. Another process (e.g. the StreamWeaver web toggle handler)
  // edits the same store message in place, and Discord's CDN may keep
  // serving the old file at the old signed URL — so a "reload" through
  // the cache silently returns pre-edit state (GIF hide / adult toggle
  // resurrecting). Re-fetch the message by ID to get the current
  // attachment before downloading. 404 means it was deleted: evict and
  // fall back to a fresh paginated find.
  async function refreshMessage(key, cached) {
    const channel = await dmChannel();
    let message;
    try {
      message = await discord(`/channels/${channel}/messages/${cached.id}`);
    } catch (error) {
      if (error.status !== 404) throw error;
      messageCache.delete(key);
      return findMessage(key, { fresh: true });
    }
    if (!message || message.content !== marker(key) || !message.attachments?.length) {
      messageCache.delete(key);
      return findMessage(key, { fresh: true });
    }
    messageCache.set(key, message);
    negativeCache.delete(key);
    return message;
  }

  async function download(message) {
    const res = await fetchImpl(message.attachments[0].url);
    if (!res.ok) {
      const error = new Error("dev-store download HTTP " + res.status);
      error.status = res.status;
      throw error;
    }
    const buf = Buffer.from(await res.arrayBuffer());
    return JSON.parse(gunzipSync(buf).toString("utf8"));
  }

  // Returns the stored value, or null when no store message exists yet.
  // Throws on any Discord/download failure so callers can refuse to
  // overwrite a store they could not read (load-failure overwrite guard).
  async function load(key) {
    if (!enabled) return null;
    const cached = valueCache.get(key);
    if (cached && Date.now() - cached.atMs < VALUE_CACHE_MS) {
      return structuredClone(cached.value);
    }
    if (loadFlights.has(key)) return structuredClone(await loadFlights.get(key));
    const flight = loadUncached(key);
    loadFlights.set(key, flight);
    try {
      const value = await flight;
      if (value !== null && value !== undefined) {
        valueCache.set(key, { value: structuredClone(value), atMs: Date.now() });
      }
      return value;
    } finally {
      loadFlights.delete(key);
    }
  }

  async function loadUncached(key) {
    const wasCached = messageCache.has(key);
    let message = await findMessage(key);
    if (!message) return null;
    if (wasCached) {
      message = await refreshMessage(key, message);
      if (!message) return null;
    }
    try {
      const value = await download(message);
      status.lastLoadAt = new Date().toISOString();
      return value;
    } catch (error) {
      // Stale cache: Discord attachment URLs are signed and expire, and the
      // message may have been edited/replaced since it was cached. Evict,
      // re-find fresh, and retry exactly once before giving up.
      messageCache.delete(key);
      message = await findMessage(key, { fresh: true });
      if (!message) return null;
      const value = await download(message);
      status.lastLoadAt = new Date().toISOString();
      return value;
    }
  }

  async function write(key, value) {
    const channel = await dmChannel();
    const filename = `${key.replace(/[^a-z0-9-]/gi, "-")}.json.gz`;
    const buildForm = () => {
      const file = gzipSync(Buffer.from(JSON.stringify(value), "utf8"));
      const form = new FormData();
      form.append("payload_json", JSON.stringify({ content: marker(key), attachments: [{ id: 0, filename }] }));
      form.append("files[0]", new Blob([file], { type: "application/gzip" }), filename);
      return form;
    };
    let existing = await findMessage(key);
    let message;
    try {
      message = existing
        ? await discord(`/channels/${channel}/messages/${existing.id}`, { method: "PATCH", body: buildForm() })
        : await discord(`/channels/${channel}/messages`, { method: "POST", body: buildForm() });
    } catch (error) {
      // Cached message was deleted (or never existed): evict and post fresh
      // instead of failing every save forever on a stale message ID.
      if (!existing || error.status !== 404) throw error;
      messageCache.delete(key);
      existing = await findMessage(key, { fresh: true });
      message = existing
        ? await discord(`/channels/${channel}/messages/${existing.id}`, { method: "PATCH", body: buildForm() })
        : await discord(`/channels/${channel}/messages`, { method: "POST", body: buildForm() });
    }
    messageCache.set(key, message);
    negativeCache.delete(key);
    valueCache.set(key, { value: structuredClone(value), atMs: Date.now() });
    if (markerScan) markerScan.markers.set(key, message);
    status.lastSaveAt = new Date().toISOString();
    status.lastSaveKey = key;
    status.lastError = null;
    console.log("[dev-store] saved " + key + " message " + message.id);
    return message.id;
  }

  // Debounced save: coalesce bursts into one edit.
  function save(key, value) {
    if (!enabled) return;
    const prior = pending.get(key);
    if (prior) clearTimeout(prior.timer);
    const timer = setTimeout(() => {
      pending.delete(key);
      write(key, value).catch((error) => {
        status.lastError = error.message;
        console.error("[dev-store] save failed for " + key + ": " + error.message);
      });
    }, debounceMs);
    timer.unref?.();
    pending.set(key, { value, timer });
  }

  // Immediate save (no debounce) for snapshot writers and round-trip tests.
  // Returns the Discord message id; throws on failure so callers can log it.
  async function saveNow(key, value) {
    if (!enabled) throw new Error("dev-store is not enabled (DISCORD_BOT_TOKEN missing)");
    const prior = pending.get(key);
    if (prior) {
      clearTimeout(prior.timer);
      pending.delete(key);
    }
    try {
      return await write(key, value);
    } catch (error) {
      status.lastError = error.message;
      throw error;
    }
  }

  // Flush every debounced save now (shutdown / redeploy drain). Attempts all
  // keys, then throws the first error so callers know a write was lost.
  async function flush() {
    const entries = [...pending.entries()];
    pending.clear();
    let firstError = null;
    for (const [key, entry] of entries) {
      clearTimeout(entry.timer);
      try {
        await write(key, entry.value);
      } catch (error) {
        status.lastError = error.message;
        firstError ??= error;
      }
    }
    status.lastFlushAt = new Date().toISOString();
    if (firstError) throw firstError;
  }

  return { enabled, status, load, save, saveNow, flush, findMessage };
}

const defaultClient = createDevStoreClient();
export const devStoreEnabled = defaultClient.enabled;
export const devStoreStatus = defaultClient.status;
export const devStoreLoad = (key) => defaultClient.load(key);
export const devStoreSave = (key, value) => defaultClient.save(key, value);
export const devStoreSaveNow = (key, value) => defaultClient.saveNow(key, value);
export const devStoreFlush = () => defaultClient.flush();
export const devStoreBackend = {
  enabled: defaultClient.enabled,
  load: (key) => defaultClient.load(key),
  save: (key, value) => defaultClient.save(key, value),
  saveNow: (key, value) => defaultClient.saveNow(key, value),
  flush: () => defaultClient.flush(),
};
