import assert from "node:assert/strict";
import test from "node:test";
import {
  DmImageGalleryWeb, recoverGalleryFromChannel, signDmGalleryToken,
} from "../apps/streamweaver/dist/dm-image-gallery.js";
import {
  cdnUrlFresh, normalizePrivateDmState,
} from "../apps/streamweaver/dist/private-dm-controls.js";

// PR #907: gallery render must never show a stored-but-expired Discord
// CDN URL as a broken <img>. Expired items fetch (bounded, sequential,
// shown GIF first), still-dead items degrade to honest placeholders,
// and items past the per-load cap defer with a placeholder instead of
// a dead link. Pattern follows tests/dm-gallery-local-gpu.test.mjs.

const CHANNEL = "1416041303707353119";
const SECRET = "test-gallery-secret";
const STATE_KEY = "discord-dm-assistant:spacemountainlive";
const freshUrl = (name) =>
  `https://cdn.discordapp.com/attachments/1/2/${name}?ex=${Math.floor(Date.now() / 1000 + 86400).toString(16)}&is=1&hm=x`;
const expiredUrl = (name) =>
  `https://cdn.discordapp.com/attachments/1/2/${name}?ex=${Math.floor(Date.now() / 1000 - 3600).toString(16)}&is=1&hm=x`;

function keyedStore(initial) {
  const values = new Map(Object.entries(initial ?? {}));
  return {
    enabled: true,
    load: async (key) => values.get(key),
    save: (key, next) => { values.set(key, next); },
    saveNow: async (key, next) => { values.set(key, next); },
    values,
  };
}

function gifItem(n, url, extra = {}) {
  return {
    id: `item-${n}`,
    kind: "gif",
    messageId: String(170000000000000000n + BigInt(n)),
    channelId: CHANNEL,
    url,
    createdAt: new Date(Date.UTC(2026, 11, 20, 12, n)).toISOString(),
    ...extra,
  };
}

function seedState(gallery, extra = {}) {
  return { [STATE_KEY]: {
    gifEnabled: false, galleryScanAt: Date.now(), gallery, ...extra,
  } };
}

// Fake Discord fetch: routes single-message GETs to `handler`, counts
// them in order, and tracks concurrency so sequential fetching is
// observable. Anything else 404s.
function messageFetch(handler) {
  const calls = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const fetchImpl = async (url) => {
    const single = String(url).match(/\/messages\/(\d{5,30})$/);
    if (single) {
      calls.push(single[1]);
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 2));
      inFlight -= 1;
      return handler(single[1]);
    }
    return new Response("{}", { status: 404 });
  };
  return { fetchImpl, calls, maxInFlight: () => maxInFlight };
}

const okMessage = (name) => new Response(JSON.stringify({
  attachments: [{ id: "555555555555555555", filename: "generated.gif", url: freshUrl(name) }],
}), { status: 200, headers: { "content-type": "application/json" } });

function makeWeb(store, fetchImpl) {
  return new DmImageGalleryWeb({
    env: { DISCORD_BOT_TOKEN: "bot", BOT_SECRET_KEY: SECRET, DEV_STORE_CHANNEL_ID: CHANNEL },
    fetchImpl, devStore: store,
  });
}

async function loadGallery(web) {
  const token = signDmGalleryToken(CHANNEL, SECRET);
  let status = 0;
  let text = "";
  const request = (async function* () {})();
  request.method = "GET";
  request.headers = {};
  const response = {
    setHeader() {},
    end(chunk) { text = String(chunk ?? ""); },
    set statusCode(value) { status = value; },
    get statusCode() { return status; },
  };
  await web.handle(request, response,
    new URL(`https://x/api/private-chat/gallery?k=${encodeURIComponent(token)}`));
  return { status, text };
}

const count = (text, needle) => text.split(needle).length - 1;

test("expired card: one fetch, fresh render, URL persists, second load fetches zero", async () => {
  const store = keyedStore(seedState([gifItem(1, expiredUrl("one.gif"))]));
  const { fetchImpl, calls } = messageFetch((id) => okMessage(`fresh-${id}.gif`));
  const web = makeWeb(store, fetchImpl);
  const first = await loadGallery(web);
  assert.equal(first.status, 200);
  assert.equal(calls.length, 1);
  assert.match(first.text, /<img src="https:\/\/cdn\.discordapp\.com\/attachments\/1\/2\/fresh-/);
  const saved = normalizePrivateDmState(store.values.get(STATE_KEY));
  assert.equal(saved.gallery.length, 1);
  assert.equal(cdnUrlFresh(saved.gallery[0].url), true);
  const second = await loadGallery(web);
  assert.equal(second.status, 200);
  assert.equal(calls.length, 1, "second load must make zero new fetches");
  assert.match(second.text, /<img src="https:\/\/cdn\.discordapp\.com\/attachments\/1\/2\/fresh-/);
});

test("fresh stored URLs render with zero Discord calls", async () => {
  const items = [1, 2, 3].map((n) => gifItem(n, freshUrl(`f${n}.gif`)));
  const store = keyedStore(seedState(items));
  const { fetchImpl, calls } = messageFetch(() => okMessage("unused.gif"));
  const web = makeWeb(store, fetchImpl);
  const page = await loadGallery(web);
  assert.equal(page.status, 200);
  assert.equal(calls.length, 0);
  for (const n of [1, 2, 3]) {
    assert.ok(page.text.includes(`f${n}.gif`), `stored fresh URL f${n}.gif renders`);
  }
});

test("eight expired cards heal in one load, sequentially, all in the grid", async () => {
  const items = [1, 2, 3, 4, 5, 6, 7, 8].map((n) => gifItem(n, expiredUrl(`e${n}.gif`)));
  const store = keyedStore(seedState(items));
  const { fetchImpl, calls, maxInFlight } = messageFetch((id) => okMessage(`fresh-${id}.gif`));
  const web = makeWeb(store, fetchImpl);
  const page = await loadGallery(web);
  assert.equal(page.status, 200);
  assert.equal(calls.length, 8);
  assert.equal(maxInFlight(), 1, "fetches must be sequential, never parallel");
  assert.equal(count(page.text, "/fresh-"), 8, "all eight cards render refreshed URLs");
  assert.equal(count(page.text, "refreshes on the next visit"), 0);
});

test("ten expired cards: eight heal, two defer without paste forms, next load heals the rest", async () => {
  const items = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((n) => gifItem(n, expiredUrl(`e${n}.gif`)));
  const store = keyedStore(seedState(items));
  const { fetchImpl, calls } = messageFetch((id) => okMessage(`fresh-${id}.gif`));
  const web = makeWeb(store, fetchImpl);
  const first = await loadGallery(web);
  assert.equal(first.status, 200);
  assert.equal(calls.length, 8);
  assert.equal(count(first.text, "refreshes on the next visit"), 2);
  // The only paste input on the page is the standalone restore form;
  // deferred cards get no per-card paste form and no broken <img>.
  assert.equal(count(first.text, 'name="paste"'), 1);
  assert.ok(!first.text.includes("/e1.gif"), "no expired URL renders as an image");
  const second = await loadGallery(web);
  assert.equal(calls.length, 10);
  assert.equal(count(second.text, "refreshes on the next visit"), 0);
  assert.equal(count(second.text, "/fresh-"), 10);
});

test("still-dead: 404 reads deleted with paste restore and the card survives; 429 reads saved and cooldown suppresses refetch", async () => {
  // 404 half.
  const dead = gifItem(1, expiredUrl("dead.gif"));
  const store404 = keyedStore(seedState([dead]));
  const fetch404 = messageFetch(() => new Response(
    JSON.stringify({ message: "Unknown Message" }), { status: 404 }));
  const web404 = makeWeb(store404, fetch404.fetchImpl);
  const page404 = await loadGallery(web404);
  assert.equal(page404.status, 200);
  assert.ok(page404.text.includes("was deleted from Discord"));
  assert.equal(count(page404.text, 'name="paste"'), 2,
    "standalone restore form plus the dead card's own paste form");
  assert.ok(!page404.text.includes(`<img src="${expiredUrl("dead.gif")}"`),
    "the dead stored URL never renders as an image");
  const saved404 = normalizePrivateDmState(store404.values.get(STATE_KEY));
  assert.equal(saved404.gallery.length, 1, "the card and its index entry survive");

  // 429 half.
  const limited = gifItem(1, expiredUrl("limited.gif"));
  const store429 = keyedStore(seedState([limited]));
  const fetch429 = messageFetch(() => new Response(
    JSON.stringify({ retry_after: 120, global: true }),
    { status: 429, headers: { "x-ratelimit-bucket": "bucket-y", "x-ratelimit-scope": "global" } }));
  const web429 = makeWeb(store429, fetch429.fetchImpl);
  const page429 = await loadGallery(web429);
  assert.equal(page429.status, 200);
  assert.ok(page429.text.includes("heals itself"), "429 renders the saved/heals placeholder");
  assert.ok(!page429.text.includes(`<img src="${expiredUrl("limited.gif")}"`));
  const callsAfterFirst = fetch429.calls.length;
  assert.ok(callsAfterFirst >= 1);
  const reload = await loadGallery(web429);
  assert.equal(fetch429.calls.length, callsAfterFirst,
    "cooldown suppresses any refetch on immediate reload");
  assert.ok(reload.text.includes("heals itself"));
});

test("shown GIF heals first, keeps its caption, and displaces one card to deferred", async () => {
  const items = [1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => gifItem(n, expiredUrl(`e${n}.gif`)));
  const shown = items[0]; // oldest by createdAt, so last in newest-first order
  const store = keyedStore(seedState(items, {
    gifEnabled: true, gifMessageId: shown.messageId, gifChannelId: CHANNEL,
  }));
  const { fetchImpl, calls } = messageFetch((id) => okMessage(`fresh-${id}.gif`));
  const web = makeWeb(store, fetchImpl);
  const page = await loadGallery(web);
  assert.equal(page.status, 200);
  assert.equal(calls.length, 8);
  assert.equal(calls[0], shown.messageId, "the shown GIF is fetched first");
  assert.ok(page.text.includes("🎞️ Shown special GIF"));
  assert.equal(count(page.text, "refreshes on the next visit"), 1);
});

test("recovery backfills an expired URL from history and never resurrects a tombstone", async () => {
  const attachmentId = "1584854703693627535";
  const existing = gifItem(1, expiredUrl("old.gif"), { attachmentId });
  const tombstonedId = "179999999999999999";
  const state = {
    gifEnabled: false,
    gallery: [existing],
    galleryDeleted: [tombstonedId],
  };
  const healed = freshUrl("healed.gif");
  const fetchImpl = async (url) => {
    if (String(url).includes(`/channels/${CHANNEL}/messages?limit=100`)) {
      return new Response(JSON.stringify([
        { id: existing.messageId, attachments: [{ id: attachmentId, filename: "generated.gif", url: healed }] },
        { id: tombstonedId, attachments: [{ id: "1584854703693627999", filename: "generated.gif", url: freshUrl("zombie.gif") }] },
      ]), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response("{}", { status: 404 });
  };
  const result = await recoverGalleryFromChannel(state, "bot", CHANNEL, fetchImpl, 1);
  assert.equal(result.recovered, 1);
  assert.equal(result.state.gallery.length, 1);
  assert.equal(result.state.gallery[0].url, healed);
  assert.ok(!result.state.gallery.some((item) => item.messageId === tombstonedId),
    "tombstoned item is never resurrected");
});

test("unsigned stored URL counts as fresh and never fetches", async () => {
  const unsigned = "https://cdn.discordapp.com/attachments/1/2/plain.gif";
  const store = keyedStore(seedState([gifItem(1, unsigned)]));
  const { fetchImpl, calls } = messageFetch(() => okMessage("unused.gif"));
  const web = makeWeb(store, fetchImpl);
  const page = await loadGallery(web);
  assert.equal(page.status, 200);
  assert.equal(calls.length, 0);
  assert.ok(page.text.includes(`<img src="${unsigned}"`));
});
